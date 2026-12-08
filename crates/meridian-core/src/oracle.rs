//! Sub-Second Pyth Lazer & Dual-Oracle `JitoSOL` Sync (`0x02`), Parametric Auto-Settlement (`0x03`),
//! `0xFFFF` Anti-Malleability Ed25519 Sysvar Introspection, and 4-Tier Deterministic Cryptographic
//! Resolution (DCR) State Machine (`0x00`, `0x01`, `0x21`, `0x22`, `0x23`)
//! (`crates/meridian-core/src/oracle.rs`).

use meridian_math::{
    bps_to_q64, compute_or_oracle_score_z_q64, compute_pm_amm_implied_vol_bps,
    compute_tail_hazard_rate_q64, div_q64_floor, eval_funding_rate_mark_micro,
    eval_market_equation_micro_usdc, funding_par_micro, funding_unit_100pct_micro,
    normal_pdf_cdf_q64, normal_ppf_q64, optimal_reserves_q64, step_funding_rate_ema_q64,
    update_asymmetric_ema_depth, update_or_spot_rv_ewma_bps, AlignedI128, EQ_MAX_SCALE_EXP,
    EQ_MIN_SCALE_EXP, EQ_OP_FUNDING_RATE_EMA, EQ_OP_NONE, EQ_OP_PROB_WEIGHTED, EQ_OP_PRODUCT,
    EQ_OP_RATIO, EQ_OP_SPREAD, FUNDING_EMA_MAX_Q64, FUNDING_EMA_MAX_SCALE_EXP, FUNDING_EMA_MIN_Q64,
    FUNDING_EMA_MIN_SCALE_EXP, FUNDING_EMA_MIN_SOURCE_DEPTH_MICRO, MAX_EQ_MARK_MICRO_USDC,
    MIN_IV_TAU_S, ONE_Q64, OR_DEFAULT_SIGMA_BPS, OR_RV_BUCKET_SEC,
};

use crate::clearing::{
    clear_expired_anomaly_profit_slots, evaluate_margin_account_span_health_with_markets,
    sync_market_amm_decay, verify_complete_active_markets_with_anomaly,
};
use crate::error::{MeridianError, MeridianResult};
use crate::hybrid_router::{maybe_roll_vwap_and_oi_window, refresh_market_amm_cached_price_only};
use crate::payloads::{
    ContingentPerpInitExt, DcrAttestationMessage, DcrChallengeArgs, DcrProposeArgs,
    FinalizeDcrArgs, InitGlobalArgs, InitMarketArgs, InitOrFundVaultArgs, MarketEquationInitExt,
    MicroSlabInitExt, SimplexMarketInitExt, CONTINGENT_TRIGGER_NO, CONTINGENT_TRIGGER_YES,
    SELF_INSTRUCTION_INDEX,
};
use crate::slab::{initialize_slab_in_place_with_tick_size, recenter_perp_slab_o1};
use crate::state::{
    set_micro_mode, GlobalConfig, LiquidityVault, LpPosition, MarginAccount, MarketState,
    OrderbookSlab, COMPARE_GREATER_OR_EQUAL, COMPARE_IN_RANGE, COMPARE_LESS_OR_EQUAL,
    COMPARE_STRICTLY_LESS, DCR_STATE_CIRCUIT_BREAKER_FROZEN, DCR_STATE_FAST_TRACK_PENDING,
    DCR_STATE_FINALIZED, DCR_STATE_UNRESOLVED, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
    MARKET_STATUS_ACTIVE, MARKET_STATUS_FROZEN_DISPUTE, MARKET_STATUS_RESOLVED,
    MICRO_DCR_MIN_PROPOSER_BOND_MICRO_USDC, MICRO_FLAG_BOND_SLASHED, MICRO_FLAG_ISOLATED,
    MICRO_MAX_EXPIRY_OFFSET_S, MICRO_MAX_MARK_STEP_BPS_PER_SEC, MICRO_MAX_STRIKE_MICRO_USDC,
    MICRO_MIN_BOND_BINARY_MICRO_USDC, MICRO_MIN_BOND_MICRO_USDC, MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
    MICRO_MIN_EXPIRY_OFFSET_S, MICRO_MIN_MARKET_ID, OR_FLAG_ASYM_FEE_ENABLED, OR_FLAG_ENABLED,
    OR_FLAG_RV_EWMA_ENABLED, RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH,
    RESOLUTION_PERPETUAL, SIMPLEX_FLAG_EMERGENCY_VOID, SIMPLEX_FLAG_WINNER_LOCKED,
    VAULT_KIND_BACKSTOP_MLP, VAULT_KIND_JUNIOR_TAIL,
};

/// Maximum legal order / LP / collar lot size (`10^9` lots = `$1B` binary par, `[P0-1]`).
pub const MAX_ORDER_LOTS: u64 = 1_000_000_000;

/// DCR bond custody path tags stored on `MarketState::bond_in_margin` (`[P1-3]`).
pub const BOND_CUSTODY_NONE: u8 = 0;
pub const BOND_CUSTODY_MARGIN: u8 = 1;
pub const BOND_CUSTODY_SPL_VAULT: u8 = 2;

/// Canonical Solana `Ed25519SigVerify111111111111111111111111111` Native Program ID.
pub const ED25519_PROGRAM_ID: [u8; 32] = [
    3, 125, 70, 214, 124, 147, 251, 190, 18, 249, 66, 143, 131, 141, 64, 255, 5, 112, 116, 73, 39,
    244, 138, 100, 252, 202, 112, 68, 128, 0, 0, 0,
];

/// Fast-Track optimistic dispute window (`900` seconds = 15 minutes; 192x faster than UMA's 48h).
pub const DCR_FAST_TRACK_WINDOW_SEC: i64 = 900;

/// Minimum proposer USDC bond floor (`$5,000.00 = 5_000_000_000` micro-USDC).
pub const MIN_PROPOSER_BOND_MICRO_USDC: u64 = 5_000_000_000;

/// Canonical expiry-print freeze window (`300` seconds = 5 minutes post-expiry, `[P1-2]`).
pub const EXPIRY_PRINT_FREEZE_WINDOW_SEC: i64 = 300;

/// Grace period (`900` seconds = 15 minutes post-expiry) after which a total Pyth Lazer outage
/// across `[expiry_ts_s, expiry_ts_s + 300]` may fall back to a fresh live print (`[P1-2]`).
pub const EXPIRY_OUTAGE_GRACE_SEC: i64 = 900;

/// Minimum active `pm-AMM` liquidity $L_{\text{eff}} \ge 1{,}000$ lots required before a Binary
/// market may feed the endogenous `pm-AMM -> SPAN` implied volatility bridge (`[G3-P0-3]`).
pub const MIN_IV_AMM_L_EFF_Q64: i128 = 1_000 * ONE_Q64;

/// Maximum per-swap implied-vol EMA step (`400 bps` = 4% annualized vol) so a single `pm-AMM`
/// swap can NEVER spike `GlobalConfig::group_implied_vol_bps` (`[G3-P0-3]`).
pub const MAX_IV_SWAP_STEP_BPS: u32 = 400;

/// Unified `[G3-P0-3]` eligibility gate for the endogenous `pm-AMM -> SPAN` implied volatility bridge.
/// Rejects expired/sub-hour markets (`tau < 3_600s`), shallow markets (`L_eff < 1_000`),
/// macro/isolated groups (`risk_group_id >= 3`), non-parametric markets, and mismatched spot feeds.
#[inline(never)]
pub fn is_market_iv_eligible(global: &GlobalConfig, market: &MarketState, now_ts_s: i64) -> bool {
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME
        || market.resolution_kind != RESOLUTION_PARAMETRIC_PYTH
        || market.market_status != MARKET_STATUS_ACTIVE
        || (market.risk_group_id as usize) >= 3
        || market.amm_l_eff_q64.to_i128() < MIN_IV_AMM_L_EFF_Q64
        || market.expiry_ts_s <= 0
        || market.expiry_ts_s.saturating_sub(now_ts_s) < MIN_IV_TAU_S
        || market.pyth_lazer_feed_id == 0
    {
        return false;
    }
    if global.sol_lazer_feed_id != 0 {
        if market.risk_group_id == 0 && market.pyth_lazer_feed_id != global.sol_lazer_feed_id {
            return false;
        }
        if market.risk_group_id != 0 && market.pyth_lazer_feed_id == global.sol_lazer_feed_id {
            return false;
        }
    }
    true
}

/// Rate-limited EMA step smoother for `GlobalConfig::group_implied_vol_bps` (`[G3-P0-3]`):
/// - NEVER erases an existing non-zero group IV when an ATM/wrong-sign/expired market produces `0`.
/// - Bounds every update step by `max_step_bps` (`400 bps` on swaps; `400..=2_000 bps` on `0x02`).
#[inline]
pub const fn smooth_group_implied_vol_bps(
    prev_bps: u32,
    sample_bps: u32,
    max_step_bps: u32,
) -> u32 {
    if sample_bps == 0 {
        return prev_bps;
    }
    let clamped_sample = if sample_bps > 50_000 {
        50_000
    } else {
        sample_bps
    };
    if prev_bps == 0 {
        if clamped_sample > 10_000 {
            let cap = 10_000u32.saturating_add(max_step_bps);
            if clamped_sample > cap {
                cap
            } else {
                clamped_sample
            }
        } else {
            clamped_sample
        }
    } else if clamped_sample > prev_bps {
        let up = prev_bps.saturating_add(max_step_bps);
        if clamped_sample > up {
            up
        } else {
            clamped_sample
        }
    } else {
        let down = prev_bps.saturating_sub(max_step_bps);
        if clamped_sample < down {
            down
        } else {
            clamped_sample
        }
    }
}

// ============================================================================
// ADMIN & MARKET INITIALIZATION (`0x00`, `0x01`)
// ============================================================================

/// Opcode `0x00`: `InitGlobalConfig` — Initializes `GlobalConfig` in-place.
pub fn init_global_config(
    global: &mut GlobalConfig,
    admin_pubkey: [u8; 32],
    tee_signers: [[u8; 32]; 5],
    now_ts_s: i64,
    args: &InitGlobalArgs,
) -> MeridianResult<()> {
    if global.admin_authority != [0u8; 32] {
        return Err(MeridianError::InvalidDiscriminator);
    }
    global.discriminator = crate::DISC_GLOBAL_CONFIG;
    global.admin_authority = admin_pubkey;
    global.usdc_mint = args.usdc_mint;
    global.jitosol_mint = args.jitosol_mint;
    global.jito_stake_pool = args.jito_stake_pool;
    global.insurance_vault = args.insurance_vault;
    global.pyth_lazer_storage = args.pyth_lazer_storage;
    global.jitosol_exchange_rate_q64 = AlignedI128::from_i128(bps_to_q64(11_800));
    for g in 0..3 {
        let spot_u64 = args.group_spot_micro_usdc[g];
        if let Some(gs) = global.group_spot_price_q64.get_mut(g) {
            *gs = AlignedI128::from_i128((spot_u64 as i128) << 64);
        }
        global.group_maint_radius_bps[g] = args.group_maint_radius_bps[g].max(100);
        global.group_init_radius_bps[g] = args.group_init_radius_bps[g].max(200);
    }
    global.sol_lazer_feed_id = args.sol_lazer_feed_id;
    global.last_oracle_sync_ts_s = now_ts_s;
    if args.group_spot_micro_usdc[0] > 0 {
        global.set_last_sol_sync_ts_s(now_ts_s);
    } else {
        global.set_last_sol_sync_ts_s(0);
    }
    global.tee_enclave_signers = tee_signers;
    global.dcr_council_merkle_root = args.dcr_council_merkle_root;
    global.total_markets_created = 0;
    global.sol_maint_weight_bps = args.sol_maint_weight_bps.clamp(5_000, 10_000);
    global.sol_init_weight_bps = args.sol_init_weight_bps.clamp(5_000, 10_000);
    global.jitosol_maint_weight_bps = args.jitosol_maint_weight_bps.clamp(5_000, 10_000);
    global.jitosol_init_weight_bps = args.jitosol_init_weight_bps.clamp(5_000, 10_000);
    global.global_pause_flags = 0;
    global.tee_quorum_threshold = args.tee_quorum_threshold.clamp(1, 5);
    global.bump = args.bump;
    Ok(())
}

/// Opcode `0x01`: `InitMarketAndSlab` — Initializes `MarketState` and `OrderbookSlab` in-place,
/// including initial `pm-AMM` Gaussian reserves and epoch-anchored decay parameters.
#[allow(clippy::too_many_arguments)]
pub fn init_market_and_slab(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    market_pubkey: [u8; 32],
    slab_pubkey: [u8; 32],
    usdc_vault_pubkey: [u8; 32],
    pyth_pull_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &InitMarketArgs,
) -> MeridianResult<()> {
    init_market_and_slab_with_contingent(
        global,
        market,
        slab,
        market_pubkey,
        slab_pubkey,
        usdc_vault_pubkey,
        pyth_pull_pubkey,
        now_ts_s,
        args,
        None,
    )
}

/// Opcode `0x01`: `InitMarketAndSlab` with optional Event-Contingent ("Multiverse / Futarchy")
/// Perpetual extension (`Kill-Shot #1`).
#[allow(clippy::too_many_arguments)]
pub fn init_market_and_slab_with_contingent(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    market_pubkey: [u8; 32],
    slab_pubkey: [u8; 32],
    usdc_vault_pubkey: [u8; 32],
    pyth_pull_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &InitMarketArgs,
    contingent_ext: Option<ContingentPerpInitExt>,
) -> MeridianResult<()> {
    init_market_and_slab_with_extensions(
        global,
        market,
        slab,
        market_pubkey,
        slab_pubkey,
        usdc_vault_pubkey,
        pyth_pull_pubkey,
        now_ts_s,
        args,
        contingent_ext,
        None,
        None,
        None,
    )
}

/// Opcode `0x01`: Unified `InitMarketAndSlab` supporting `ContingentPerpInitExt` (`5 B`),
/// `SimplexMarketInitExt` (`6 B`, Binary only), and `MarketEquationInitExt` (`8 B`, LinearPerp only).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn init_market_and_slab_with_extensions(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    market_pubkey: [u8; 32],
    slab_pubkey: [u8; 32],
    usdc_vault_pubkey: [u8; 32],
    pyth_pull_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &InitMarketArgs,
    contingent_ext: Option<ContingentPerpInitExt>,
    simplex_ext: Option<SimplexMarketInitExt>,
    equation_ext: Option<MarketEquationInitExt>,
    opt_linked_event: Option<&MarketState>,
) -> MeridianResult<()> {
    init_market_and_slab_full(
        global,
        market,
        slab,
        market_pubkey,
        slab_pubkey,
        usdc_vault_pubkey,
        pyth_pull_pubkey,
        now_ts_s,
        args,
        contingent_ext,
        simplex_ext,
        equation_ext,
        opt_linked_event,
        None,
        None,
    )
}

/// Pre-allocation cheap scalar bounds validator for ALL 6 V6.2 permissionless market types (`RT-P0-5`, `RT-P0-8`).
/// Called at the VERY TOP of `process_init_market_and_slab` BEFORE any `ensure_slab_allocated_step`
/// PDA allocation so attackers can NEVER squat Core `market_id < 0x8000` or invalid params!
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn validate_permissionless_init_scalars(
    sol_lazer_feed_id: u32,
    now_ts_s: i64,
    args: &InitMarketArgs,
    contingent_ext: Option<ContingentPerpInitExt>,
    simplex_ext: Option<SimplexMarketInitExt>,
    equation_ext: Option<MarketEquationInitExt>,
    mext: &MicroSlabInitExt,
) -> MeridianResult<()> {
    // Contingent Perps are strictly banned for permissionless markets (`RT-P1-2`).
    if contingent_ext.is_some() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if simplex_ext.is_some() && equation_ext.is_some() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let bond = mext.bond_micro_usdc;
    let max_rebate = (args.base_taker_fee_bps as u32) / 2;
    let reb_abs = if args.base_maker_rebate_bps <= 0 {
        (args.base_maker_rebate_bps as i32).unsigned_abs()
    } else {
        u32::MAX
    };
    if args.market_id < MICRO_MIN_MARKET_ID
        || args.init_d_eff_micro_usdc != 0
        || args.base_taker_fee_bps < 5
        || args.base_taker_fee_bps > 100
        || reb_abs > max_rebate
        || bond > (i64::MAX as u64)
        || args.amm_initial_l_lots > MAX_ORDER_LOTS
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    match args.instrument_kind {
        INSTRUMENT_LINEAR_PERP => {
            if simplex_ext.is_some()
                || args.resolution_kind != RESOLUTION_PERPETUAL
                || args.risk_group_id != 2
                || args.amm_initial_l_lots != 0
                || args.expiry_ts_s != 0
                || !mext.has_zero_pad()
                || bond < MICRO_MIN_BOND_MICRO_USDC
            {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            if let Some(eq) = equation_ext {
                let eq_op = eq.eq_op;
                let feed_b = eq.feed_b_id;
                let linked_ev = eq.linked_event_mkt_id;
                let scale_exp = eq.scale_exp;
                if eq_op == EQ_OP_NONE || args.init_mark_prob_or_price_bps == 0 {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
                match eq_op {
                    EQ_OP_RATIO => {
                        if args.pyth_lazer_feed_id == 0
                            || feed_b == 0
                            || feed_b == args.pyth_lazer_feed_id
                            || linked_ev != 0
                            || !(EQ_MIN_SCALE_EXP..=EQ_MAX_SCALE_EXP).contains(&scale_exp)
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    }
                    EQ_OP_SPREAD => {
                        if args.pyth_lazer_feed_id == 0
                            || feed_b == 0
                            || feed_b == args.pyth_lazer_feed_id
                            || !(EQ_MIN_SCALE_EXP..=EQ_MAX_SCALE_EXP).contains(&scale_exp)
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    }
                    EQ_OP_PRODUCT => {
                        if args.pyth_lazer_feed_id == 0
                            || feed_b == 0
                            || linked_ev != 0
                            || !(EQ_MIN_SCALE_EXP..=EQ_MAX_SCALE_EXP).contains(&scale_exp)
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    }
                    EQ_OP_PROB_WEIGHTED => {
                        if args.pyth_lazer_feed_id == 0
                            || feed_b != 0
                            || linked_ev == 0
                            || linked_ev == args.market_id
                            || !(EQ_MIN_SCALE_EXP..=EQ_MAX_SCALE_EXP).contains(&scale_exp)
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    }
                    EQ_OP_FUNDING_RATE_EMA => {
                        if args.pyth_lazer_feed_id != 0
                            || linked_ev == 0
                            || linked_ev == args.market_id
                            || !(FUNDING_EMA_MIN_SCALE_EXP..=FUNDING_EMA_MAX_SCALE_EXP)
                                .contains(&scale_exp)
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                        let Some(par_micro) = funding_par_micro(feed_b) else {
                            return Err(MeridianError::InvalidLeverageParameters);
                        };
                        let Some(unit_micro) = funding_unit_100pct_micro(scale_exp) else {
                            return Err(MeridianError::InvalidLeverageParameters);
                        };
                        if par_micro < unit_micro {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    }
                    _ => return Err(MeridianError::InvalidLeverageParameters),
                }
            } else {
                // Type 1: Community Linear Perp (exact `#32769` bounds)
                if args.pyth_lazer_feed_id == 0
                    || (sol_lazer_feed_id != 0 && args.pyth_lazer_feed_id == sol_lazer_feed_id)
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            }
            Ok(())
        }
        INSTRUMENT_BINARY_OUTCOME => {
            if equation_ext.is_some()
                || args.risk_group_id != 255
                || args.lot_size_micro_usdc != 1_000_000
            {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let amm_f_base = args.amm_f_base_bps;
            if args.amm_initial_l_lots > 0 && !(10..=300).contains(&amm_f_base) {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            if now_ts_s > 0 {
                let min_exp = now_ts_s.saturating_add(MICRO_MIN_EXPIRY_OFFSET_S);
                let max_exp = now_ts_s.saturating_add(MICRO_MAX_EXPIRY_OFFSET_S);
                if args.expiry_ts_s < min_exp || args.expiry_ts_s > max_exp {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            } else if args.expiry_ts_s <= 0 {
                return Err(MeridianError::InvalidLeverageParameters);
            }

            if let Some(sext) = simplex_ext {
                // Type 3: Permissionless Multi-Outcome Pyth Price Ranges (`Simplex 2..=8`)
                // OR V7.6 Type 6B: Permissionless Multi-Choice Categorical Real-World Events (`Simplex DCR 2..=8`)
                let gid = sext.simplex_group_id;
                let n_out = sext.simplex_n_outcomes;
                let idx = sext.simplex_outcome_idx;
                let anchor_id = sext.simplex_anchor_market_id;
                if anchor_id < MICRO_MIN_MARKET_ID
                    || gid != anchor_id
                    || !(2..=8).contains(&n_out)
                    || idx >= n_out
                    || anchor_id.checked_add((n_out as u16) - 1).is_none()
                    || args.market_id != anchor_id + (idx as u16)
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
                if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
                    if args.pyth_lazer_feed_id == 0
                        || args.parametric_strike_micro_usdc == 0
                        || args.parametric_strike_micro_usdc > MICRO_MAX_STRIKE_MICRO_USDC
                    {
                        return Err(MeridianError::InvalidLeverageParameters);
                    }
                    if idx == 0 {
                        // Bottom bucket `[0, K_1)`: `< K_1`, anchor holds `$250` cluster bond
                        if bond < MICRO_MIN_BOND_SIMPLEX_MICRO_USDC
                            || args.comparison_op != COMPARE_STRICTLY_LESS
                            || !mext.has_zero_pad()
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    } else if idx + 1 < n_out {
                        // Middle bucket `[K_lo, K_hi)`: `COMPARE_IN_RANGE = 2`, `$0` child bond
                        let k_hi = mext.upper_strike_micro_usdc();
                        if bond != 0
                            || args.comparison_op != COMPARE_IN_RANGE
                            || k_hi <= args.parametric_strike_micro_usdc
                            || k_hi > MICRO_MAX_STRIKE_MICRO_USDC
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    } else {
                        // Top bucket `[K_{N-1}, +inf)`: `>= K_{N-1}`, `$0` child bond
                        if bond != 0
                            || args.comparison_op != COMPARE_GREATER_OR_EQUAL
                            || !mext.has_zero_pad()
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    }
                    Ok(())
                } else if args.resolution_kind == RESOLUTION_NON_PARAMETRIC_DCR {
                    // V7.6 Categorical Multi-Choice Event (`2..=8` mutually exclusive candidates):
                    // Anchor holds `$500` anti-griefing DCR bond; children `1..N-1` hold `$0` bond.
                    // Every leg commits an immutable non-zero `resolution_spec_hash` (Verdict-grade rules).
                    if args.pyth_lazer_feed_id != 0
                        || args.parametric_strike_micro_usdc != 0
                        || args.comparison_op != COMPARE_GREATER_OR_EQUAL
                        || args.resolution_spec_hash == [0u8; 32]
                        || !mext.has_zero_pad()
                    {
                        return Err(MeridianError::InvalidLeverageParameters);
                    }
                    if idx == 0 {
                        if bond < MICRO_MIN_BOND_MICRO_USDC {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                    } else if bond != 0 {
                        return Err(MeridianError::InvalidLeverageParameters);
                    }
                    Ok(())
                } else {
                    Err(MeridianError::InvalidLeverageParameters)
                }
            } else if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
                // Type 2: Permissionless Pyth Price-Target Binary
                if bond < MICRO_MIN_BOND_BINARY_MICRO_USDC
                    || !mext.has_zero_pad()
                    || args.pyth_lazer_feed_id == 0
                    || args.parametric_strike_micro_usdc == 0
                    || args.parametric_strike_micro_usdc > MICRO_MAX_STRIKE_MICRO_USDC
                    || !matches!(
                        args.comparison_op,
                        COMPARE_GREATER_OR_EQUAL | COMPARE_LESS_OR_EQUAL | COMPARE_STRICTLY_LESS
                    )
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
                Ok(())
            } else if args.resolution_kind == RESOLUTION_NON_PARAMETRIC_DCR {
                // Type 6: Permissionless Community Real-World Event (DCR)
                if bond < MICRO_MIN_BOND_MICRO_USDC
                    || !mext.has_zero_pad()
                    || args.pyth_lazer_feed_id != 0
                    || args.parametric_strike_micro_usdc != 0
                    || args.resolution_spec_hash == [0u8; 32]
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
                Ok(())
            } else {
                Err(MeridianError::InvalidLeverageParameters)
            }
        }
        _ => Err(MeridianError::InvalidLeverageParameters),
    }
}

/// Opcode `0x01`: Full Gate 5 `InitMarketAndSlab` supporting `EQ_OP_FUNDING_RATE_EMA = 5`
/// (`opt_source_slab` 1-child claim) and `112 B` Permissionless `$500`-Bond Isolated Micro-Slabs
/// (`micro_ext = Some((ext, creator_margin, creator_extra_markets))`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn init_market_and_slab_full(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    market_pubkey: [u8; 32],
    slab_pubkey: [u8; 32],
    usdc_vault_pubkey: [u8; 32],
    pyth_pull_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &InitMarketArgs,
    contingent_ext: Option<ContingentPerpInitExt>,
    simplex_ext: Option<SimplexMarketInitExt>,
    equation_ext: Option<MarketEquationInitExt>,
    opt_linked_event: Option<&MarketState>,
    opt_source_slab: Option<&mut OrderbookSlab>,
    micro_ext: Option<(MicroSlabInitExt, &mut MarginAccount, &[&MarketState])>,
) -> MeridianResult<()> {
    init_market_and_slab_v6(
        global,
        market,
        slab,
        market_pubkey,
        slab_pubkey,
        usdc_vault_pubkey,
        pyth_pull_pubkey,
        now_ts_s,
        args,
        contingent_ext,
        simplex_ext,
        equation_ext,
        opt_linked_event,
        opt_source_slab,
        micro_ext,
        None,
        None,
    )
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn validate_micro_and_simplex_init(
    global: &GlobalConfig,
    now_ts_s: i64,
    args: &InitMarketArgs,
    contingent_ext: Option<ContingentPerpInitExt>,
    simplex_ext: Option<SimplexMarketInitExt>,
    equation_ext: Option<MarketEquationInitExt>,
    mext: &MicroSlabInitExt,
    creator_margin: &MarginAccount,
    creator_extra_mkts: &[&MarketState],
    opt_simplex_anchor: Option<&MarketState>,
    opt_creator_lp_pos: Option<&LpPosition>,
    precomputed_init_pairs: u64,
) -> MeridianResult<()> {
    validate_permissionless_init_scalars(
        global.sol_lazer_feed_id,
        now_ts_s,
        args,
        contingent_ext,
        simplex_ext,
        equation_ext,
        mext,
    )?;
    if creator_margin.subaccount_id != mext.creator_subaccount_id {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let seed_usdc = precomputed_init_pairs
        .checked_mul(1_000_000)
        .ok_or(MeridianError::MathOverflow)?;
    if args.amm_initial_l_lots > 0 {
        let Some(lp_pos) = opt_creator_lp_pos else {
            return Err(MeridianError::InvalidDiscriminator);
        };
        if lp_pos.lp_shares != 0
            || (lp_pos.owner != [0u8; 32] && lp_pos.owner != creator_margin.owner)
        {
            return Err(MeridianError::InvalidDiscriminator);
        }
    }
    if let Some(sext) = simplex_ext {
        if sext.simplex_outcome_idx > 0 {
            let Some(anchor) = opt_simplex_anchor else {
                return Err(MeridianError::MissingMarketState);
            };
            let expected_prev_mask = ((1u16 << sext.simplex_outcome_idx) - 1) as u8;
            let common_ok = anchor.market_id == sext.simplex_anchor_market_id
                && anchor.is_micro_slab_pre_grad()
                && anchor.is_simplex_market()
                && anchor.simplex_group_id() == sext.simplex_group_id
                && anchor.simplex_n_outcomes() == sext.simplex_n_outcomes
                && anchor.simplex_outcome_idx() == 0
                && anchor.market_status == MARKET_STATUS_ACTIVE
                && anchor.resolution_kind == args.resolution_kind
                && anchor.expiry_ts_s == args.expiry_ts_s
                && anchor.simplex_creator_prefix() == creator_margin.margin_key_prefix()
                && anchor.simplex_init_mask() == expected_prev_mask;
            let kind_ok = if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
                anchor.pyth_lazer_feed_id == args.pyth_lazer_feed_id
                    && args.parametric_strike_micro_usdc == anchor.simplex_last_boundary_micro()
            } else {
                anchor.pyth_lazer_feed_id == 0 && args.pyth_lazer_feed_id == 0
            };
            if !common_ok || !kind_ok {
                return Err(MeridianError::InvalidLeverageParameters);
            }
        }
    }
    let total_debit = mext
        .bond_micro_usdc
        .checked_add(seed_usdc)
        .ok_or(MeridianError::MathOverflow)?;
    let total_debit_i64 = i64::try_from(total_debit).map_err(|_| MeridianError::MathOverflow)?;
    if creator_margin.usdc_balance_micro < total_debit_i64 {
        return Err(MeridianError::InsufficientMargin);
    }
    let next_usdc = creator_margin
        .usdc_balance_micro
        .checked_sub(total_debit_i64)
        .ok_or(MeridianError::MathOverflow)?;
    if next_usdc < 0 || creator_margin.effective_usdc_for_spot_backing(next_usdc) < 0 {
        return Err(MeridianError::InsufficientMargin);
    }
    if creator_margin.active_perp_mask != 0
        || creator_margin.active_outcome_mask != 0
        || (creator_margin.account_flags & 0xF0) != 0
    {
        verify_complete_active_markets_with_anomaly(creator_margin, creator_extra_mkts, true)?;
    }
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn validate_init_market_extensions(
    args: &InitMarketArgs,
    is_permissionless: bool,
    contingent_ext: Option<ContingentPerpInitExt>,
    simplex_ext: Option<SimplexMarketInitExt>,
    equation_ext: Option<MarketEquationInitExt>,
    opt_linked_event: Option<&MarketState>,
    opt_source_slab: Option<&OrderbookSlab>,
) -> MeridianResult<()> {
    if let Some(ext) = contingent_ext {
        let ev_id = ext.event_market_id;
        let trig = ext.trigger_outcome;
        let tgt_id = ext.target_perp_market_id;
        if args.instrument_kind != INSTRUMENT_LINEAR_PERP
            || ev_id == 0
            || ev_id == args.market_id
            || tgt_id == args.market_id
            || ev_id == tgt_id
            || (trig != CONTINGENT_TRIGGER_YES && trig != CONTINGENT_TRIGGER_NO)
        {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }
    if let Some(sext) = simplex_ext {
        let gid = sext.simplex_group_id;
        let n_out = sext.simplex_n_outcomes;
        let idx = sext.simplex_outcome_idx;
        let anchor_id = sext.simplex_anchor_market_id;
        if args.instrument_kind != INSTRUMENT_BINARY_OUTCOME
            || contingent_ext.is_some()
            || equation_ext.is_some()
            || gid == 0
            || !(2..=8).contains(&n_out)
            || idx >= n_out
            || anchor_id.checked_add((n_out as u16) - 1).is_none()
            || args.market_id != anchor_id + (idx as u16)
        {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }
    if let Some(eq) = equation_ext {
        let eq_op = eq.eq_op;
        let feed_b = eq.feed_b_id;
        let linked_ev = eq.linked_event_mkt_id;
        let scale_exp = eq.scale_exp;
        if eq_op == EQ_OP_NONE {
            if feed_b != 0 || linked_ev != 0 || scale_exp != 0 {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            return Ok(());
        }
        let feed_a_ok = if eq_op == EQ_OP_FUNDING_RATE_EMA && is_permissionless {
            args.pyth_lazer_feed_id == 0
        } else {
            args.pyth_lazer_feed_id != 0
        };
        if args.instrument_kind != INSTRUMENT_LINEAR_PERP
            || args.resolution_kind != RESOLUTION_PERPETUAL
            || (args.risk_group_id as usize) >= 3
            || !feed_a_ok
            || args.init_mark_prob_or_price_bps == 0
            || !(EQ_MIN_SCALE_EXP..=EQ_MAX_SCALE_EXP).contains(&scale_exp)
        {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        match eq_op {
            EQ_OP_RATIO => {
                if feed_b == 0 || feed_b == args.pyth_lazer_feed_id || linked_ev != 0 {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            }
            EQ_OP_SPREAD => {
                if feed_b == 0 || feed_b == args.pyth_lazer_feed_id {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            }
            EQ_OP_PRODUCT => {
                if feed_b == 0 || linked_ev != 0 {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            }
            EQ_OP_PROB_WEIGHTED => {
                if feed_b != 0
                    || linked_ev == 0
                    || linked_ev == args.market_id
                    || contingent_ext.is_some()
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
                let Some(ev) = opt_linked_event else {
                    return Err(MeridianError::MissingMarketState);
                };
                if ev.market_id != linked_ev
                    || ev.instrument_kind != INSTRUMENT_BINARY_OUTCOME
                    || ev.market_status != MARKET_STATUS_ACTIVE
                    || ev.is_micro_slab_wind_down()
                    || (is_permissionless && ev.amm_total_lp_shares == 0)
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            }
            EQ_OP_FUNDING_RATE_EMA => {
                if contingent_ext.is_some()
                    || args.amm_initial_l_lots != 0
                    || linked_ev == 0
                    || linked_ev == args.market_id
                    || !(FUNDING_EMA_MIN_SCALE_EXP..=FUNDING_EMA_MAX_SCALE_EXP).contains(&scale_exp)
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
                let Some(par_micro) = funding_par_micro(feed_b) else {
                    return Err(MeridianError::InvalidLeverageParameters);
                };
                let Some(unit_micro) = funding_unit_100pct_micro(scale_exp) else {
                    return Err(MeridianError::InvalidLeverageParameters);
                };
                if par_micro < unit_micro {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
                let Some(src) = opt_linked_event else {
                    return Err(MeridianError::MissingMarketState);
                };
                let Some(src_slab) = opt_source_slab else {
                    return Err(MeridianError::InvalidDiscriminator);
                };
                let src_eligible = !src.is_micro_slab()
                    || (src.is_micro_slab_graduated() && !src.is_micro_slab_wind_down());
                if (!is_permissionless
                    && linked_ev >= MICRO_MIN_MARKET_ID
                    && !src.is_micro_slab_graduated())
                    || src.market_id != linked_ev
                    || src.instrument_kind != INSTRUMENT_LINEAR_PERP
                    || src.is_contingent_perp()
                    || src.is_equation_market()
                    || !src_eligible
                    || src.market_status != MARKET_STATUS_ACTIVE
                    || src_slab.header.market_id != src.market_id
                    || src_slab.header.has_funding_child()
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            }
            _ => return Err(MeridianError::InvalidLeverageParameters),
        }
    }
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn apply_micro_creator_debit(
    global: &GlobalConfig,
    now_ts_s: i64,
    mext: &MicroSlabInitExt,
    creator_margin: &mut MarginAccount,
    creator_extra_mkts: &[&MarketState],
    precomputed_init_pairs: u64,
) -> MeridianResult<(u64, u64, [u8; 32], u64)> {
    let bond = mext.bond_micro_usdc;
    let seed_usdc = precomputed_init_pairs
        .checked_mul(1_000_000)
        .ok_or(MeridianError::MathOverflow)?;
    let total_debit = bond
        .checked_add(seed_usdc)
        .ok_or(MeridianError::MathOverflow)?;
    let prev_usdc = creator_margin.usdc_balance_micro;
    creator_margin.usdc_balance_micro = prev_usdc
        .checked_sub(total_debit as i64)
        .ok_or(MeridianError::MathOverflow)?;
    if creator_margin.active_perp_mask != 0
        || creator_margin.active_outcome_mask != 0
        || (creator_margin.account_flags & 0xF0) != 0
    {
        clear_expired_anomaly_profit_slots(creator_margin, creator_extra_mkts, now_ts_s);
        let (h_after, eq_after, _, _) = evaluate_margin_account_span_health_with_markets(
            global,
            creator_margin,
            creator_extra_mkts,
            now_ts_s,
            false,
        );
        if h_after < 10_000 || eq_after < 0 {
            creator_margin.usdc_balance_micro = prev_usdc;
            return Err(MeridianError::InsufficientMargin);
        }
    }
    Ok((
        creator_margin.margin_key_prefix(),
        bond,
        creator_margin.owner,
        mext.upper_strike_micro_usdc(),
    ))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn init_binary_amm_and_simplex(
    market: &mut MarketState,
    market_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &InitMarketArgs,
    simplex_ext: Option<SimplexMarketInitExt>,
    micro_init_params: Option<(u64, u64, [u8; 32], u64)>,
    opt_simplex_anchor: Option<&mut MarketState>,
    opt_creator_lp_pos: Option<&mut LpPosition>,
) {
    let p_bps = args.init_mark_prob_or_price_bps.clamp(1, 9_999);
    let p_q64 = bps_to_q64(p_bps);
    market.mark_price_q64 = AlignedI128::from_i128(p_q64);
    market.index_price_q64 = market.mark_price_q64;
    market.ema_price_300s_q64 = market.mark_price_q64;
    market.vwap_price_300s_bps = p_bps as u32;

    if let Some(sext) = simplex_ext {
        market.init_simplex_config(
            sext.simplex_group_id,
            sext.simplex_n_outcomes,
            sext.simplex_outcome_idx,
            sext.simplex_anchor_market_id,
        );
        if let Some((creator_prefix, _, _, k_hi)) = micro_init_params {
            if sext.simplex_outcome_idx == 0 {
                market.set_simplex_init_mask(0x01);
                market.set_simplex_last_boundary_micro(args.parametric_strike_micro_usdc);
                market.set_simplex_creator_prefix(creator_prefix);
            } else {
                if args.comparison_op == COMPARE_IN_RANGE {
                    market.set_upper_strike_micro_usdc(k_hi);
                }
                if let Some(anchor) = opt_simplex_anchor {
                    let next_mask = anchor.simplex_init_mask() | (1u8 << sext.simplex_outcome_idx);
                    anchor.set_simplex_init_mask(next_mask);
                    if args.comparison_op == COMPARE_IN_RANGE {
                        anchor.set_simplex_last_boundary_micro(k_hi);
                    }
                }
            }
        }
    }

    if args.amm_initial_l_lots > 0 {
        let z0_q64 = normal_ppf_q64(p_q64);
        let (phi0_q64, _, _) = normal_pdf_cdf_q64(z0_q64);
        let l0_q64 = (args.amm_initial_l_lots as i128) << 64;
        let (x0_q64, y0_q64) = optimal_reserves_q64(z0_q64, l0_q64);
        market.amm_yes_reserve_q64 = AlignedI128::from_i128(x0_q64);
        market.amm_no_reserve_q64 = AlignedI128::from_i128(y0_q64);
        market.amm_l0_q64 = AlignedI128::from_i128(l0_q64);
        market.amm_l_eff_q64 = AlignedI128::from_i128(l0_q64);
        market.amm_score_z_q64 = AlignedI128::from_i128(z0_q64);
        market.amm_phi_z_q64 = AlignedI128::from_i128(phi0_q64);
        market.amm_total_lp_shares = args.amm_initial_l_lots;
        market.amm_last_decay_ts_s = now_ts_s;

        let init_pairs = ((x0_q64.max(y0_q64) + ONE_Q64 - 1) >> 64).max(0) as u64;
        market.vault_minted_pairs_lots = init_pairs;
        market.open_interest_lots = init_pairs;
        market.oi_window_start_lots = init_pairs;
        let tau0_s = (args.expiry_ts_s - now_ts_s).max(60) as u64;
        market.set_amm_epoch_anchor(x0_q64, y0_q64, l0_q64, tau0_s, 0, 0, 0);

        if let Some((_, _, creator_owner, _)) = micro_init_params {
            if let Some(lp_pos) = opt_creator_lp_pos {
                lp_pos.discriminator = crate::DISC_LP_POSITION;
                lp_pos.vault_or_market = market_pubkey;
                lp_pos.owner = creator_owner;
                lp_pos.lp_shares = args.amm_initial_l_lots;
                lp_pos.reward_debt_usdc_q64 = AlignedI128::ZERO;
                lp_pos.reward_debt_yes_q64 = AlignedI128::ZERO;
                lp_pos.reward_debt_no_q64 = AlignedI128::ZERO;
            }
        }

        if simplex_ext.is_some() {
            if micro_init_params.is_none() {
                market.init_or_pm_amm(OR_FLAG_ASYM_FEE_ENABLED, 0, 0);
            }
        } else if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
            && args.parametric_strike_micro_usdc > 0
        {
            market.init_or_pm_amm(
                OR_FLAG_ENABLED | OR_FLAG_ASYM_FEE_ENABLED | OR_FLAG_RV_EWMA_ENABLED,
                OR_DEFAULT_SIGMA_BPS,
                z0_q64,
            );
        } else {
            market.init_or_pm_amm(OR_FLAG_ASYM_FEE_ENABLED, 0, 0);
        }
    }
}

/// Opcode `0x01`: Full V6.2 Universal Permissionless `InitMarketAndSlab` supporting all 6
/// permissionless market types (Types 1–6), Simplex sequential anchor binding (`opt_simplex_anchor`),
/// and creator-owned initial `pm-AMM` LP shares (`opt_creator_lp_pos`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn init_market_and_slab_v6(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    market_pubkey: [u8; 32],
    slab_pubkey: [u8; 32],
    usdc_vault_pubkey: [u8; 32],
    pyth_pull_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &InitMarketArgs,
    contingent_ext: Option<ContingentPerpInitExt>,
    simplex_ext: Option<SimplexMarketInitExt>,
    equation_ext: Option<MarketEquationInitExt>,
    opt_linked_event: Option<&MarketState>,
    opt_source_slab: Option<&mut OrderbookSlab>,
    mut micro_ext: Option<(MicroSlabInitExt, &mut MarginAccount, &[&MarketState])>,
    opt_simplex_anchor: Option<&mut MarketState>,
    opt_creator_lp_pos: Option<&mut LpPosition>,
) -> MeridianResult<()> {
    if market.market_status != 0 {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if args.instrument_kind == INSTRUMENT_LINEAR_PERP
        && args.resolution_kind == RESOLUTION_NON_PARAMETRIC_DCR
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.resolution_kind == RESOLUTION_NON_PARAMETRIC_DCR && args.risk_group_id < 3 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.amm_initial_l_lots > MAX_ORDER_LOTS {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let precomputed_init_pairs: u64 =
        if args.instrument_kind == INSTRUMENT_BINARY_OUTCOME && args.amm_initial_l_lots > 0 {
            let p_bps = args.init_mark_prob_or_price_bps.clamp(1, 9_999);
            let p_q64 = bps_to_q64(p_bps);
            let z0_q64 = normal_ppf_q64(p_q64);
            let l0_q64 = (args.amm_initial_l_lots as i128) << 64;
            let (x0_q64, y0_q64) = optimal_reserves_q64(z0_q64, l0_q64);
            ((x0_q64.max(y0_q64) + ONE_Q64 - 1) >> 64).max(0) as u64
        } else {
            0
        };
    let is_permissionless = micro_ext.is_some();

    if let Some((ref mext, ref creator_margin, creator_extra_mkts)) = micro_ext {
        validate_micro_and_simplex_init(
            global,
            now_ts_s,
            args,
            contingent_ext,
            simplex_ext,
            equation_ext,
            mext,
            creator_margin,
            creator_extra_mkts,
            opt_simplex_anchor.as_deref(),
            opt_creator_lp_pos.as_deref(),
            precomputed_init_pairs,
        )?;
    }
    if contingent_ext.is_some() || simplex_ext.is_some() || equation_ext.is_some() {
        validate_init_market_extensions(
            args,
            is_permissionless,
            contingent_ext,
            simplex_ext,
            equation_ext,
            opt_linked_event,
            opt_source_slab.as_deref(),
        )?;
    }

    let mut micro_init_params: Option<(u64, u64, [u8; 32], u64)> = None;
    if let Some((mext, ref mut creator_margin, creator_extra_mkts)) = micro_ext {
        micro_init_params = Some(apply_micro_creator_debit(
            global,
            now_ts_s,
            &mext,
            creator_margin,
            creator_extra_mkts,
            precomputed_init_pairs,
        )?);
    }

    market.discriminator = crate::DISC_MARKET_STATE;
    market.market_id = args.market_id;
    market.instrument_kind = args.instrument_kind;
    market.risk_group_id = args.risk_group_id;
    market.market_status = MARKET_STATUS_ACTIVE;
    market.resolution_kind = args.resolution_kind;
    market.bump = args.bump;
    market.vault_bump = args.vault_bump;
    market.orderbook_slab = slab_pubkey;
    market.usdc_vault = usdc_vault_pubkey;
    market.pyth_pull_price_account = pyth_pull_pubkey;
    market.pyth_lazer_feed_id = args.pyth_lazer_feed_id;
    market.base_taker_fee_bps = args.base_taker_fee_bps;
    market.base_maker_rebate_bps = args.base_maker_rebate_bps;
    market.lot_size_micro_usdc = args.lot_size_micro_usdc.max(1);
    market.last_lazer_ts_us = if micro_init_params.is_some()
        && args.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
    {
        0
    } else {
        (now_ts_s.max(0) as u64) * 1_000_000
    };
    market.expiry_ts_s = args.expiry_ts_s;
    market.parametric_strike_q64 =
        AlignedI128::from_i128((args.parametric_strike_micro_usdc as i128) << 64);
    market.amm_f_base_bps = args.amm_f_base_bps.max(10);
    market.comparison_op = args.comparison_op;
    market.resolution_spec_hash = args.resolution_spec_hash;
    market.dcr_state = DCR_STATE_UNRESOLVED;
    if micro_init_params.is_some() {
        market.d_eff_micro_usdc = 0;
        market.d_raw_last_micro_usdc = 0;
    } else {
        market.d_eff_micro_usdc = args.init_d_eff_micro_usdc.max(1_000_000_000);
        market.d_raw_last_micro_usdc = market.d_eff_micro_usdc;
    }
    market.d_eff_last_ts_s = now_ts_s;
    market.last_funding_ts_s = now_ts_s;
    market.set_vwap_window_start_ts_s(now_ts_s);

    let raw_tick_unit = u32::from_le_bytes([args._pad0[0], args._pad0[1], args._pad0[2], 0]);
    market.tick_size_micro_usdc = if args.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        100
    } else if raw_tick_unit == 0 {
        1_000_000
    } else {
        raw_tick_unit
    };

    let base_global_tick = if args.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        init_binary_amm_and_simplex(
            market,
            market_pubkey,
            now_ts_s,
            args,
            simplex_ext,
            micro_init_params,
            opt_simplex_anchor,
            opt_creator_lp_pos,
        );
        0i64
    } else {
        let active_eq_op = equation_ext.map_or(EQ_OP_NONE, |e| e.eq_op);
        let init_price_micro: i128 = if active_eq_op == EQ_OP_PROB_WEIGHTED {
            let init_m = (args.init_mark_prob_or_price_bps as u64) * 1_000_000;
            let ev = opt_linked_event.ok_or(MeridianError::MissingMarketState)?;
            let ev_p_bps = ((ev.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u128;
            let init_idx = crate::mul_div_u128_ceil(init_m as u128, 10_000, ev_p_bps)
                .min(MAX_EQ_MARK_MICRO_USDC as u128) as u64;
            market.mark_price_q64 = AlignedI128::from_i128((init_m as i128) << 64);
            market.ema_price_300s_q64 = market.mark_price_q64;
            market.index_price_q64 = AlignedI128::from_i128((init_idx as i128) << 64);
            init_m as i128
        } else if active_eq_op == EQ_OP_FUNDING_RATE_EMA {
            let eq = equation_ext.ok_or(MeridianError::InvalidLeverageParameters)?;
            let par_micro =
                funding_par_micro(eq.feed_b_id).ok_or(MeridianError::InvalidLeverageParameters)?;
            let src = opt_linked_event.ok_or(MeridianError::MissingMarketState)?;
            let d_gate_init = src.d_eff_micro_usdc.min(src.d_raw_last_micro_usdc);
            market.mark_price_q64 = AlignedI128::from_i128((par_micro as i128) << 64);
            market.ema_price_300s_q64 = market.mark_price_q64;
            market.index_price_q64 = AlignedI128::from_i128((d_gate_init as i128) << 64);
            par_micro as i128
        } else {
            let init_m = if args.resolution_kind == RESOLUTION_PERPETUAL
                && (args.init_mark_prob_or_price_bps == 0 || micro_init_params.is_some())
                && args.parametric_strike_micro_usdc > 0
                && args.parametric_strike_micro_usdc <= MICRO_MAX_STRIKE_MICRO_USDC
            {
                args.parametric_strike_micro_usdc as i128
            } else {
                (args.init_mark_prob_or_price_bps.max(1) as i128) * 1_000_000
            };
            let price_q64 = init_m << 64;
            market.mark_price_q64 = AlignedI128::from_i128(price_q64);
            market.index_price_q64 = market.mark_price_q64;
            market.ema_price_300s_q64 = market.mark_price_q64;
            init_m
        };
        market.last_lazer_ts_us =
            (now_ts_s.saturating_sub(5).max(0) as u64).saturating_mul(1_000_000);
        let tick_sz = market.tick_size_micro_usdc.max(1) as u64;
        let init_price_i64 = init_price_micro as i64;
        let mark_tick = if init_price_i64 <= 0 {
            5_000u64
        } else {
            ((init_price_i64 as u64) / tick_sz).max(5_000)
        };
        (((mark_tick - 4_992) >> 6) << 6) as i64
    };

    if let Some(ext) = contingent_ext {
        market.set_contingent_config(
            ext.event_market_id,
            ext.trigger_outcome,
            ext.target_perp_market_id,
        );
    }
    if let Some(eq) = equation_ext {
        if eq.eq_op != EQ_OP_NONE {
            market.set_equation_config(
                eq.feed_b_id,
                eq.eq_op,
                eq.linked_event_mkt_id,
                eq.scale_exp,
            );
        }
    }

    initialize_slab_in_place_with_tick_size(
        slab,
        market_pubkey,
        args.market_id,
        args.instrument_kind,
        base_global_tick,
        args.slab_bump,
        market.tick_size_micro_usdc,
    );
    let init_oracle_mark_tick = if args.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        args.init_mark_prob_or_price_bps.clamp(1, 9_999) as i64
    } else {
        let mark_micro = (market.mark_price_q64.to_i128() >> 64).max(1) as i64;
        let tick_sz = market.tick_size_micro_usdc.max(1) as u64;
        if mark_micro <= 0 {
            1i64
        } else {
            (((mark_micro as u64) / tick_sz) as i64).max(1)
        }
    };
    slab.header.set_last_oracle_mark_tick(init_oracle_mark_tick);

    // Gate 5 `#6B`: Initialize funding-perp slab EMA metadata & claim source slab child slot (`<= 1`/source)
    if equation_ext.is_some_and(|e| e.eq_op == EQ_OP_FUNDING_RATE_EMA) {
        slab.header.set_funding_rate_ema_q64(0);
        slab.header.set_funding_ema_meta(now_ts_s, false, 0);
        if let Some(src_slab) = opt_source_slab {
            src_slab.header.claim_funding_child(args.market_id);
        }
    }

    // Gate 5 `#7` + V6.2: Initialize isolated micro-slab custody & graduation metadata (`SlabHeader[5..=11, 15]` + `_pad_dcr`)
    if let Some((creator_prefix, bond_micro, _, _)) = micro_init_params {
        slab.header.set_micro_creator_margin_prefix(creator_prefix);
        slab.header.set_micro_bond_micro_usdc(bond_micro);
        slab.header
            .set_micro_grad_last_ckpt_ts_s(now_ts_s.clamp(0, u32::MAX as i64) as u32);
        slab.header.set_micro_grad_min_depth_kusd(u16::MAX);
        slab.header.set_micro_created_ts_s(now_ts_s);
        set_micro_mode(market, &mut slab.header, MICRO_FLAG_ISOLATED);
    }

    global.total_markets_created = global.total_markets_created.saturating_add(1);
    Ok(())
}

#[inline(never)]
fn compute_nav_minted_shares(
    deposit_amount: u64,
    pre_eq: u64,
    pre_shares: u64,
) -> MeridianResult<u64> {
    if pre_eq == 0 && pre_shares > 0 {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    if pre_shares == 0 && pre_eq > 0 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    if pre_shares == 0 && pre_eq == 0 {
        return Ok(deposit_amount);
    }
    let s = crate::mul_div_u128_floor(deposit_amount as u128, pre_shares as u128, pre_eq as u128);
    if s == 0 || s > (u64::MAX as u128) {
        return Err(MeridianError::MathOverflow);
    }
    Ok(s as u64)
}

/// Opcode `0x05`: `InitOrFundLiquidityVault` — Initializes `BackstopMlpVault` (`vault_kind == 0`)
/// or `JuniorTailVault` (`vault_kind == 1`) in-place and/or funds `total_equity_micro_usdc` (`[P0-6]`).
#[inline(never)]
pub fn init_or_fund_liquidity_vault(
    global: &GlobalConfig,
    vault: &mut LiquidityVault,
    args: &InitOrFundVaultArgs,
) -> MeridianResult<u64> {
    if args.vault_kind != VAULT_KIND_BACKSTOP_MLP && args.vault_kind != VAULT_KIND_JUNIOR_TAIL {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.deposit_amount_micro_usdc > (i64::MAX as u64) {
        return Err(MeridianError::MathOverflow);
    }

    let is_fresh = vault.usdc_token_vault == [0u8; 32]
        && vault.total_equity_micro_usdc == 0
        && vault.bump == 0;
    if is_fresh {
        vault.discriminator = crate::DISC_LIQUIDITY_VAULT;
        vault.usdc_token_vault = global.insurance_vault;
        vault.vault_kind = args.vault_kind;
        vault.bump = args.bump;
        let def_single = if args.vault_kind == VAULT_KIND_BACKSTOP_MLP {
            200
        } else {
            300
        };
        let def_group = if args.vault_kind == VAULT_KIND_BACKSTOP_MLP {
            600
        } else {
            900
        };
        vault.max_single_market_cap_bps = if args.max_single_market_cap_bps == 0 {
            def_single
        } else {
            args.max_single_market_cap_bps.clamp(50, 5_000)
        };
        vault.max_group_cap_bps = if args.max_group_cap_bps == 0 {
            def_group
        } else {
            args.max_group_cap_bps.clamp(100, 9_000)
        };
        vault.max_utilization_bps = if args.max_utilization_bps == 0 {
            8_000
        } else {
            args.max_utilization_bps.clamp(1_000, 9_500)
        };
        vault.cooldown_seconds = if args.cooldown_seconds == 0 {
            8_640
        } else {
            args.cooldown_seconds
        };
    } else {
        if vault.discriminator != crate::DISC_LIQUIDITY_VAULT
            || vault.vault_kind != args.vault_kind
            || (vault.bump != 0 && vault.bump != args.bump)
        {
            return Err(MeridianError::InvalidDiscriminator);
        }
        if vault.usdc_token_vault == [0u8; 32] {
            vault.usdc_token_vault = global.insurance_vault;
        }
        if vault.bump == 0 {
            vault.bump = args.bump;
        }
    }

    if args.deposit_amount_micro_usdc > 0 {
        let pre_eq = vault.total_equity_micro_usdc;
        let pre_shares = vault.total_lp_shares;
        // `[P0-9]`: Prevent share-dilution & dust-theft attacks on legacy `0x05` funding!
        let minted_shares =
            compute_nav_minted_shares(args.deposit_amount_micro_usdc, pre_eq, pre_shares)?;
        vault.total_equity_micro_usdc = vault
            .total_equity_micro_usdc
            .checked_add(args.deposit_amount_micro_usdc)
            .ok_or(MeridianError::MathOverflow)?;
        vault.total_lp_shares = vault
            .total_lp_shares
            .checked_add(minted_shares)
            .ok_or(MeridianError::MathOverflow)?;
        if vault.total_equity_micro_usdc > (i64::MAX as u64) {
            return Err(MeridianError::MathOverflow);
        }
    }

    Ok(vault.total_equity_micro_usdc)
}

/// Opcode `0x05` helper with `GlobalConfig` unencumbered protocol USDC float accounting (`[G3-P0-4]`):
/// Credits `VAULT_KIND_BACKSTOP_MLP` USDC deposits into `global.protocol_usdc_float_cents` so
/// `100% JitoSOL`/`SOL` realized negative-USDC balances are strictly bounded by physical `InsuranceVault` float.
pub fn init_or_fund_liquidity_vault_with_float(
    global: &mut GlobalConfig,
    vault: &mut LiquidityVault,
    args: &InitOrFundVaultArgs,
) -> MeridianResult<u64> {
    let pre_eq = vault.total_equity_micro_usdc;
    let total_eq = init_or_fund_liquidity_vault(global, vault, args)?;
    if args.vault_kind == VAULT_KIND_BACKSTOP_MLP && args.deposit_amount_micro_usdc > 0 {
        global.add_protocol_fee_float_telescoping(pre_eq, total_eq);
    }
    Ok(total_eq)
}

/// `[P0-3]`: NAV-preserving Liquidity Vault LP Deposit (`0x05` with `LpPosition` minting) so every
/// `BackstopMlpVault` / `JuniorTailVault` depositor receives exact proportional withdrawable shares!
#[allow(clippy::too_many_arguments)]
pub fn deposit_liquidity_vault_lp(
    global: &mut GlobalConfig,
    vault: &mut LiquidityVault,
    vault_pubkey: [u8; 32],
    lp_margin: &mut crate::state::MarginAccount,
    lp_pos: &mut crate::state::LpPosition,
    now_ts_s: i64,
    args: &InitOrFundVaultArgs,
) -> MeridianResult<u64> {
    if args.deposit_amount_micro_usdc == 0 {
        let _ = init_or_fund_liquidity_vault(global, vault, args)?;
        return Ok(0);
    }
    lp_margin.sync_active_masks();
    if lp_margin.has_leveraged_perp_exposure() {
        return Err(MeridianError::InsufficientMargin);
    }
    let dep_i64 =
        i64::try_from(args.deposit_amount_micro_usdc).map_err(|_| MeridianError::MathOverflow)?;
    if lp_margin.usdc_balance_micro < dep_i64 {
        return Err(MeridianError::InsufficientMargin);
    }
    let pre_eq = vault.total_equity_micro_usdc;
    let pre_shares = vault.total_lp_shares;

    // Initialize vault metadata if fresh (with deposit = 0 first so we mint exact NAV shares)
    let mut init_only = *args;
    init_only.deposit_amount_micro_usdc = 0;
    let _ = init_or_fund_liquidity_vault(global, vault, &init_only)?;

    // `[P0-9]`: Reject deposits into a wiped-out vault (`pre_eq == 0 && pre_shares > 0`) or a
    // stranded-equity vault (`pre_shares == 0 && pre_eq > 0`), and mint strictly NAV-proportional shares!
    let minted_shares =
        compute_nav_minted_shares(args.deposit_amount_micro_usdc, pre_eq, pre_shares)?;

    let next_eq = vault
        .total_equity_micro_usdc
        .checked_add(args.deposit_amount_micro_usdc)
        .ok_or(MeridianError::MathOverflow)?;
    if next_eq > (i64::MAX as u64) {
        return Err(MeridianError::MathOverflow);
    }
    let next_total_shares = vault
        .total_lp_shares
        .checked_add(minted_shares)
        .ok_or(MeridianError::MathOverflow)?;

    let cur_epoch = vault.share_epoch();
    if lp_pos.owner == [0u8; 32] && lp_pos.lp_shares == 0 {
        lp_pos.discriminator = crate::DISC_LP_POSITION;
        lp_pos.owner = lp_margin.owner;
        lp_pos.vault_or_market = vault_pubkey;
        lp_pos.lp_shares = minted_shares;
        // Record deposit timestamp in `.lo` (cooldown) and vault `share_epoch` in `.hi`
        lp_pos.reward_debt_usdc_q64 = AlignedI128 {
            lo: now_ts_s.max(0) as u64,
            hi: cur_epoch as i64,
        };
    } else {
        if lp_pos.discriminator != crate::DISC_LP_POSITION
            || lp_pos.owner != lp_margin.owner
            || lp_pos.vault_or_market != vault_pubkey
        {
            return Err(MeridianError::UnauthorizedCaller);
        }
        // If this `LpPosition` holds worthless shares from a wiped-out prior epoch, zero them cleanly!
        if (lp_pos.reward_debt_usdc_q64.hi as u64) != cur_epoch {
            lp_pos.lp_shares = 0;
            lp_pos.reward_debt_usdc_q64.hi = cur_epoch as i64;
        }
        lp_pos.lp_shares = lp_pos
            .lp_shares
            .checked_add(minted_shares)
            .ok_or(MeridianError::MathOverflow)?;
        lp_pos.reward_debt_usdc_q64.lo = now_ts_s.max(0) as u64;
    }

    lp_margin.usdc_balance_micro -= dep_i64;
    vault.total_equity_micro_usdc = next_eq;
    vault.total_lp_shares = next_total_shares;
    if args.vault_kind == VAULT_KIND_BACKSTOP_MLP {
        global.add_protocol_fee_float_telescoping(pre_eq, next_eq);
    }
    Ok(minted_shares)
}

/// Admin-only epoch-safe recovery for a wiped-out `LiquidityVault` (`total_equity == 0`,
/// `locked_exposure == 0`, `total_lp_shares > 0`). Increments `vault.share_epoch()` so stale
/// `LpPosition` accounts from the wiped epoch can never dilute/steal fresh deposits, while
/// still allowing old LPs to burn their worthless shares to 0 and reclaim `LpPosition` rent via `0x09`.
pub fn reset_wiped_liquidity_vault_shares(vault: &mut LiquidityVault) -> MeridianResult<u64> {
    if vault.discriminator != crate::DISC_LIQUIDITY_VAULT {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if vault.total_equity_micro_usdc != 0
        || vault.locked_exposure_micro_usdc != 0
        || vault.total_lp_shares == 0
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let next_epoch = vault
        .share_epoch()
        .checked_add(1)
        .ok_or(MeridianError::MathOverflow)?;
    vault.set_share_epoch(next_epoch);
    vault.total_lp_shares = 0;
    Ok(next_epoch)
}

/// `[P0-3]`: Withdrawable Safety Vault LP Shares (`0x05` with `VaultWithdrawExt { is_withdraw: 1 }`).
/// Enforces LP cooldown, utilization cap (`locked_exposure / next_equity <= max_utilization_bps`),
/// and `GlobalConfig` 80% borrow-cap backing on `BackstopMlpVault` withdrawals.
pub fn withdraw_liquidity_vault_lp(
    global: &mut GlobalConfig,
    vault: &mut LiquidityVault,
    vault_pubkey: [u8; 32],
    lp_margin: &mut crate::state::MarginAccount,
    lp_pos: &mut crate::state::LpPosition,
    now_ts_s: i64,
    burn_shares: u64,
) -> MeridianResult<u64> {
    if (global.global_pause_flags & crate::state::PAUSE_FLAG_WITHDRAWALS) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if burn_shares == 0
        || lp_pos.discriminator != crate::DISC_LP_POSITION
        || lp_pos.owner != lp_margin.owner
        || lp_pos.vault_or_market != vault_pubkey
        || lp_pos.lp_shares < burn_shares
    {
        return Err(MeridianError::InsufficientMargin);
    }
    // Stale-epoch wiped-out LP shares: zero `lp_pos.lp_shares` cleanly (payout = 0) without
    // touching the new epoch's `vault.total_lp_shares` or `vault.total_equity_micro_usdc` so the LP
    // can reclaim SOL rent via `0x09` and can NEVER steal new-epoch equity!
    let cur_epoch = vault.share_epoch();
    if (lp_pos.reward_debt_usdc_q64.hi as u64) != cur_epoch {
        lp_pos.lp_shares = 0;
        lp_pos.reward_debt_usdc_q64.hi = cur_epoch as i64;
        return Ok(0);
    }
    if vault.total_lp_shares == 0 || burn_shares > vault.total_lp_shares {
        return Err(MeridianError::InsufficientMargin);
    }
    let last_dep_ts = lp_pos.reward_debt_usdc_q64.lo as i64;
    if last_dep_ts > 0 && now_ts_s < last_dep_ts.saturating_add(vault.cooldown_seconds as i64) {
        return Err(MeridianError::FastTrackNotUnlocked);
    }

    let withdraw_micro = crate::mul_div_u128_floor(
        vault.total_equity_micro_usdc as u128,
        burn_shares as u128,
        vault.total_lp_shares as u128,
    ) as u64;
    if withdraw_micro == 0 && vault.total_equity_micro_usdc > 0 {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    let pre_eq = vault.total_equity_micro_usdc;
    let next_eq = pre_eq
        .checked_sub(withdraw_micro)
        .ok_or(MeridianError::InsufficientVaultLiquidity)?;
    if next_eq < vault.locked_exposure_micro_usdc {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    // Enforce post-withdrawal vault utilization ceiling
    if vault.locked_exposure_micro_usdc > 0 {
        let max_allowed_locked = crate::mul_div_u128_floor(
            next_eq as u128,
            vault.max_utilization_bps.max(1_000) as u128,
            10_000,
        );
        if (vault.locked_exposure_micro_usdc as u128) > max_allowed_locked {
            return Err(MeridianError::VaultVaRCapExceeded);
        }
    }
    // For BackstopMlpVault, enforce exact telescoping floor-unit float accounting so remaining
    // protocol USDC float strictly backs active borrowed USDC without u64 saturation or
    // dust-withdrawal float destruction (`[Adversarial P0-1]`, `[Forensic P1-1]`).
    let next_backstop_float_units = if vault.vault_kind == VAULT_KIND_BACKSTOP_MLP {
        let unit = global.usdc_float_unit_micro();
        let sub_units = u32::try_from((pre_eq / unit).saturating_sub(next_eq / unit))
            .map_err(|_| MeridianError::InsufficientVaultLiquidity)?;
        let next_float_units = global
            .protocol_usdc_float_cents()
            .checked_sub(sub_units)
            .ok_or(MeridianError::InsufficientVaultLiquidity)?;
        let next_borrow_cap = (((next_float_units as u64)
            * crate::state::PROTOCOL_BORROW_CAP_BPS)
            / 10_000) as u32;
        if global.total_borrowed_usdc_cents() > next_borrow_cap {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
        Some(next_float_units)
    } else {
        None
    };

    let credit_i64 = i64::try_from(withdraw_micro).map_err(|_| MeridianError::MathOverflow)?;
    lp_margin.usdc_balance_micro = lp_margin
        .usdc_balance_micro
        .checked_add(credit_i64)
        .ok_or(MeridianError::MathOverflow)?;
    vault.total_equity_micro_usdc = next_eq;
    vault.total_lp_shares -= burn_shares;
    lp_pos.lp_shares -= burn_shares;
    if let Some(next_float_units) = next_backstop_float_units {
        global.set_protocol_usdc_float_cents(next_float_units);
    }
    Ok(withdraw_micro)
}

/// `[P0-3]`: Release `LiquidityVault` per-market & per-group VaR exposure buckets cleanly when
/// bad debt is recovered or a resolved market closes (prevents permanent bucket saturation!).
#[inline]
pub fn release_vault_market_exposure(
    vault: &mut LiquidityVault,
    market_id: u16,
    risk_group_id: u8,
    amount_micro: u64,
) {
    let m_idx = (market_id as usize) % 32;
    let g_idx = (risk_group_id as usize) % 4;
    if let Some(m_exp) = vault.market_exposure_micro_usdc.get_mut(m_idx) {
        *m_exp = m_exp.saturating_sub(amount_micro);
    }
    if let Some(g_exp) = vault.group_exposure_micro_usdc.get_mut(g_idx) {
        *g_exp = g_exp.saturating_sub(amount_micro);
    }
    vault.locked_exposure_micro_usdc = vault
        .locked_exposure_micro_usdc
        .saturating_sub(amount_micro);
}

// ============================================================================
// SUB-SECOND PYTH LAZER & JITOSOL SYNC (`0x02`) + PARAMETRIC AUTO-SETTLE (`0x03`)
// ============================================================================

/// Update `OR-pm-AMM` exogenous 60s spot-RV EWMA and oracle score offset $\delta(t)$ inside `0x02`
/// without mutating physical reserves `(x, y, L)` or epoch decay anchors (`Invention #1`, `0 ULP` decay drift).
#[inline]
pub fn sync_or_pm_amm_offset(market: &mut MarketState, spot_micro: u64, now_ts_s: i64) {
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME
        || !market.or_pm_amm_enabled()
        || market.amm_l_eff_q64.to_i128() < ONE_Q64
        || market.expiry_print_frozen()
        || spot_micro == 0
    {
        return;
    }
    let strike_micro = (market.parametric_strike_q64.to_i128() >> 64).max(0) as u64;
    if strike_micro == 0 {
        return;
    }

    if market.or_rv_ewma_enabled() {
        let prev_spot = market.or_rv_last_spot_micro();
        let now_u32 = now_ts_s.clamp(0, u32::MAX as i64) as u32;
        if prev_spot == 0 {
            market.set_or_rv_last_spot_micro(spot_micro);
            market.set_or_rv_last_ts_s(now_u32);
        } else {
            let prev_ts = market.or_rv_last_ts_s() as i64;
            let dt_rv = now_ts_s.saturating_sub(prev_ts);
            if dt_rv >= OR_RV_BUCKET_SEC {
                let next_sigma =
                    update_or_spot_rv_ewma_bps(market.or_sigma_bps(), prev_spot, spot_micro, dt_rv);
                market.set_or_sigma_bps(next_sigma);
                market.set_or_rv_last_spot_micro(spot_micro);
                market.set_or_rv_last_ts_s(now_u32);
            }
        }
    }

    let tau_rem_sec = if market.expiry_ts_s > 0 {
        (market.expiry_ts_s - now_ts_s).max(60)
    } else {
        86_400
    };
    let z_oracle = compute_or_oracle_score_z_q64(
        spot_micro,
        strike_micro,
        market.comparison_op,
        market.or_sigma_bps(),
        tau_rem_sec,
    );
    let delta = z_oracle.saturating_sub(market.or_anchor_pool_z_q64());
    market.set_or_z_offset_q64(delta);
    refresh_market_amm_cached_price_only(market);
}

/// Opcode `0x02`: `SyncPythLazerAndJito` — Updates market oracle price, enforces non-zero positivity,
/// timestamp monotonicity, confidence ratio cap, and single-slot twist-guard clamp (`<= 25%` deviation
/// from 5-minute EMA unless initialized), updates Asymmetric EMA Depth $D_{\text{eff}}(t)$, accrues
/// perp & Tranched Collar tail funding, and triggers $O(1)$ perp slab re-centering if needed.
#[allow(clippy::too_many_arguments)]
pub fn sync_pyth_lazer_and_jito(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: Option<&mut OrderbookSlab>,
    lazer_ts_us: u64,
    new_price_micro_usdc: u64,
    conf_bps: u16,
    jito_rate_bps: u16,
    raw_book_depth_micro_usdc: u64,
) -> MeridianResult<()> {
    sync_pyth_lazer_and_jito_with_equation(
        global,
        market,
        slab,
        lazer_ts_us,
        new_price_micro_usdc,
        conf_bps,
        None,
        None,
        jito_rate_bps,
        raw_book_depth_micro_usdc,
    )
}

/// Shared `#![no_std]` core perp funding basis & annualized APR calculator (`B-P0-3`, `#103`):
/// - When `mkt.vwap_den_300s > 0`: `clob_px = (mkt.vwap_price_300s_bps as i128) * 10_000`.
/// - When `mkt.vwap_den_300s == 0`:
///   - Core `LinearPerp` (`fallback_ema_q64 = Some(prev_ema)`): preserves Gate 1–4 `(prev_ema >> 64).max(spot)`.
///   - `#6B` Funding Perp (`fallback_ema_q64 = None`): returns `(0, 0)` (zero phantom drift!).
/// - Clamps `basis = clamp(clob_px - spot, ±500 bps * spot)` and computes annualized APR
///   `r_capped = clamp(div_q64_floor(basis, spot) * 1_095, -95% APR, +300% APR)`.
#[inline]
pub fn compute_perp_core_funding_basis_micro(
    mkt: &MarketState,
    spot_micro: u64,
    fallback_ema_q64: Option<i128>,
) -> (i128, i128) {
    let spot = spot_micro.max(1) as i128;
    let clob_px_micro = if mkt.vwap_den_300s > 0 {
        (mkt.vwap_price_300s_bps as i128) * 10_000
    } else if let Some(prev_ema) = fallback_ema_q64 {
        (prev_ema >> 64).max(spot)
    } else {
        return (0, 0);
    };
    let max_basis = (spot * 500) / 10_000;
    let basis_micro = (clob_px_micro - spot).clamp(-max_basis, max_basis);
    let r_raw_q64 = div_q64_floor(basis_micro, spot).saturating_mul(1_095);
    let r_capped_q64 = r_raw_q64.clamp(FUNDING_EMA_MIN_Q64, FUNDING_EMA_MAX_Q64);
    (basis_micro, r_capped_q64)
}

/// Opcode `0x02` extended for Composable Rational Market Equations (`Invention #5`),
/// `OR-pm-AMM` recentering (`Invention #1`), and Rolling 5-Min Anomaly Cooldown (`Invention #4B`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn sync_pyth_lazer_and_jito_with_equation(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: Option<&mut OrderbookSlab>,
    lazer_ts_us: u64,
    price_a_micro: u64,
    conf_a_bps: u16,
    opt_feed_b: Option<(u64, u16)>,
    opt_event_prob: Option<(i128, bool)>,
    jito_rate_bps: u16,
    raw_book_depth_micro_usdc: u64,
) -> MeridianResult<()> {
    sync_pyth_lazer_and_jito_full(
        global,
        market,
        slab,
        lazer_ts_us,
        price_a_micro,
        conf_a_bps,
        opt_feed_b,
        opt_event_prob,
        None,
        jito_rate_bps,
        raw_book_depth_micro_usdc,
    )
}

#[inline(never)]
fn maybe_update_jito_rate(global: &mut GlobalConfig, jito_rate_bps: u16) {
    if jito_rate_bps >= 10_000 {
        global.jitosol_exchange_rate_q64 = AlignedI128::from_i128(bps_to_q64(jito_rate_bps));
    }
}

#[inline(never)]
fn clamp_single_slot_twist_25pct(raw: u64, anchor: u64, floor: u64) -> u64 {
    let lo = crate::mul_div_u128_floor(anchor as u128, 75, 100) as u64;
    let hi = crate::mul_div_u128_floor(anchor as u128, 125, 100) as u64;
    raw.clamp(lo.max(floor), hi.max(floor))
}

struct SyncEqInputs<'a> {
    price_a_micro: u64,
    conf_a_bps: u16,
    opt_feed_b: Option<(u64, u16)>,
    opt_event_prob: Option<(i128, bool)>,
    opt_funding_source: Option<&'a MarketState>,
    eq_floor_micro: u64,
    is_micro: bool,
}

#[inline(never)]
fn sync_step_funding_ema(
    market: &MarketState,
    own_slab: &mut OrderbookSlab,
    opt_funding_source: Option<&MarketState>,
    now_ts_s: i64,
) -> MeridianResult<(u64, u64)> {
    let Some(src) = opt_funding_source else {
        return Err(MeridianError::MissingMarketState);
    };
    let src_eligible_tier = !src.is_micro_slab() || src.is_micro_slab_graduated();
    if src.market_id != market.funding_source_market_id()
        || src.instrument_kind != INSTRUMENT_LINEAR_PERP
        || src.is_contingent_perp()
        || src.is_equation_market()
        || !src_eligible_tier
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let src_active = src.market_status == MARKET_STATUS_ACTIVE && !src.is_micro_slab_wind_down();
    if src_active {
        let src_lazer_ts_s = (src.last_lazer_ts_us / 1_000_000) as i64;
        if src.last_lazer_ts_us == 0 || (now_ts_s - src_lazer_ts_s).abs() > 300 {
            return Err(MeridianError::OracleStaleOrInvalid);
        }
    }
    let d_gate = if src_active {
        src.d_eff_micro_usdc.min(src.d_raw_last_micro_usdc)
    } else {
        0
    };
    let prev_ema = own_slab.header.funding_rate_ema_q64();
    let prev_ema_ts = own_slab.header.funding_ema_last_ts_s();
    let was_init = own_slab.header.funding_ema_initialized();
    let upd_cnt = own_slab.header.funding_ema_update_count();
    let dt_ema = now_ts_s.saturating_sub(prev_ema_ts);
    if dt_ema > 0 {
        let depth_fresh = now_ts_s.saturating_sub(src.d_eff_last_ts_s) <= 300;
        let gate_ok = src_active
            && d_gate >= FUNDING_EMA_MIN_SOURCE_DEPTH_MICRO
            && depth_fresh
            && src.anomaly_cooldown_remaining_s(now_ts_s) == 0;
        if gate_ok {
            let src_spot_micro = (src.mark_price_q64.to_i128() >> 64).max(1) as u64;
            let (_, r_inst_q64) = compute_perp_core_funding_basis_micro(src, src_spot_micro, None);
            let next_ema = step_funding_rate_ema_q64(prev_ema, r_inst_q64, dt_ema, was_init);
            own_slab.header.set_funding_rate_ema_q64(next_ema);
            own_slab
                .header
                .set_funding_ema_meta(now_ts_s, true, upd_cnt.saturating_add(1));
        } else {
            own_slab
                .header
                .set_funding_ema_meta(now_ts_s, was_init, upd_cnt);
        }
    }
    let par_micro = market.funding_par_micro_usdc();
    let mark_micro = eval_funding_rate_mark_micro(
        own_slab.header.funding_rate_ema_q64(),
        par_micro,
        market.equation_scale_exp(),
    )
    .ok_or(MeridianError::MathOverflow)?;
    Ok((mark_micro, d_gate))
}

#[inline(never)]
fn sync_eval_equation_mark(
    market: &MarketState,
    slab: &mut Option<&mut OrderbookSlab>,
    inputs: &SyncEqInputs<'_>,
    now_ts_s: i64,
    prev_lazer_ts_s: i64,
    dt_s: i64,
) -> MeridianResult<(u64, u16, Option<u64>, bool)> {
    let eq_op = market.equation_op();
    let scale_exp = market.equation_scale_exp();
    match eq_op {
        EQ_OP_RATIO | EQ_OP_SPREAD | EQ_OP_PRODUCT => {
            let Some((price_b_micro, conf_b_bps)) = inputs.opt_feed_b else {
                return Err(MeridianError::OracleStaleOrInvalid);
            };
            let eff_conf = inputs.conf_a_bps.saturating_add(conf_b_bps);
            if price_b_micro == 0 || conf_b_bps > 500 || eff_conf > 500 {
                return Err(MeridianError::OracleStaleOrInvalid);
            }
            let val = eval_market_equation_micro_usdc(
                eq_op,
                inputs.price_a_micro,
                price_b_micro,
                0,
                market.equation_spread_bias_usd(),
                scale_exp,
                inputs.eq_floor_micro,
            )
            .ok_or(MeridianError::MathOverflow)?;
            Ok((val, eff_conf, None, false))
        }
        EQ_OP_PROB_WEIGHTED => {
            let Some((event_prob_q64, event_is_resolved)) = inputs.opt_event_prob else {
                return Err(MeridianError::MissingMarketState);
            };
            if !(0..=ONE_Q64).contains(&event_prob_q64) {
                return Err(MeridianError::OracleStaleOrInvalid);
            }
            let raw_spot_a_micro = eval_market_equation_micro_usdc(
                EQ_OP_PROB_WEIGHTED,
                inputs.price_a_micro,
                0,
                ONE_Q64,
                0,
                scale_exp,
                inputs.eq_floor_micro,
            )
            .ok_or(MeridianError::MathOverflow)?;
            let prev_index_micro = (market.index_price_q64.to_i128() >> 64).max(0) as u64;
            let clamped_spot_a = if inputs.is_micro {
                clamp_micro_step_500bps(
                    raw_spot_a_micro,
                    prev_index_micro,
                    now_ts_s,
                    prev_lazer_ts_s,
                    inputs.eq_floor_micro,
                )
            } else if prev_index_micro > 0 && dt_s <= 2 {
                clamp_single_slot_twist_25pct(
                    raw_spot_a_micro,
                    prev_index_micro,
                    inputs.eq_floor_micro,
                )
            } else {
                raw_spot_a_micro
            };
            let raw_mark_micro = eval_market_equation_micro_usdc(
                EQ_OP_PROB_WEIGHTED,
                clamped_spot_a,
                0,
                event_prob_q64,
                0,
                0,
                inputs.eq_floor_micro,
            )
            .ok_or(MeridianError::MathOverflow)?;
            let snap = event_is_resolved && !market.expiry_print_frozen();
            Ok((
                raw_mark_micro,
                inputs.conf_a_bps,
                Some(clamped_spot_a),
                snap,
            ))
        }
        EQ_OP_FUNDING_RATE_EMA => {
            let Some(ref mut own_slab) = *slab else {
                return Err(MeridianError::InvalidDiscriminator);
            };
            let (mark_micro, d_gate) =
                sync_step_funding_ema(market, own_slab, inputs.opt_funding_source, now_ts_s)?;
            Ok((mark_micro, inputs.conf_a_bps, Some(d_gate), false))
        }
        _ => Err(MeridianError::InvalidLeverageParameters),
    }
}

#[inline(never)]
fn sync_binary_amm_and_iv(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    clamped_price_micro: u64,
    now_ts_s: i64,
    dt_s: i64,
) {
    sync_market_amm_decay(market, now_ts_s);
    sync_or_pm_amm_offset(market, clamped_price_micro, now_ts_s);
    if market.vwap_den_300s == 0 {
        let live_mark_bps =
            ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u32;
        let dt_vwap = dt_s.clamp(1, 300) as u64;
        let prev_v = market.vwap_price_300s_bps.clamp(1, 9_999) as u64;
        let next_v = ((prev_v * (300 - dt_vwap) + (live_mark_bps as u64) * dt_vwap) / 300)
            .clamp(1, 9_999) as u32;
        market.vwap_price_300s_bps = next_v;
    }
    if is_market_iv_eligible(global, market, now_ts_s) && market.comparison_op != COMPARE_IN_RANGE {
        let strike_micro = (market.parametric_strike_q64.to_i128() >> 64).max(0) as u64;
        let tau_rem_s = market.expiry_ts_s.saturating_sub(now_ts_s);
        let raw_z = market.amm_score_z_q64.to_i128();
        let signed_z = if market.comparison_op == COMPARE_LESS_OR_EQUAL
            || market.comparison_op == COMPARE_STRICTLY_LESS
        {
            -raw_z
        } else {
            raw_z
        };
        let vol_bps =
            compute_pm_amm_implied_vol_bps(clamped_price_micro, strike_micro, signed_z, tau_rem_s);
        market.set_implied_vol_bps(vol_bps);
        if vol_bps > 0 {
            let g = market.risk_group_id as usize;
            let prev_group_vol = global.group_implied_vol_bps(g);
            let last_iv_ts = market.last_iv_ts_s();
            let iv_dt_s = if last_iv_ts > 0 {
                now_ts_s.saturating_sub(last_iv_ts)
            } else {
                dt_s.max(1)
            };
            if prev_group_vol == 0 || iv_dt_s > 0 {
                let max_step = if prev_group_vol == 0 {
                    MAX_IV_SWAP_STEP_BPS
                } else {
                    (((iv_dt_s.clamp(1, 300) as u32) * 400) / 60).clamp(200, 2_000)
                };
                let smoothed = smooth_group_implied_vol_bps(prev_group_vol, vol_bps, max_step);
                global.set_group_implied_vol_bps(g, smoothed);
                market.set_last_iv_ts_s(now_ts_s);
            }
        }
    } else {
        market.set_implied_vol_bps(0);
    }
}

#[inline(never)]
fn sync_accrue_funding(
    market: &mut MarketState,
    clamped_price_micro: u64,
    prev_ema_q64: i128,
    now_ts_s: i64,
    is_funding_eq: bool,
    is_micro_wind_down: bool,
) {
    let fund_end_ts_s =
        if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME && market.expiry_ts_s > 0 {
            now_ts_s.min(market.expiry_ts_s)
        } else {
            now_ts_s
        };
    let dt_fund_s = (fund_end_ts_s - market.last_funding_ts_s).max(0);
    if dt_fund_s > 0 {
        if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            let tau_rem_s = (market.expiry_ts_s - fund_end_ts_s).max(60);
            let dyn_util_bps = crate::mul_div_u128_floor(
                market.tail_vault_backed_micro_usdc() as u128,
                10_000,
                market.d_eff_micro_usdc.max(1) as u128,
            )
            .clamp(500, 7_800) as u16;
            let r_tail_q64 = compute_tail_hazard_rate_q64(
                ONE_Q64 / 864_000,
                market.amm_phi_z_q64.to_i128(),
                tau_rem_s,
                500,
                dyn_util_bps,
                8_000,
            );
            let delta_tail_q64 = r_tail_q64.saturating_mul(dt_fund_s as i128);
            market.cum_tail_funding_q64 = AlignedI128::from_i128(
                market
                    .cum_tail_funding_q64
                    .to_i128()
                    .saturating_add(delta_tail_q64),
            );
        } else if market.instrument_kind == INSTRUMENT_LINEAR_PERP
            && !market.is_contingent_perp()
            && !is_micro_wind_down
        {
            let fallback_ema = if is_funding_eq {
                None
            } else {
                Some(prev_ema_q64)
            };
            let (basis_micro, _) =
                compute_perp_core_funding_basis_micro(market, clamped_price_micro, fallback_ema);
            let rate_per_lot_sec_q64 = crate::mul_div_i128_trunc(basis_micro << 64, 1, 28_800);
            let delta_fund_q64 = rate_per_lot_sec_q64.saturating_mul(dt_fund_s as i128);
            market.cum_funding_long_q64 = AlignedI128::from_i128(
                market
                    .cum_funding_long_q64
                    .to_i128()
                    .saturating_add(delta_fund_q64),
            );
            market.cum_funding_short_q64 = AlignedI128::from_i128(
                market
                    .cum_funding_short_q64
                    .to_i128()
                    .saturating_sub(delta_fund_q64),
            );
        }
        market.last_funding_ts_s = fund_end_ts_s;
    }
}

/// Opcode `0x02`: Full Gate 5 `SyncPythLazerAndJito` supporting `EQ_OP_FUNDING_RATE_EMA = 5`
/// (`opt_funding_source` read-only `MarketState`, NO source slab lock!) and Isolated Micro-Slab
/// dt-scaled `±500 bps/s` mark clamp & hourly `min_depth_kusd` tracker (`#6B`, `#7`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn sync_pyth_lazer_and_jito_full(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    mut slab: Option<&mut OrderbookSlab>,
    lazer_ts_us: u64,
    price_a_micro: u64,
    conf_a_bps: u16,
    opt_feed_b: Option<(u64, u16)>,
    opt_event_prob: Option<(i128, bool)>,
    opt_funding_source: Option<&MarketState>,
    jito_rate_bps: u16,
    raw_book_depth_micro_usdc: u64,
) -> MeridianResult<()> {
    // 1. Reject $0 or stale prints (`Rule L6.1` — anti-Paradex $0 glitch);
    //    V6.2: Permissionless Funding Rate Swaps (`pyth_lazer_feed_id == 0`) derive mark purely from source perp.
    if (!market.is_funding_rate_ema_equation() && price_a_micro == 0) || conf_a_bps > 500 {
        return Err(MeridianError::OracleStaleOrInvalid);
    }
    if lazer_ts_us < market.last_lazer_ts_us {
        return Err(MeridianError::OracleStaleOrInvalid);
    }

    let now_ts_s = (lazer_ts_us / 1_000_000) as i64;
    let prev_lazer_ts_s = (market.last_lazer_ts_us / 1_000_000) as i64;
    if market.market_status == MARKET_STATUS_RESOLVED {
        maybe_update_jito_rate(global, jito_rate_bps);
        global.advance_last_oracle_sync_ts_s(now_ts_s);
        return Ok(());
    }

    // `[P1-2]` + `[G3-P0-5]`: Canonical single-print expiry freeze at exact `lazer_ts_us == expiry_ts_s * 1_000_000`
    // (`0` sub-second slack!). Eliminates Fréchet-Simplex split-printing across same-`(feed_id, expiry_ts_s)`
    // strikes (`T+1s` vs `T+250s`) while preserving the `> EXPIRY_OUTAGE_GRACE_SEC` live liveness fallback.
    let canonical_expiry_us = (market.expiry_ts_s.max(0) as u64).saturating_mul(1_000_000);
    let prev_exact_expiry =
        market.expiry_ts_s > 0 && market.last_lazer_ts_us == canonical_expiry_us;
    if market.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
        && market.expiry_ts_s > 0
        && (market.expiry_print_frozen() || prev_exact_expiry)
    {
        market.set_expiry_print_frozen(true);
        maybe_update_jito_rate(global, jito_rate_bps);
        global.advance_last_oracle_sync_ts_s(now_ts_s);
        return Ok(());
    }
    // Prevent grief-advancing `last_lazer_ts_us` past `canonical_expiry_us` before the canonical
    // `T * 1_000_000` print is frozen during the primary `[expiry, expiry + EXPIRY_OUTAGE_GRACE_SEC]` window!
    if market.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
        && market.expiry_ts_s > 0
        && lazer_ts_us > canonical_expiry_us
        && now_ts_s <= market.expiry_ts_s.saturating_add(EXPIRY_OUTAGE_GRACE_SEC)
    {
        return Err(MeridianError::OracleStaleOrInvalid);
    }
    let prev_d_eff_last_ts_s = market.d_eff_last_ts_s;
    let dt_s = (now_ts_s - prev_d_eff_last_ts_s).max(0);

    // 1b. Evaluate Composable Rational Market Equation if `eq_op != 0` (`Invention #5`, `#6B`)
    let is_eq = market.is_equation_market();
    let is_funding_eq = market.is_funding_rate_ema_equation();
    let is_micro = market.is_micro_slab();
    let is_micro_wind_down = market.is_micro_slab_wind_down();
    let eq_floor_micro = if is_eq {
        (market.tick_size_micro_usdc as u64).max(1)
    } else {
        1u64
    };
    let (new_price_micro_usdc, conf_bps, opt_eq_index_override_micro, prob_resolution_snap) =
        if !is_eq {
            (price_a_micro, conf_a_bps, None, false)
        } else {
            let eq_inputs = SyncEqInputs {
                price_a_micro,
                conf_a_bps,
                opt_feed_b,
                opt_event_prob,
                opt_funding_source,
                eq_floor_micro,
                is_micro,
            };
            sync_eval_equation_mark(
                market,
                &mut slab,
                &eq_inputs,
                now_ts_s,
                prev_lazer_ts_s,
                dt_s,
            )?
        };

    // 2. Single-Slot Twist-Guard Clamp (`|S_lazer - S_EMA| <= 25%` per slot) OR
    //    Micro-Slab dt-scaled `±500 bps/sec` mark clamp (`H-P1-1`, frozen in `WIND_DOWN`)!
    let is_exact_canonical_expiry = market.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
        && market.expiry_ts_s > 0
        && lazer_ts_us == canonical_expiry_us;
    let is_prob_w_eq = market.is_prob_weighted_equation();
    let prev_ema_micro = (market.ema_price_300s_q64.to_i128() >> 64).max(0) as u64;
    let prev_mark_micro = (market.mark_price_q64.to_i128() >> 64).max(1) as u64;
    let clamped_price_micro = if is_micro_wind_down {
        prev_mark_micro
    } else if is_funding_eq || (is_micro && is_prob_w_eq) {
        new_price_micro_usdc
    } else if is_micro && market.instrument_kind == INSTRUMENT_LINEAR_PERP {
        clamp_micro_step_500bps(
            new_price_micro_usdc,
            prev_mark_micro,
            now_ts_s,
            prev_lazer_ts_s,
            1,
        )
    } else if !is_exact_canonical_expiry && !prob_resolution_snap && prev_ema_micro > 0 && dt_s <= 2
    {
        clamp_single_slot_twist_25pct(new_price_micro_usdc, prev_ema_micro, eq_floor_micro)
    } else {
        new_price_micro_usdc
    };

    let price_q64 = (clamped_price_micro as i128) << 64;

    if !is_micro_wind_down {
        if let Some(idx_override_micro) = opt_eq_index_override_micro {
            market.index_price_q64 = AlignedI128::from_i128((idx_override_micro as i128) << 64);
        } else {
            market.index_price_q64 = AlignedI128::from_i128(price_q64);
        }
        if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
            market.mark_price_q64 = AlignedI128::from_i128(price_q64);
        }
    }

    // Update 300s EMA price (`#72` CRITICAL FIX #2: check `prev_ema_micro > 0`, never `prev_ema_q64 > 0`!)
    let w_new = dt_s.clamp(1, 300) as i128;
    let w_old = 300 - w_new;
    let prev_ema_q64 = market.ema_price_300s_q64.to_i128();
    let next_ema_q64 = if is_micro_wind_down {
        prev_ema_q64
    } else if prob_resolution_snap || prev_ema_micro == 0 {
        price_q64
    } else {
        let weighted_sum = prev_ema_q64
            .saturating_mul(w_old)
            .saturating_add(price_q64.saturating_mul(w_new));
        crate::mul_div_i128_trunc(weighted_sum, 1, 300)
    };
    market.ema_price_300s_q64 = AlignedI128::from_i128(next_ema_q64);
    market.oracle_conf_bps = conf_bps;
    market.last_lazer_ts_us = lazer_ts_us;
    if prob_resolution_snap
        || (market.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
            && market.expiry_ts_s > 0
            && lazer_ts_us == canonical_expiry_us)
    {
        market.set_expiry_print_frozen(true);
    }

    // 3. Update Global Risk Group spot price (strictly from unconditional non-equation non-micro LinearPerp feeds)
    //    + Rolling 5-Min Anomaly Cooldown (`Invention #4B`) + JitoSOL rate
    if market.instrument_kind == INSTRUMENT_LINEAR_PERP
        && !market.is_contingent_perp()
        && !is_eq
        && !is_micro
        && (market.risk_group_id as usize) < 3
    {
        if let Some(spot_slot) = global
            .group_spot_price_q64
            .get_mut(market.risk_group_id as usize)
        {
            *spot_slot = AlignedI128::from_i128(price_q64);
        }
        global.advance_last_oracle_sync_ts_s(now_ts_s);
        if market.risk_group_id == 0 {
            global.set_last_sol_sync_ts_s(now_ts_s);
        }
    } else {
        global.advance_last_oracle_sync_ts_s(now_ts_s);
    }
    if market.instrument_kind == INSTRUMENT_LINEAR_PERP && !market.is_contingent_perp() {
        let g = (market.risk_group_id as usize).min(2);
        let sigma_eff_bps = global.group_implied_vol_bps(g).max(10_000);
        let thr_vol = ((25u64 * (sigma_eff_bps as u64)) / 3_240).min(u16::MAX as u64) as u16;
        let base_radius = global.group_maint_radius_bps.get(g).copied().unwrap_or(500);
        let threshold_bps = base_radius.max(thr_vol).clamp(300, 1_500);
        market.observe_anomaly_price(
            now_ts_s,
            prev_lazer_ts_s,
            clamped_price_micro,
            prev_ema_micro,
            threshold_bps,
        );
    }
    maybe_update_jito_rate(global, jito_rate_bps);

    // Rotate rolling 300s VWAP & OI surge window (`[P1-06]`)
    maybe_roll_vwap_and_oi_window(market, now_ts_s);

    // Advance dynamic `pm-AMM` sqrt(T - t) reserve decay on Binary markets during oracle cranks,
    // recenter `OR-pm-AMM` score offset (`Invention #1`), AND extract endogenous implied vol `sigma_imp(t)`!
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && market.amm_l_eff_q64.to_i128() > 0
        && market.expiry_ts_s > 0
    {
        sync_binary_amm_and_iv(global, market, clamped_price_micro, now_ts_s, dt_s);
    }

    // 4. Update JELLY-Proof Asymmetric EMA Depth `D_eff(t)` (`Fast-Down / Slow-Up`, `[P0-07]` — including 0!)
    market.d_raw_last_micro_usdc = raw_book_depth_micro_usdc;
    market.d_eff_micro_usdc =
        update_asymmetric_ema_depth(market.d_eff_micro_usdc, raw_book_depth_micro_usdc, dt_s);
    // Gate 5 `#7` (`R5`): Track minimum observed `min(d_eff, raw_depth)` in $1k units since last checkpoint!
    if market.is_micro_slab_pre_grad() {
        if let Some(ref mut s) = slab {
            if now_ts_s.saturating_sub(prev_d_eff_last_ts_s) > 300 {
                s.header.set_micro_grad_min_depth_kusd(0);
            } else {
                let cur_k = (market.d_eff_micro_usdc.min(raw_book_depth_micro_usdc) / 1_000_000_000)
                    .min(u16::MAX as u64) as u16;
                let prev_k = s.header.micro_grad_min_depth_kusd();
                s.header.set_micro_grad_min_depth_kusd(prev_k.min(cur_k));
            }
        }
    }
    market.d_eff_last_ts_s = now_ts_s;

    // 5. Accrue continuous funding (`cum_funding_long_q64` / `cum_funding_short_q64` / `cum_tail_funding_q64`, `[P1-09]`)
    sync_accrue_funding(
        market,
        clamped_price_micro,
        prev_ema_q64,
        now_ts_s,
        is_funding_eq,
        is_micro_wind_down,
    );

    // 6. O(1) `0-CU` HumidiFi-style Oracle-Pegged anchor update (`Kill-Shot #3`) + O(1) Perp window re-centering
    if let Some(ref mut s) = slab {
        if market.instrument_kind == INSTRUMENT_LINEAR_PERP {
            let tick_sz = s
                .header
                .tick_size_micro_usdc
                .max(market.tick_size_micro_usdc)
                .max(1) as u64;
            let new_mark_global_tick = (clamped_price_micro / tick_sz).max(1) as i64;
            s.header.set_last_oracle_mark_tick(new_mark_global_tick);
            recenter_perp_slab_o1(s, new_mark_global_tick);
        } else {
            let mark_prob_bps =
                ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as i64;
            s.header.set_last_oracle_mark_tick(mark_prob_bps);
        }
    }

    Ok(())
}

#[inline(never)]
fn update_simplex_anchor_on_resolution(
    anchor: &mut MarketState,
    winner_vault_minted: u64,
    idx: u8,
    full_mask: u8,
    final_outcome_bps: u16,
) -> MeridianResult<Option<(u64, i64)>> {
    if (anchor.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) != 0 {
        return Err(MeridianError::MarketAlreadyResolved);
    }
    if final_outcome_bps == 10_000 {
        if (anchor.simplex_flags() & SIMPLEX_FLAG_WINNER_LOCKED) != 0 {
            return Err(MeridianError::MarketAlreadyResolved);
        }
        let q_net = anchor.simplex_net_complete_sets_lots();
        let next_v = (winner_vault_minted as i128) + (q_net as i128);
        if next_v < 0 || next_v > (u64::MAX as i128) {
            return Err(MeridianError::MathOverflow);
        }
        anchor.set_simplex_flags(anchor.simplex_flags() | SIMPLEX_FLAG_WINNER_LOCKED);
        anchor.set_simplex_winner_idx(idx);
        anchor.set_simplex_net_complete_sets_lots(0);
        Ok(Some((next_v as u64, q_net)))
    } else {
        let next_no_mask = anchor.simplex_resolved_no_mask() | (1u8 << idx);
        if (anchor.simplex_flags() & SIMPLEX_FLAG_WINNER_LOCKED) == 0 && next_no_mask == full_mask {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        anchor.set_simplex_resolved_no_mask(next_no_mask);
        Ok(None)
    }
}

/// Enforce the `Simplex-pm-AMM` resolution anchor invariant (`Invention #2`, `#74` §1.2 + `#81`):
/// - Rejects `5_000 bps` (`50/50 VOID`) on Simplex legs.
/// - On `YES (10_000 bps)`: locks winner on Anchor (`SIMPLEX_FLAG_WINNER_LOCKED`, prevents double-YES)
///   and atomically migrates `Q_net` (`anchor._reserved[40] -> 0`, `winner.vault_minted_pairs_lots += Q_net`).
/// - On `NO (0 bps)`: marks `resolved_no_mask |= 1 << idx` and rejects all-$N$ `NO` when no winner locked.
#[inline(never)]
pub fn apply_simplex_resolution_anchor_hook(
    market: &mut MarketState,
    opt_anchor: Option<&mut MarketState>,
    final_outcome_bps: u16,
) -> MeridianResult<()> {
    let gid = market.simplex_group_id();
    if gid == 0 {
        return Ok(());
    }
    if final_outcome_bps != 0 && final_outcome_bps != 10_000 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let n_out = market.simplex_n_outcomes();
    let idx = market.simplex_outcome_idx();
    if !(2..=8).contains(&n_out) || idx >= n_out {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let full_mask = ((1u16 << n_out) - 1) as u8;
    let winner_vault = market.vault_minted_pairs_lots;

    let res = if idx == 0 {
        update_simplex_anchor_on_resolution(market, winner_vault, 0, full_mask, final_outcome_bps)?
    } else {
        let Some(anchor) = opt_anchor else {
            return Err(MeridianError::MissingMarketState);
        };
        if anchor.market_id != market.simplex_anchor_market_id()
            || anchor.simplex_group_id() != gid
            || anchor.simplex_n_outcomes() != n_out
            || anchor.simplex_outcome_idx() != 0
        {
            return Err(MeridianError::UnauthorizedCaller);
        }
        update_simplex_anchor_on_resolution(
            anchor,
            winner_vault,
            idx,
            full_mask,
            final_outcome_bps,
        )?
    };
    if let Some((next_v, q_net)) = res {
        market.vault_minted_pairs_lots = next_v;
        market.open_interest_lots =
            ((market.open_interest_lots as i128) + (q_net as i128)).max(0) as u64;
    }
    Ok(())
}

/// Opcode `0x03`: `SettleParametricMarket` — Autonomous `<100ms` post-expiry settlement for
/// quantitative markets (`"Will SOL close >= $K at timestamp T?"`) with frozen expiry-window print,
/// historical `[expiry, expiry + 300]` print acceptance, and zero-brick liveness fallback (`[P1-2]`, `[P0-3]`).
pub fn settle_parametric_market(market: &mut MarketState, now_ts_s: i64) -> MeridianResult<u16> {
    settle_parametric_market_with_anchor(market, None, now_ts_s)
}

/// Opcode `0x03` with optional Simplex Anchor market (`Invention #2` + V6.2 `COMPARE_IN_RANGE`/`COMPARE_STRICTLY_LESS`
/// & atomic canonical `S*` reuse in `anchor._reserved[34]` per `#219 P1-C`).
pub fn settle_parametric_market_with_anchor(
    market: &mut MarketState,
    mut opt_anchor: Option<&mut MarketState>,
    now_ts_s: i64,
) -> MeridianResult<u16> {
    if market.resolution_kind != RESOLUTION_PARAMETRIC_PYTH {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if market.market_status == MARKET_STATUS_RESOLVED {
        return Err(MeridianError::MarketAlreadyResolved);
    }
    if now_ts_s < market.expiry_ts_s {
        return Err(MeridianError::MarketNotResolved);
    }

    // `[P1-C #219]`: On Simplex Pyth clusters, check whether a sibling leg already locked
    // canonical expiry spot `S*` in `anchor._reserved[34]`. If locked, reuse `S*` directly
    // WITHOUT requiring a live/fresh Pyth print on this leg (eliminates mid-settlement print skew & outage bricking!).
    let is_simplex = market.is_simplex_market();
    let locked_simplex_spot_micro: u64 = if is_simplex {
        if market.simplex_outcome_idx() == 0 {
            if (market.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) != 0 {
                return Err(MeridianError::MarketAlreadyResolved);
            }
            market.simplex_settled_spot_micro()
        } else {
            let Some(anchor) = opt_anchor.as_deref() else {
                return Err(MeridianError::MissingMarketState);
            };
            if anchor.market_id != market.simplex_anchor_market_id()
                || anchor.simplex_group_id() != market.simplex_group_id()
                || anchor.simplex_n_outcomes() != market.simplex_n_outcomes()
                || anchor.simplex_outcome_idx() != 0
            {
                return Err(MeridianError::UnauthorizedCaller);
            }
            if (anchor.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) != 0 {
                return Err(MeridianError::MarketAlreadyResolved);
            }
            anchor.simplex_settled_spot_micro()
        }
    } else {
        0
    };

    let spot_q64 = if locked_simplex_spot_micro > 0 {
        let s_q64 = (locked_simplex_spot_micro as i128) << 64;
        market.index_price_q64 = AlignedI128::from_i128(s_q64);
        market.set_expiry_print_frozen(true);
        s_q64
    } else {
        if market.oracle_conf_bps > 500 || market.index_price_q64.to_i128() <= 0 {
            return Err(MeridianError::OracleStaleOrInvalid);
        }

        let last_oracle_ts_s = (market.last_lazer_ts_us / 1_000_000) as i64;
        let canonical_expiry_us = (market.expiry_ts_s.max(0) as u64).saturating_mul(1_000_000);
        let exact_expiry_print =
            market.expiry_ts_s > 0 && market.last_lazer_ts_us == canonical_expiry_us;
        if market.expiry_print_frozen() || exact_expiry_print {
            market.set_expiry_print_frozen(true);
        } else if now_ts_s > market.expiry_ts_s.saturating_add(EXPIRY_OUTAGE_GRACE_SEC) {
            if last_oracle_ts_s < market.expiry_ts_s
                || (now_ts_s - last_oracle_ts_s).abs() > EXPIRY_PRINT_FREEZE_WINDOW_SEC
            {
                return Err(MeridianError::OracleStaleOrInvalid);
            }
        } else {
            return Err(MeridianError::OracleStaleOrInvalid);
        }
        let s_q64 = market.index_price_q64.to_i128();
        if is_simplex {
            let s_micro = (s_q64 >> 64).max(1) as u64;
            if market.simplex_outcome_idx() == 0 {
                market.set_simplex_settled_spot_micro(s_micro);
            } else if let Some(anchor) = opt_anchor.as_deref_mut() {
                anchor.set_simplex_settled_spot_micro(s_micro);
            }
        }
        s_q64
    };

    let strike_q64 = market.parametric_strike_q64.to_i128();
    let is_yes = match market.comparison_op {
        COMPARE_GREATER_OR_EQUAL => spot_q64 >= strike_q64,
        COMPARE_LESS_OR_EQUAL => spot_q64 <= strike_q64,
        COMPARE_IN_RANGE => {
            let k_hi = market.upper_strike_micro_usdc();
            if k_hi == 0 {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let upper_q64 = (k_hi as i128) << 64;
            spot_q64 >= strike_q64 && spot_q64 < upper_q64
        }
        COMPARE_STRICTLY_LESS => spot_q64 < strike_q64,
        _ => return Err(MeridianError::InvalidLeverageParameters),
    };
    let outcome_bps: u16 = if is_yes { 10_000 } else { 0 };

    if market.amm_l_eff_q64.to_i128() > 0 && market.expiry_ts_s > 0 {
        sync_market_amm_decay(market, now_ts_s.min(market.expiry_ts_s));
    }

    apply_simplex_resolution_anchor_hook(market, opt_anchor, outcome_bps)?;

    market.proposed_outcome_bps = outcome_bps;
    market.resolved_outcome_bps = outcome_bps;
    market.mark_price_q64 = AlignedI128::from_i128(bps_to_q64(outcome_bps));
    market.dcr_state = DCR_STATE_FINALIZED;
    market.market_status = MARKET_STATUS_RESOLVED;
    Ok(outcome_bps)
}

#[inline(never)]
fn clamp_micro_step_500bps(
    raw_micro: u64,
    prev_micro: u64,
    now_ts_s: i64,
    prev_lazer_ts_s: i64,
    floor_micro: u64,
) -> u64 {
    if prev_micro == 0 {
        return raw_micro;
    }
    let dt_mark = now_ts_s.saturating_sub(prev_lazer_ts_s).max(0) as u64;
    if dt_mark == 0 {
        return prev_micro;
    }
    let max_step_bps =
        (MICRO_MAX_MARK_STEP_BPS_PER_SEC.saturating_mul(dt_mark)).min(10_000) as u128;
    let floor_u128 = floor_micro as u128;
    let lo = crate::mul_div_u128_floor(
        prev_micro as u128,
        10_000u128.saturating_sub(max_step_bps),
        10_000,
    )
    .max(floor_u128) as u64;
    let hi = crate::mul_div_u128_floor(
        prev_micro as u128,
        10_000u128.saturating_add(max_step_bps),
        10_000,
    )
    .max(floor_u128) as u64;
    raw_micro.clamp(lo, hi)
}

// ============================================================================
// `0xFFFF` ED25519 SYSVAR INTROSPECTION & 4-TIER DCR ENGINE (`0x21`, `0x22`, `0x23`)
// ============================================================================

/// Zero-allocation parser for `Sysvar1nstructions1111111111111111111111111` raw account data
/// (`03-svm-kernel-spec.md` Section 3.2).
#[inline(never)]
pub fn extract_ed25519_ix_data(sysvar_ix_data: &[u8], target_ix_idx: u16) -> MeridianResult<&[u8]> {
    if sysvar_ix_data.len() < 4 {
        return Err(MeridianError::InvalidEd25519Attestation);
    }
    let num_ixs = u16::from_le_bytes([sysvar_ix_data[0], sysvar_ix_data[1]]);
    if target_ix_idx >= num_ixs {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    let table_pos = 2 + (target_ix_idx as usize) * 2;
    if table_pos + 2 > sysvar_ix_data.len() {
        return Err(MeridianError::InvalidEd25519Attestation);
    }
    let ix_start =
        u16::from_le_bytes([sysvar_ix_data[table_pos], sysvar_ix_data[table_pos + 1]]) as usize;
    if ix_start + 2 > sysvar_ix_data.len() {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    let num_accts =
        u16::from_le_bytes([sysvar_ix_data[ix_start], sysvar_ix_data[ix_start + 1]]) as usize;
    let prog_id_pos = ix_start + 2 + num_accts * 33;
    if prog_id_pos + 34 > sysvar_ix_data.len() {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    if sysvar_ix_data[prog_id_pos..prog_id_pos + 32] != ED25519_PROGRAM_ID {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    let data_len_pos = prog_id_pos + 32;
    let data_len = u16::from_le_bytes([
        sysvar_ix_data[data_len_pos],
        sysvar_ix_data[data_len_pos + 1],
    ]) as usize;
    let data_start = data_len_pos + 2;
    if data_start + data_len > sysvar_ix_data.len() {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    Ok(&sysvar_ix_data[data_start..data_start + data_len])
}

/// Verify entry `sig_idx` inside an `Ed25519SigVerify` instruction payload, enforcing `0xFFFF`
/// self-contained instruction indices on all 3 offset fields (`signature`, `public_key`, `message`).
#[inline(never)]
pub fn verify_ed25519_entry(
    ed25519_ix_data: &[u8],
    sig_idx: u8,
) -> MeridianResult<(&[u8; 32], &[u8])> {
    if ed25519_ix_data.len() < 2 {
        return Err(MeridianError::InvalidEd25519Attestation);
    }
    let num_sigs = ed25519_ix_data[0];
    if sig_idx >= num_sigs {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    let header_pos = 2 + (sig_idx as usize) * 14;
    if header_pos + 14 > ed25519_ix_data.len() {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    let h = &ed25519_ix_data[header_pos..header_pos + 14];
    let sig_offset = u16::from_le_bytes([h[0], h[1]]) as usize;
    let sig_ix_idx = u16::from_le_bytes([h[2], h[3]]);
    let pk_offset = u16::from_le_bytes([h[4], h[5]]) as usize;
    let pk_ix_idx = u16::from_le_bytes([h[6], h[7]]);
    let msg_offset = u16::from_le_bytes([h[8], h[9]]) as usize;
    let msg_size = u16::from_le_bytes([h[10], h[11]]) as usize;
    let msg_ix_idx = u16::from_le_bytes([h[12], h[13]]);

    // Anti-Malleability Proof: All 3 indices MUST equal 0xFFFF
    if sig_ix_idx != SELF_INSTRUCTION_INDEX
        || pk_ix_idx != SELF_INSTRUCTION_INDEX
        || msg_ix_idx != SELF_INSTRUCTION_INDEX
    {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    if sig_offset + 64 > ed25519_ix_data.len()
        || pk_offset + 32 > ed25519_ix_data.len()
        || msg_offset + msg_size > ed25519_ix_data.len()
    {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    let pubkey: &[u8; 32] = ed25519_ix_data[pk_offset..pk_offset + 32]
        .try_into()
        .map_err(|_| MeridianError::InvalidEd25519Attestation)?;
    let message = &ed25519_ix_data[msg_offset..msg_offset + msg_size];

    Ok((pubkey, message))
}

/// Verify a 3-of-5 (or `tee_quorum_threshold`-of-5) TEE Enclave attestation inside an
/// `Ed25519SigVerify` instruction payload, returning `(signer_bitmask, parsed_msg)`.
#[inline(never)]
pub fn verify_tee_quorum_ed25519(
    global: &GlobalConfig,
    market: &MarketState,
    expected_market_pubkey: &[u8; 32],
    ed25519_ix_data: &[u8],
) -> MeridianResult<(u8, DcrAttestationMessage)> {
    if ed25519_ix_data.len() < 2 {
        return Err(MeridianError::InvalidEd25519Attestation);
    }
    let num_sigs = ed25519_ix_data[0];
    let min_quorum = global.tee_quorum_threshold.max(3) as u32;
    if (num_sigs as u32) < min_quorum {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    let mut signer_mask: u8 = 0;
    let mut canonical_msg: Option<DcrAttestationMessage> = None;

    for s_idx in 0..num_sigs {
        let Ok((pk, msg_bytes)) = verify_ed25519_entry(ed25519_ix_data, s_idx) else {
            continue;
        };
        let Ok(parsed) = DcrAttestationMessage::decode(msg_bytes) else {
            continue;
        };
        if &parsed.market_pubkey != expected_market_pubkey
            || parsed.resolution_spec_hash != market.resolution_spec_hash
        {
            continue;
        }
        // Check if `pk` is one of the 5 authorized TEE Enclave signers in `GlobalConfig`
        for (enclave_i, auth_pk) in global.tee_enclave_signers.iter().enumerate() {
            if pk == auth_pk {
                if let Some(ref first) = canonical_msg {
                    if first.outcome_bps != parsed.outcome_bps
                        || first.evidence_hash != parsed.evidence_hash
                    {
                        return Err(MeridianError::InvalidEd25519Attestation);
                    }
                } else {
                    canonical_msg = Some(parsed);
                }
                signer_mask |= 1u8 << enclave_i;
                break;
            }
        }
    }

    if signer_mask.count_ones() < min_quorum {
        return Err(MeridianError::InvalidEd25519Attestation);
    }
    Ok((
        signer_mask,
        canonical_msg.ok_or(MeridianError::InvalidEd25519Attestation)?,
    ))
}

/// Two-Factor Pre-Resolution Anomaly Predicate (`Theorem 3.1`, `03-svm-kernel-spec.md` Section 3.3).
pub fn should_trigger_dcr_circuit_breaker(
    proposed_outcome_bps: u16,
    vwap_300s_bps: u32,
    current_oi_lots: u64,
    window_start_oi_lots: u64,
    tee_quorum_count: u32,
) -> bool {
    let prop = proposed_outcome_bps as i64;
    let vwap = vwap_300s_bps as i64;
    let delta_p_div = (prop - vwap).unsigned_abs();

    let oi_surge_lots = current_oi_lots.saturating_sub(window_start_oi_lots);
    let base_oi = core::cmp::max(window_start_oi_lots, 1_000);

    // Condition A: >6500 bps divergence AND >25% OI spike in final 300s
    let cond_a =
        delta_p_div > 6_500 && (oi_surge_lots as u128 * 10_000) > (base_oi as u128 * 2_500);

    // Condition B: >7500 bps divergence without unanimous 5-of-5 TEE agreement
    let cond_b = delta_p_div > 7_500 && tee_quorum_count < 5;

    cond_a || cond_b
}

/// Compute required Proposer USDC bond (`max($5,000, 1% of Market Open Interest)`).
pub const fn required_proposer_bond_micro_usdc(open_interest_lots: u64) -> u64 {
    let one_pct_oi_micro = open_interest_lots.saturating_mul(10_000); // 1% of ($1.00 * lots) = 10,000 micro-USDC/lot
    if one_pct_oi_micro > MIN_PROPOSER_BOND_MICRO_USDC {
        one_pct_oi_micro
    } else {
        MIN_PROPOSER_BOND_MICRO_USDC
    }
}

/// V6.2: Proposer bond floor for a market (`max($500, 1% OI)` on permissionless Community DCR,
/// `max($5,000, 1% OI)` on Core DCR).
pub const fn required_proposer_bond_for_market(market: &MarketState) -> u64 {
    let one_pct_oi_micro = market.open_interest_lots.saturating_mul(10_000);
    let floor = if market.is_micro_slab() {
        MICRO_DCR_MIN_PROPOSER_BOND_MICRO_USDC
    } else {
        MIN_PROPOSER_BOND_MICRO_USDC
    };
    if one_pct_oi_micro > floor {
        one_pct_oi_micro
    } else {
        floor
    }
}

#[inline(never)]
fn debit_and_verify_dcr_margin_bond(
    opt_global: Option<&GlobalConfig>,
    market: &MarketState,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    now_ts_s: i64,
    bond_micro: u64,
) -> MeridianResult<()> {
    let pre_debt_cents = margin.realized_borrowed_usdc_cents();
    let bond_i64 = i64::try_from(bond_micro).map_err(|_| MeridianError::MathOverflow)?;
    if margin.usdc_balance_micro < bond_i64 {
        return Err(MeridianError::InsufficientBond);
    }
    margin.usdc_balance_micro -= bond_i64;
    // `[RT-P0-1 / RT-P0-9]`: Community DCR (`is_micro_slab`) bonds are strictly cash-only USDC!
    if market.is_micro_slab() {
        let next_eff = margin.effective_usdc_for_spot_backing(margin.usdc_balance_micro);
        if margin.usdc_balance_micro < 0
            || next_eff < 0
            || margin.realized_borrowed_usdc_cents() > pre_debt_cents
        {
            margin.usdc_balance_micro += bond_i64;
            return Err(MeridianError::InsufficientBond);
        }
    }

    margin.sync_active_masks();
    let Some(global) = opt_global else {
        margin.usdc_balance_micro += bond_i64;
        return Err(MeridianError::MissingMarketState);
    };
    let mut m_slice: [&MarketState; 17] = [market; 17];
    let mut m_len = 1usize;
    for em in extra_markets.iter().take(16) {
        m_slice[m_len] = *em;
        m_len += 1;
    }
    if let Err(e) = verify_complete_active_markets_with_anomaly(margin, &m_slice[..m_len], true) {
        margin.usdc_balance_micro += bond_i64;
        return Err(e);
    }
    let next_eff_usdc = margin.effective_usdc_for_spot_backing(margin.usdc_balance_micro);
    let spot_unbacked = next_eff_usdc < 0
        && crate::hybrid_router::conservative_net_spot_collateral_micro(
            global,
            next_eff_usdc,
            margin.sol_lamports,
            margin.jitosol_lamports,
            false,
        ) < 0;
    let (h_init, eq_init, _, _) = evaluate_margin_account_span_health_with_markets(
        global,
        margin,
        &m_slice[..m_len],
        now_ts_s,
        false,
    );
    if h_init < 10_000 || eq_init < 0 || spot_unbacked {
        margin.usdc_balance_micro += bond_i64;
        return Err(MeridianError::InsufficientMargin);
    }
    let post_debt_cents = margin.realized_borrowed_usdc_cents();
    if let Err(e) = global.check_borrow_cap_delta(pre_debt_cents, post_debt_cents) {
        margin.usdc_balance_micro += bond_i64;
        return Err(e);
    }
    Ok(())
}

/// Opcode `0x21`: `SubmitDcrFastTrack` — Verifies 3-of-5 TEE Enclave attestation over the
/// 122-byte `DcrAttestationMessage`, locks $B_{\text{proposer}} \ge \max(\$5\text{k}, 1\%\text{ OI})$
/// in USDC, and transitions to either `DCR_STATE_FAST_TRACK_PENDING` (15-min window) or
/// `DCR_STATE_CIRCUIT_BREAKER_FROZEN` if the anomaly detector triggers.
#[allow(clippy::too_many_arguments)]
pub fn submit_dcr_fast_track(
    global: &GlobalConfig,
    market: &mut MarketState,
    proposer_margin: &mut MarginAccount,
    proposer_pubkey: [u8; 32],
    expected_market_pubkey: &[u8; 32],
    ed25519_ix_data: &[u8],
    now_ts_s: i64,
    args: &DcrProposeArgs,
) -> MeridianResult<u8> {
    submit_dcr_fast_track_with_markets(
        global,
        market,
        proposer_margin,
        proposer_pubkey,
        expected_market_pubkey,
        ed25519_ix_data,
        &[],
        now_ts_s,
        args,
    )
}

/// Opcode `0x21` with optional trailing `MarketState` accounts (`[P0-3, P0-4]`).
#[allow(clippy::too_many_arguments)]
pub fn submit_dcr_fast_track_with_markets(
    global: &GlobalConfig,
    market: &mut MarketState,
    proposer_margin: &mut MarginAccount,
    proposer_pubkey: [u8; 32],
    expected_market_pubkey: &[u8; 32],
    ed25519_ix_data: &[u8],
    extra_markets: &[&MarketState],
    now_ts_s: i64,
    args: &DcrProposeArgs,
) -> MeridianResult<u8> {
    if market.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if market.dcr_state != DCR_STATE_UNRESOLVED {
        return Err(MeridianError::MarketAlreadyResolved);
    }

    if args.outcome_bps != 0 && args.outcome_bps != 5_000 && args.outcome_bps != 10_000 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    // Ban `50/50 VOID` (`5_000 bps`) on Simplex markets (`Invention #2`, `[P1-SIM-4]`)
    if market.simplex_group_id() != 0 {
        if args.outcome_bps == 5_000 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        if (market.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) != 0 {
            return Err(MeridianError::MarketAlreadyResolved);
        }
        if market.simplex_outcome_idx() > 0 {
            let anchor_id = market.simplex_anchor_market_id();
            if extra_markets.iter().any(|em| {
                em.market_id == anchor_id && (em.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) != 0
            }) {
                return Err(MeridianError::MarketAlreadyResolved);
            }
        }
    }

    let (signer_mask, attested_msg) =
        verify_tee_quorum_ed25519(global, market, expected_market_pubkey, ed25519_ix_data)?;

    if attested_msg.outcome_bps != args.outcome_bps
        || attested_msg.evidence_hash != args.evidence_hash
    {
        return Err(MeridianError::InvalidEd25519Attestation);
    }

    if proposer_margin.owner != [0u8; 32] && proposer_margin.owner != proposer_pubkey {
        return Err(MeridianError::UnauthorizedCaller);
    }
    proposer_margin.owner = proposer_pubkey;

    let req_bond_micro = required_proposer_bond_for_market(market);
    debit_and_verify_dcr_margin_bond(
        Some(global),
        market,
        proposer_margin,
        extra_markets,
        now_ts_s,
        req_bond_micro,
    )?;

    market.dcr_proposer = proposer_pubkey;
    market.dcr_evidence_hash = args.evidence_hash;
    market.proposer_bond_micro_usdc = req_bond_micro;
    market.proposed_outcome_bps = args.outcome_bps;
    market.tee_attestation_mask = signer_mask;
    market.bond_in_margin = BOND_CUSTODY_MARGIN;
    market.fast_track_unlock_ts_s = now_ts_s.saturating_add(DCR_FAST_TRACK_WINDOW_SEC);

    if should_trigger_dcr_circuit_breaker(
        args.outcome_bps,
        market.vwap_price_300s_bps,
        market.open_interest_lots,
        market.oi_window_start_lots,
        signer_mask.count_ones(),
    ) {
        market.dcr_state = DCR_STATE_CIRCUIT_BREAKER_FROZEN;
        market.market_status = MARKET_STATUS_FROZEN_DISPUTE;
    } else {
        market.dcr_state = DCR_STATE_FAST_TRACK_PENDING;
    }

    Ok(market.dcr_state)
}

/// Opcode `0x22`: `ChallengeDcrProposal` — Locks $B_{\text{challenger}} = 2 \times B_{\text{proposer}}$
/// in hard USDC during the 900-second Fast-Track window and freezes the market in `CircuitBreakerFrozen`.
pub fn challenge_dcr_proposal(
    market: &mut MarketState,
    challenger_margin: &mut MarginAccount,
    challenger_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &DcrChallengeArgs,
) -> MeridianResult<u64> {
    challenge_dcr_proposal_with_markets(
        None,
        market,
        challenger_margin,
        challenger_pubkey,
        &[],
        now_ts_s,
        args,
    )
}

/// Opcode `0x22` with optional `GlobalConfig` and trailing `MarketState` accounts (`[P0-3, P0-4]`).
pub fn challenge_dcr_proposal_with_markets(
    opt_global: Option<&GlobalConfig>,
    market: &mut MarketState,
    challenger_margin: &mut MarginAccount,
    challenger_pubkey: [u8; 32],
    extra_markets: &[&MarketState],
    now_ts_s: i64,
    args: &DcrChallengeArgs,
) -> MeridianResult<u64> {
    if market.dcr_state != DCR_STATE_FAST_TRACK_PENDING {
        return Err(MeridianError::MarketNotActive);
    }
    if market.bond_in_margin != BOND_CUSTODY_MARGIN {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if now_ts_s >= market.fast_track_unlock_ts_s {
        return Err(MeridianError::FastTrackNotUnlocked);
    }
    if args.counter_outcome_bps == market.proposed_outcome_bps
        || (args.counter_outcome_bps != 0
            && args.counter_outcome_bps != 5_000
            && args.counter_outcome_bps != 10_000)
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    // Ban `50/50 VOID` (`5_000 bps`) on Simplex markets (`Invention #2`, `[P1-SIM-4]`)
    if market.simplex_group_id() != 0 && args.counter_outcome_bps == 5_000 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if challenger_margin.owner != [0u8; 32] && challenger_margin.owner != challenger_pubkey {
        return Err(MeridianError::UnauthorizedCaller);
    }
    challenger_margin.owner = challenger_pubkey;

    let counter_bond_micro = market
        .proposer_bond_micro_usdc
        .checked_mul(2)
        .ok_or(MeridianError::MathOverflow)?;
    debit_and_verify_dcr_margin_bond(
        opt_global,
        market,
        challenger_margin,
        extra_markets,
        now_ts_s,
        counter_bond_micro,
    )?;

    market.dcr_challenger = challenger_pubkey;
    market.challenger_bond_micro_usdc = counter_bond_micro;
    market.challenger_outcome_bps = args.counter_outcome_bps;
    market.dcr_state = DCR_STATE_CIRCUIT_BREAKER_FROZEN;
    market.market_status = MARKET_STATUS_FROZEN_DISPUTE;
    Ok(counter_bond_micro)
}

/// Opcode `0x23`: `FinalizeDcrResolution` — Finalizes either:
/// - `mode == 0`: Uncontested Fast-Track after `now_ts_s >= fast_track_unlock_ts_s` (verifying
///   `winner_margin.owner == market.dcr_proposer` and returning 100% of `proposer_bond_micro_usdc`), OR
/// - `mode == 1 / 2`: Council adjudication of `CircuitBreakerFrozen`, verifying canonical winner
///   identity (`dcr_proposer` vs `dcr_challenger`, `[P0-09]`) and supporting `50/50` Void counter-outcomes.
pub fn finalize_dcr_resolution(
    market: &mut MarketState,
    winner_margin: &mut MarginAccount,
    now_ts_s: i64,
    args: &FinalizeDcrArgs,
) -> MeridianResult<(u16, u64)> {
    finalize_dcr_resolution_with_anchor(market, None, winner_margin, now_ts_s, args)
}

/// Opcode `0x23` with optional Simplex Anchor market (`Invention #2`).
pub fn finalize_dcr_resolution_with_anchor(
    market: &mut MarketState,
    opt_anchor: Option<&mut MarketState>,
    winner_margin: &mut MarginAccount,
    now_ts_s: i64,
    args: &FinalizeDcrArgs,
) -> MeridianResult<(u16, u64)> {
    finalize_dcr_resolution_with_anchor_and_slab(
        market,
        opt_anchor,
        None,
        winner_margin,
        now_ts_s,
        args,
    )
}

/// Opcode `0x23` with optional Simplex Anchor market AND optional `OrderbookSlab` (`V6.2`):
/// when Council adjudicates a disputed Community DCR (`market.is_micro_slab()`) to `5_000 bps`
/// (ambiguous / griefing spec), requires `opt_slab` and slashes 100% of `slab[6]` creator bond
/// into `market.protocol_fee_micro_usdc` (`MICRO_FLAG_BOND_SLASHED`).
pub fn finalize_dcr_resolution_with_anchor_and_slab(
    market: &mut MarketState,
    opt_anchor: Option<&mut MarketState>,
    opt_slab: Option<&mut OrderbookSlab>,
    winner_margin: &mut MarginAccount,
    now_ts_s: i64,
    args: &FinalizeDcrArgs,
) -> MeridianResult<(u16, u64)> {
    finalize_dcr_resolution_with_anchor_and_header(
        market,
        opt_anchor,
        opt_slab.map(|s| &mut s.header),
        winner_margin,
        now_ts_s,
        args,
    )
}

/// Opcode `0x23` core implementation operating on `&mut SlabHeader` so BOTH legacy
/// `OrderbookSlab` (`131,072 B`) and standalone 1-tx `CompactBinarySlab` (`9,264 B`) DCR markets
/// finalize and enforce creator-bond slashing cleanly!
#[inline(never)]
pub fn finalize_dcr_resolution_with_anchor_and_header(
    market: &mut MarketState,
    opt_anchor: Option<&mut MarketState>,
    opt_slab_header: Option<&mut crate::state::SlabHeader>,
    winner_margin: &mut MarginAccount,
    now_ts_s: i64,
    args: &FinalizeDcrArgs,
) -> MeridianResult<(u16, u64)> {
    if market.dcr_state == DCR_STATE_FINALIZED {
        return Err(MeridianError::MarketAlreadyResolved);
    }
    if market.bond_in_margin != BOND_CUSTODY_MARGIN {
        return Err(MeridianError::UnauthorizedCaller);
    }

    if market.dcr_state == DCR_STATE_FAST_TRACK_PENDING {
        if now_ts_s < market.fast_track_unlock_ts_s {
            return Err(MeridianError::FastTrackNotUnlocked);
        }
        if winner_margin.owner != market.dcr_proposer {
            return Err(MeridianError::UnauthorizedCaller);
        }
        let final_bps = market.proposed_outcome_bps;
        if market.simplex_group_id() != 0 && final_bps == 5_000 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        let bond = market.proposer_bond_micro_usdc;
        let bond_i64 = i64::try_from(bond).map_err(|_| MeridianError::MathOverflow)?;
        let next_winner_usdc = winner_margin
            .usdc_balance_micro
            .checked_add(bond_i64)
            .ok_or(MeridianError::MathOverflow)?;
        if market.amm_l_eff_q64.to_i128() > 0 && market.expiry_ts_s > 0 {
            sync_market_amm_decay(market, now_ts_s.min(market.expiry_ts_s));
        }
        apply_simplex_resolution_anchor_hook(market, opt_anchor, final_bps)?;
        market.proposer_bond_micro_usdc = 0;
        market.bond_in_margin = BOND_CUSTODY_NONE;
        winner_margin.usdc_balance_micro = next_winner_usdc;

        market.resolved_outcome_bps = final_bps;
        market.mark_price_q64 = AlignedI128::from_i128(bps_to_q64(final_bps));
        market.dcr_state = DCR_STATE_FINALIZED;
        market.market_status = MARKET_STATUS_RESOLVED;
        return Ok((market.resolved_outcome_bps, 0));
    }

    if market.dcr_state == DCR_STATE_CIRCUIT_BREAKER_FROZEN {
        // Mode 1: Proposer upheld (`slashed = challenger_bond_micro_usdc`)
        // Mode 2: Challenger upheld (`slashed = proposer_bond_micro_usdc`)
        let proposer_won = args.mode <= 1;
        let has_challenger = market.dcr_challenger != [0u8; 32];
        if proposer_won {
            if winner_margin.owner != market.dcr_proposer {
                return Err(MeridianError::UnauthorizedCaller);
            }
        } else if has_challenger && winner_margin.owner != market.dcr_challenger {
            return Err(MeridianError::UnauthorizedCaller);
        }

        let prop_bond = market.proposer_bond_micro_usdc;
        let chal_bond = market.challenger_bond_micro_usdc;
        let (own_bond_returned, slashed_bond, final_outcome_bps) = if proposer_won {
            (prop_bond, chal_bond, market.proposed_outcome_bps)
        } else {
            let counter_bps = if has_challenger {
                market.challenger_outcome_bps
            } else if market.proposed_outcome_bps == 10_000 {
                0
            } else {
                10_000
            };
            (chal_bond, prop_bond, counter_bps)
        };
        if market.simplex_group_id() != 0 && final_outcome_bps == 5_000 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        // V6.2 Community DCR anti-griefing: Council `5_000 bps` (50/50 VOID) ruling on a disputed
        // permissionless DCR market slashes 100% of the creator bond (`slab[6]`) into protocol fees!
        let slash_creator_hdr = if market.is_micro_slab() && final_outcome_bps == 5_000 {
            let Some(hdr) = opt_slab_header else {
                return Err(MeridianError::InvalidDiscriminator);
            };
            if hdr.market_id != market.market_id {
                return Err(MeridianError::InvalidDiscriminator);
            }
            Some(hdr)
        } else {
            None
        };

        if market.amm_l_eff_q64.to_i128() > 0 && market.expiry_ts_s > 0 {
            let sync_ts = now_ts_s.min(market.expiry_ts_s);
            sync_market_amm_decay(market, sync_ts);
            let frozen_tau = (market.expiry_ts_s - market.amm_last_decay_ts_s).max(60) as u64;
            market.set_amm_epoch_anchor(
                market.amm_yes_reserve_q64.to_i128(),
                market.amm_no_reserve_q64.to_i128(),
                market.amm_l_eff_q64.to_i128(),
                frozen_tau,
                market.amm_bled_usdc_micro,
                market.amm_bled_yes_lots,
                market.amm_bled_no_lots,
            );
        }

        apply_simplex_resolution_anchor_hook(market, opt_anchor, final_outcome_bps)?;

        market.proposer_bond_micro_usdc = 0;
        market.challenger_bond_micro_usdc = 0;
        market.bond_in_margin = BOND_CUSTODY_NONE;

        // 50% of slashed bond to winner (or Insurance/Protocol when auto-frozen with `dcr_challenger == [0; 32]`),
        // 30% to Insurance / Protocol Fee, 20% to pm-AMM LPs (`[P1-3]`).
        let winner_reward = slashed_bond / 2;
        let insurance_cut = (slashed_bond * 30) / 100;
        let lp_rebate = slashed_bond - winner_reward - insurance_cut;

        if proposer_won || has_challenger {
            let payout_u64 = own_bond_returned
                .checked_add(winner_reward)
                .ok_or(MeridianError::MathOverflow)?;
            let payout_i64 = i64::try_from(payout_u64).map_err(|_| MeridianError::MathOverflow)?;
            winner_margin.usdc_balance_micro = winner_margin
                .usdc_balance_micro
                .checked_add(payout_i64)
                .ok_or(MeridianError::MathOverflow)?;
            market.add_protocol_fee_micro_usdc(insurance_cut);
        } else {
            // Auto-freeze Council rejection (`dcr_challenger == [0u8; 32]`): route `winner_reward` to Insurance!
            market.add_protocol_fee_micro_usdc(insurance_cut.saturating_add(winner_reward));
        }

        if market.amm_total_lp_shares > 0 && lp_rebate > 0 {
            market.add_amm_lp_fee_micro_usdc(lp_rebate);
            let delta_acc_u = crate::div_u128_floor(
                (lp_rebate as u128) << 64,
                (market.amm_total_lp_shares as u128).saturating_mul(1_000_000),
            ) as i128;
            if delta_acc_u > 0 {
                market.acc_usdc_per_share_q64 = AlignedI128::from_i128(
                    market
                        .acc_usdc_per_share_q64
                        .to_i128()
                        .saturating_add(delta_acc_u),
                );
                market.sync_amm_epoch_acc_usdc();
            }
        } else if lp_rebate > 0 {
            market.add_protocol_fee_micro_usdc(lp_rebate);
        }

        if let Some(hdr) = slash_creator_hdr {
            let creator_bond = hdr.micro_bond_micro_usdc();
            if creator_bond > 0 {
                hdr.set_micro_bond_micro_usdc(0);
                market.add_protocol_fee_micro_usdc(creator_bond);
            }
            let cur_flags = hdr.micro_isolation_flags();
            set_micro_mode(market, hdr, cur_flags | MICRO_FLAG_BOND_SLASHED);
        }

        market.resolved_outcome_bps = final_outcome_bps;
        market.mark_price_q64 = AlignedI128::from_i128(bps_to_q64(final_outcome_bps));
        market.dcr_state = DCR_STATE_FINALIZED;
        market.market_status = MARKET_STATUS_RESOLVED;
        return Ok((final_outcome_bps, slashed_bond));
    }

    Err(MeridianError::MarketNotResolved)
}
