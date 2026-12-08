//! Pinocchio instruction handlers for `meridian-structured` Notes & OP-AMM (`0x80..=0x86`).
//!
//! Every handler is marked `#[inline(never)]` with zero heap allocations and small stack frames
//! (`< 4,096 B` SBF stack limit).

use meridian_core::{MARGIN_ACCOUNT_SIZE, SEED_MARGIN};
use meridian_math::{bps_to_q64, mul_q64_nearest, mul_u128_wide};
use meridian_structured_core::{
    apply_op_amm_fill, build_template_legs, compute_and_apply_redemption_with_spl_bal,
    compute_etn_mtm_nav_micro, compute_fixed_series_mtm_bounds_micro,
    compute_mbasis_carry_8h_micro, configure_series_for_template, div_u128_floor,
    evaluate_series_legs_at_time_into, is_valid_template_kind, mul_div_u128_ceil,
    mul_div_u128_floor, observe_autocall_step, observe_cln_dcr_event, observe_shark_fin_knock_out,
    price_op_amm_dp_into, read_packed, record_mint_accounting, request_exit_notice,
    select_best_execution_spread, settle_template_at_maturity, step_mbasis_funding_check_backed,
    unpack_cln_credit_params, CreateSeriesArgs, EvaluatedLegRisk, ExitNoticeArgs,
    InitOpAmmPoolArgs, MintNoteArgs, NoteReceiptAccount, ObserveArgs, OpAmmPoolState,
    OpAmmPoolTvlCapExt, OpAmmQuoteResult, RedeemNoteArgs, SeriesPoolBinding, StructuredError,
    StructuredLegDesc, StructuredNoteSeries, UpdateOpAmmArgs, DEFAULT_CLN_RECOVERY_BPS,
    DEFAULT_MIN_DIGITAL_CLIFF_TAU_MIN, DISC_NOTE_RECEIPT_ACCOUNT, DISC_OP_AMM_POOL_STATE,
    ETN_DEFAULT_EQUATION_MARKET_ID, EXEC_SOURCE_MAKER_RFQ, EXEC_SOURCE_OP_AMM,
    LEG_FLAG_IS_DCR_CREDIT, LEG_FLAG_IS_EQUATION_OR_FUND_SWAP, LEG_KIND_DIGITAL_SIMPLEX,
    LEG_KIND_OPTION, MAX_OBS_DEFER_S, MAX_STRUCTURED_LEGS, MBASIS_FUNDING_CHECK_INTERVAL_S,
    MERIDIAN_CLEARING_PROGRAM_ID_BYTES, NOTE_RECEIPT_ACCOUNT_SIZE, NO_ED25519_IX,
    OP_AMM_POOL_STATE_SIZE, PAR_NAV_MICRO, RECEIPT_POOL_FLAG_BOUND, RECEIPT_POOL_FLAG_CAP_TRACKED,
    SEED_NOTE_RECEIPT, SEED_NOTE_SERIES, SEED_OP_AMM_POOL, SEED_SERIES_AUTH, SEED_SERIES_POOL,
    SEED_SERIES_RECEIPT_MINT, SERIES_FEE_FLAG_CAP_TRACKED, SERIES_FEE_FLAG_POOL_BOUND,
    SERIES_POOL_BINDING_SIZE, SERIES_STATUS_ACTIVE, SERIES_STATUS_AUTOCALLED_EARLY,
    SERIES_STATUS_BREAKER_UNWOUND, SERIES_STATUS_CREDIT_DEFAULT, SERIES_STATUS_EMERGENCY_VOID,
    SERIES_STATUS_KNOCKED_IN, SERIES_STATUS_KNOCKED_OUT, SERIES_STATUS_MATURED_PAR,
    SERIES_STATUS_SETTLED, SERIES_TYPE_FIXED, STRUCTURED_NOTE_SERIES_SIZE, TEMPLATE_CLN,
    TEMPLATE_DCI, TEMPLATE_DELTA_NEUTRAL_YIELD, TEMPLATE_ETN, TEMPLATE_LEVERAGED_BOOSTER,
    TEMPLATE_MBASIS_SOL, TEMPLATE_RANGE_ACCRUAL, TEMPLATE_REVERSE_CONVERTIBLE, TEMPLATE_SHARK_FIN,
    TEMPLATE_SOL_AUTOCALLABLE, TEMPLATE_SOL_COVERED_CALL,
};

const _: () = {
    let mut i = 0usize;
    while i < 32 {
        assert!(MERIDIAN_CLEARING_PROGRAM_ID_BYTES[i] == meridian_svm::ID[i]);
        i += 1;
    }
};
use meridian_svm::{
    cpi::{read_token_balance, SYSTEM_PROGRAM_ID},
    ed25519::SYSVAR_INSTRUCTIONS_ID,
    loader::{
        load_verified_global_ref, read_clock_unix_timestamp, read_spl_token_mint_and_owner,
        require_signer, require_writable,
    },
};
use pinocchio::{
    account_info::AccountInfo, instruction::Seed, program_error::ProgramError, pubkey::Pubkey,
    ProgramResult,
};

use crate::cpi::{
    allocate_structured_pda, cpi_clearing_deposit_or_withdraw_margin, decode_packed_structured,
    derive_series_pool_binding_pda, ensure_spl_mint_initialized, ensure_zero_data_auth_funded,
    init_spl_token_pda, init_structured_zero_copy, load_structured_mut, load_structured_ref,
    rent_minimum_balance_integer, spl_burn_user, spl_mint_to_signed, spl_transfer_from_user,
    spl_transfer_signed, to_program_error, verify_cln_dcr_ed25519, verify_lazer_oracle_batch,
    verify_maker_rfq_ed25519, verify_note_receipt_pda, verify_op_amm_pool_pda,
    verify_series_auth_pda, verify_series_mint_pda, verify_series_pda,
    verify_series_usdc_vault_pda, verify_structured_pda_find,
};

/// `0x83 ObserveAutocallOrBreaker` action variants (backward-compatible 17 B wire format).
pub const OBSERVE_ACTION_AUTOCALL: u8 = 0;
pub const OBSERVE_ACTION_MBASIS_BREAKER: u8 = 1;
pub const OBSERVE_ACTION_SHARK_FIN_KO: u8 = 2;
pub const OBSERVE_ACTION_CLN_DCR: u8 = 3;
pub const OBSERVE_ACTION_MATURITY_SETTLE: u8 = 4;

/// Maximum Pyth Lazer MTM staleness in seconds for open-ended `TEMPLATE_ETN` (`[R2-P0-3 / R3-P0-2]`).
pub const MAX_ETN_MTM_STALENESS_S: i64 = 2;
/// Maximum Pyth Lazer MTM future clock skew in seconds for open-ended `TEMPLATE_ETN` (`[R3-P0-2]`).
pub const MAX_ETN_MTM_FUTURE_SKEW_S: i64 = 1;
/// Maximum Pyth Lazer MTM staleness in seconds for live non-ETN `0x82` mint & active `0x85` exit (`[R4-P2-2]`).
pub const MAX_LIVE_MTM_STALENESS_S: i64 = 5;
/// Maximum Pyth Lazer MTM future clock skew in seconds for live non-ETN `0x82` mint & active `0x85` exit (`[R4-P2-2]`).
pub const MAX_LIVE_MTM_FUTURE_SKEW_S: i64 = 2;

/// Returns `true` iff `status` is one of the 8 terminal zero-exit-fee redemption statuses.
#[inline(always)]
pub const fn is_terminal_series_status(status: u8) -> bool {
    matches!(
        status,
        SERIES_STATUS_AUTOCALLED_EARLY
            | SERIES_STATUS_KNOCKED_IN
            | SERIES_STATUS_MATURED_PAR
            | SERIES_STATUS_BREAKER_UNWOUND
            | SERIES_STATUS_SETTLED
            | SERIES_STATUS_KNOCKED_OUT
            | SERIES_STATUS_CREDIT_DEFAULT
            | SERIES_STATUS_EMERGENCY_VOID
    )
}

#[inline(never)]
fn resolve_series_initial_spot_micro(series: &StructuredNoteSeries) -> u64 {
    if series.template_kind == TEMPLATE_ETN
        && series.leg_count >= 2
        && series.legs[1].strike_micro > 0
    {
        return series.legs[1].strike_micro;
    }
    if series.leg_count >= 1
        && matches!(
            series.template_kind,
            TEMPLATE_SOL_AUTOCALLABLE
                | TEMPLATE_SOL_COVERED_CALL
                | TEMPLATE_DCI
                | TEMPLATE_LEVERAGED_BOOSTER
        )
        && series.legs[0].strike_micro > 0
        && series.legs[0].leg_kind != LEG_KIND_OPTION
        && series.legs[0].leg_kind != LEG_KIND_DIGITAL_SIMPLEX
    {
        return series.legs[0].strike_micro;
    }
    if series.template_kind == TEMPLATE_LEVERAGED_BOOSTER
        && series.leg_count >= 1
        && series.legs[0].qty_per_share_e6 != 0
    {
        let half = series.legs[0].qty_per_share_e6.unsigned_abs() / 2;
        if half > 0 {
            return div_u128_floor(1_000_000_000_000u128, half as u128) as u64;
        }
    }
    0
}

/// Compact summary extracted from `OpAmmQuoteResult` in an isolated stack frame.
#[derive(Copy, Clone, Debug, Default)]
struct CompactMintQuote {
    leg_by_leg_spread_micro: u64,
    discount_saved_micro: u64,
    base_fee_micro: u64,
}

#[inline(never)]
fn run_op_amm_quote_and_optional_fill(
    series: &StructuredNoteSeries,
    pool: &mut OpAmmPoolState,
    shares_to_mint: u64,
    spot_micro: u64,
    use_rfq_spread: Option<u64>,
    now_ts_s: i64,
) -> Result<(CompactMintQuote, u64, u8), ProgramError> {
    let mut eval_legs = [EvaluatedLegRisk::default(); MAX_STRUCTURED_LEGS];
    let n = evaluate_series_legs_at_time_into(
        series,
        pool,
        shares_to_mint,
        spot_micro,
        now_ts_s,
        &mut eval_legs,
    )
    .map_err(to_program_error)?;

    let mut base_q64: i128 = 0;
    let mut i = 0usize;
    while i < n {
        let l = &eval_legs[i];
        base_q64 = base_q64.saturating_add(mul_q64_nearest(
            bps_to_q64(l.base_spread_bps),
            l.notional_usd_q64,
        ));
        i += 1;
    }
    let base_fee_micro = if base_q64 <= 0 {
        0u64
    } else {
        let (lo, hi) = mul_u128_wide(base_q64 as u128, 1_000_000);
        let q = (lo >> 64) | (hi << 64);
        let rem = lo & 0xFFFF_FFFF_FFFF_FFFF;
        let rounded = if rem != 0 { q.saturating_add(1) } else { q };
        u64::try_from(rounded).unwrap_or(u64::MAX)
    };

    if let Some(rfq_spread) = use_rfq_spread {
        if rfq_spread == 0 || rfq_spread < base_fee_micro {
            return Err(to_program_error(StructuredError::InvalidRfqQuote));
        }
    }

    let mut quote = OpAmmQuoteResult::default();
    price_op_amm_dp_into(&eval_legs[..n], spot_micro, pool, true, &mut quote)
        .map_err(to_program_error)?;
    let (exec_spread, exec_source) =
        select_best_execution_spread(quote.final_spread_micro, use_rfq_spread);

    if exec_source == EXEC_SOURCE_OP_AMM {
        apply_op_amm_fill(pool, &quote, spot_micro, now_ts_s);
    }

    let summary = CompactMintQuote {
        leg_by_leg_spread_micro: quote.leg_by_leg_spread_micro,
        discount_saved_micro: quote.discount_saved_micro,
        base_fee_micro,
    };
    Ok((summary, exec_spread, exec_source))
}

#[inline(never)]
fn global_spot_q64_to_micro(spot_q64: i128) -> u64 {
    if spot_q64 <= 0 {
        return 0;
    }
    let shifted = spot_q64 >> 64;
    if shifted > (u64::MAX as i128) {
        u64::MAX
    } else {
        shifted as u64
    }
}

/// Opcode `0x80`: `InitOpAmmPool`
/// Accounts: `0: admin[S,W]`, `1: op_amm_pool[W]`, `2: mlp_vault[R]`, `3: system_program[R]`,
/// `4: global_config[R]`
#[inline(never)]
pub fn process_init_op_amm_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [admin, pool_acct, mlp_vault, sys_prog, global_acct, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(admin)?;
    require_writable(pool_acct)?;
    let args: InitOpAmmPoolArgs = decode_packed_structured(payload)?;
    let base_sz = core::mem::size_of::<InitOpAmmPoolArgs>();
    if payload.len() != base_sz && payload.len() != base_sz + 8 {
        return Err(to_program_error(StructuredError::PayloadTooShort));
    }
    // `[R2-P0-1 / R3-P1-1]`: Reject zero `e_mlp_micro` and unconditionally verify `global_config.admin_authority`.
    if args.e_mlp_micro == 0 {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    {
        let global = load_verified_global_ref(global_acct, &MERIDIAN_CLEARING_PROGRAM_ID_BYTES)?;
        if admin.key() != &global.admin_authority {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
    }

    verify_op_amm_pool_pda(pool_acct, args.pool_id, args.bump, program_id)?;

    let pool_id_le = args.pool_id.to_le_bytes();
    let bump_b = [args.bump];
    let seeds = [
        Seed::from(SEED_OP_AMM_POOL),
        Seed::from(pool_id_le.as_slice()),
        Seed::from(bump_b.as_slice()),
    ];
    allocate_structured_pda(
        admin,
        pool_acct,
        sys_prog,
        program_id,
        OP_AMM_POOL_STATE_SIZE,
        &seeds,
    )?;

    let mut pool = init_structured_zero_copy::<OpAmmPoolState>(pool_acct, program_id)?;
    if pool.authority != [0u8; 32] {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    pool.apply_default_risk_params();
    pool.authority = *admin.key();
    pool.mlp_vault = *mlp_vault.key();
    pool.pool_id = args.pool_id;
    pool.risk_group_id = args.risk_group_id;
    pool.bump = args.bump;
    pool.min_digital_cliff_tau_min = args
        .min_digital_cliff_tau_min
        .max(DEFAULT_MIN_DIGITAL_CLIFF_TAU_MIN);
    pool.e_mlp_micro = args.e_mlp_micro;
    pool.svi_a_q64 = meridian_math::AlignedI128::from_i128(args.svi_a_q64);
    pool.svi_b_q64 = meridian_math::AlignedI128::from_i128(args.svi_b_q64);
    pool.svi_rho_q64 = meridian_math::AlignedI128::from_i128(args.svi_rho_q64);
    pool.svi_m_q64 = meridian_math::AlignedI128::from_i128(args.svi_m_q64);
    pool.svi_sigma_q64 = meridian_math::AlignedI128::from_i128(args.svi_sigma_q64);
    pool.rf_rate_q64 = meridian_math::AlignedI128::from_i128(args.rf_rate_q64);
    pool.q_yield_q64 = meridian_math::AlignedI128::from_i128(args.q_yield_q64);
    if let Some(ext_bytes) = payload.get(base_sz..base_sz + 8) {
        let cap_ext: OpAmmPoolTvlCapExt = decode_packed_structured(ext_bytes)?;
        pool.max_pool_tvl_cap_micro = cap_ext.max_pool_tvl_cap_micro;
    }
    pool.last_update_ts_s = read_clock_unix_timestamp(1_700_000_000);
    Ok(())
}

/// Opcode `0x81`: `CreateStructuredSeries`
/// Accounts:
/// `0: creator[S,W]`, `1: series_pda[W]`, `2: series_auth_pda[W]` (0-byte SystemProgram PDA),
/// `3: receipt_mint[W]`, `4: series_usdc_vault[W]`, `5: creator_usdc_ata[W]`,
/// `6: global_config[W]`, `7: insurance_vault[W]`, `8: series_margin_pda[W]`,
/// `9: clearing_program[R]`, `10: token_program[R]`, `11: system_program[R]`,
/// optional `12: spot_collateral_vault[R]`
#[inline(never)]
pub fn process_create_structured_series(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [creator, series_acct, series_auth_acct, receipt_mint, series_usdc_vault, creator_usdc_ata, global_acct, insurance_vault, series_margin_acct, clearing_prog, token_prog, sys_prog, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(creator)?;
    require_writable(series_acct)?;
    require_writable(series_auth_acct)?;
    require_writable(receipt_mint)?;
    require_writable(series_usdc_vault)?;
    require_writable(creator_usdc_ata)?;
    require_writable(global_acct)?;
    require_writable(insurance_vault)?;
    require_writable(series_margin_acct)?;

    let args: CreateSeriesArgs = decode_packed_structured(payload)?;
    if !is_valid_template_kind(args.template_kind) || args.seed_usdc_micro == 0 {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    if clearing_prog.key() != &meridian_svm::ID {
        return Err(ProgramError::IncorrectProgramId);
    }

    verify_series_pda(series_acct, args.series_id, args.bump, program_id)?;
    verify_series_auth_pda(series_auth_acct, args.series_id, args.auth_bump, program_id)?;
    verify_series_mint_pda(receipt_mint, args.series_id, args.mint_bump, program_id)?;
    let _vault_bump = verify_series_usdc_vault_pda(series_usdc_vault, args.series_id, program_id)?;
    let sub_le = 0u16.to_le_bytes();
    let _margin_bump = verify_structured_pda_find(
        series_margin_acct.key(),
        &[
            SEED_MARGIN,
            series_auth_acct.key().as_slice(),
            sub_le.as_slice(),
        ],
        clearing_prog.key(),
    )?;

    let (global_admin, usdc_mint_pk, ref_spot_micro, fallback_ts) = {
        let global = load_verified_global_ref(global_acct, clearing_prog.key())?;
        let grp = (args.risk_group_id as usize).min(2);
        let spot_q64 = global.group_spot_price_q64[grp].to_i128();
        let raw_spot = global_spot_q64_to_micro(spot_q64);
        let spot_micro = if raw_spot > 0 { raw_spot } else { 150_000_000 };
        (
            global.admin_authority,
            global.usdc_mint,
            spot_micro,
            global.last_oracle_sync_ts_s.max(1_700_000_000),
        )
    };
    // `[P2-1]`: Permissionless series creators MUST use canonical template leg construction (`leg_count == 0`).
    if args.leg_count > 0 && creator.key() != &global_admin {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    // Validate creator USDC ATA mint
    let (creator_mint, _) = read_spl_token_mint_and_owner(creator_usdc_ata)?;
    if creator_mint != usdc_mint_pk {
        return Err(ProgramError::InvalidAccountData);
    }

    let id_le = args.series_id.to_le_bytes();
    let series_bump_b = [args.bump];
    let series_seeds = [
        Seed::from(SEED_NOTE_SERIES),
        Seed::from(id_le.as_slice()),
        Seed::from(series_bump_b.as_slice()),
    ];
    allocate_structured_pda(
        creator,
        series_acct,
        sys_prog,
        program_id,
        STRUCTURED_NOTE_SERIES_SIZE,
        &series_seeds,
    )?;

    let mint_bump_b = [args.mint_bump];
    let mint_seeds = [
        Seed::from(SEED_SERIES_RECEIPT_MINT),
        Seed::from(id_le.as_slice()),
        Seed::from(mint_bump_b.as_slice()),
    ];
    ensure_spl_mint_initialized(
        creator,
        receipt_mint,
        series_auth_acct.key(),
        6,
        token_prog,
        sys_prog,
        &mint_seeds,
    )?;

    // Initialize `series_usdc_vault` owned by `series_auth_pda` (must use `usdc_mint` when creating on SBF)
    let vault_bump_b = [_vault_bump];
    let vault_seeds = [
        Seed::from(meridian_structured_core::SEED_SERIES_USDC_VAULT),
        Seed::from(id_le.as_slice()),
        Seed::from(vault_bump_b.as_slice()),
    ];
    let usdc_mint_acct = rest.iter().find(|a| a.key() == &usdc_mint_pk);
    let already_init_vault = series_usdc_vault
        .is_owned_by(&meridian_svm::cpi::SPL_TOKEN_PROGRAM_ID)
        && series_usdc_vault.data_len() >= meridian_svm::cpi::SPL_TOKEN_ACCOUNT_LEN
        && series_usdc_vault
            .try_borrow_data()
            .is_ok_and(|d| d.get(108).copied() == Some(1));
    if !already_init_vault {
        let mint_for_vault = match usdc_mint_acct {
            Some(m) => m,
            None => {
                #[cfg(target_os = "solana")]
                return Err(ProgramError::NotEnoughAccountKeys);
                #[cfg(not(target_os = "solana"))]
                receipt_mint
            }
        };
        init_spl_token_pda(
            creator,
            series_usdc_vault,
            mint_for_vault,
            series_auth_acct.key(),
            token_prog,
            sys_prog,
            &vault_seeds,
        )?;
        #[cfg(not(target_os = "solana"))]
        {
            let mut vdata = series_usdc_vault.try_borrow_mut_data()?;
            if vdata.len() >= 64 && vdata[0..32] == *receipt_mint.key() {
                vdata[0..32].copy_from_slice(&usdc_mint_pk);
            }
        }
    }

    // Transfer initial seed USDC from creator -> `series_usdc_vault`
    spl_transfer_from_user(
        creator_usdc_ata,
        series_usdc_vault,
        creator,
        token_prog,
        args.seed_usdc_micro,
    )?;

    // Fund zero-data `series_auth_pda` with MarginAccount rent and seed isolated `MarginAccount` via `0x42`
    let margin_rent = rent_minimum_balance_integer(MARGIN_ACCOUNT_SIZE)?;
    ensure_zero_data_auth_funded(creator, series_auth_acct, sys_prog, margin_rent)?;

    cpi_clearing_deposit_or_withdraw_margin(
        program_id,
        clearing_prog,
        series_auth_acct,
        global_acct,
        series_margin_acct,
        series_usdc_vault,
        insurance_vault,
        token_prog,
        Some(sys_prog),
        args.series_id,
        args.auth_bump,
        true,
        args.seed_usdc_micro,
    )?;

    // Populate `StructuredNoteSeries (512 B)` in-place
    let mut series = init_structured_zero_copy::<StructuredNoteSeries>(series_acct, program_id)?;
    if series.creator != [0u8; 32] {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    let hdr_sz = core::mem::size_of::<CreateSeriesArgs>();
    let leg_sz = core::mem::size_of::<StructuredLegDesc>();
    let needed_trailing = (args.leg_count as usize).saturating_mul(leg_sz);

    if args.leg_count > 0 {
        let count = args.leg_count as usize;
        if count > MAX_STRUCTURED_LEGS {
            return Err(to_program_error(StructuredError::InvalidLegCount));
        }
        if payload.len() < hdr_sz.saturating_add(needed_trailing) {
            return Err(to_program_error(StructuredError::PayloadTooShort));
        }
        let mut i = 0usize;
        while i < count {
            let off = hdr_sz + i * leg_sz;
            let leg: StructuredLegDesc =
                read_packed(&payload[off..off + leg_sz]).map_err(to_program_error)?;
            if leg.leg_kind > 4 || leg.survival_weight_bps > 10_000 {
                return Err(to_program_error(StructuredError::InvalidTemplateConfig));
            }
            series.legs[i] = leg;
            i += 1;
        }
        series.leg_count = args.leg_count;
    } else {
        let tenor_days = if args.expiry_ts_s > now_ts_s {
            let span_s = args
                .expiry_ts_s
                .checked_sub(now_ts_s)
                .ok_or_else(|| to_program_error(StructuredError::InvalidTemplateConfig))?;
            let raw_tenor_days = div_u128_floor(span_s as u128, 86_400).max(1);
            if raw_tenor_days > 3_650 {
                return Err(to_program_error(StructuredError::InvalidTemplateConfig));
            }
            u32::try_from(raw_tenor_days)
                .map_err(|_| to_program_error(StructuredError::InvalidTemplateConfig))?
        } else {
            90
        };
        let default_perp_mkt = if args.template_kind == TEMPLATE_ETN {
            ETN_DEFAULT_EQUATION_MARKET_ID
        } else {
            1
        };
        let (leg_count, legs) = build_template_legs(
            args.template_kind,
            ref_spot_micro,
            default_perp_mkt,
            2,
            args.strike_price_micro,
            args.barrier_ki_micro,
            args.coupon_bps,
            tenor_days,
            7_500,
        )
        .map_err(to_program_error)?;
        series.leg_count = leg_count;
        series.legs = legs;
    }

    // Preserve exact entry spot reference on spot/perp/fixed-yield leg[0] (unused by OP-AMM)
    // for deterministic spot-ratio maturity settlement (`0x83 action == 4`).
    if series.leg_count >= 1
        && series.legs[0].strike_micro == 0
        && matches!(
            args.template_kind,
            TEMPLATE_SOL_AUTOCALLABLE
                | TEMPLATE_SOL_COVERED_CALL
                | TEMPLATE_DCI
                | TEMPLATE_LEVERAGED_BOOSTER
        )
        && series.legs[0].leg_kind != LEG_KIND_OPTION
        && series.legs[0].leg_kind != LEG_KIND_DIGITAL_SIMPLEX
        && (series.legs[0].flags & LEG_FLAG_IS_EQUATION_OR_FUND_SWAP) == 0
    {
        series.legs[0].strike_micro = ref_spot_micro;
    }

    series.series_id = args.series_id;
    series.creator = *creator.key();
    series.receipt_mint = *receipt_mint.key();
    series.margin_account = *series_margin_acct.key();
    series.usdc_vault = *series_usdc_vault.key();
    series.pyth_lazer_feed_id = args.pyth_lazer_feed_id;
    series.risk_group_id = args.risk_group_id;
    series.bump = args.bump;
    series.auth_bump = args.auth_bump;
    series.mint_bump = args.mint_bump;
    if let Some(spot_vault) = rest.iter().find(|a| a.key() != &usdc_mint_pk) {
        series.spot_collateral_vault = *spot_vault.key();
    }

    configure_series_for_template(
        &mut series,
        args.template_kind,
        now_ts_s,
        args.expiry_ts_s,
        args.cliff_vest_s,
        args.strike_price_micro,
        args.barrier_ki_micro,
        args.coupon_bps,
        args.obs_count,
    )
    .map_err(to_program_error)?;

    Ok(())
}

#[derive(Copy, Clone)]
struct MintSeriesMeta {
    series_id: u64,
    auth_bump: u8,
    template_kind: u8,
    series_risk_group_id: u8,
    nav_per_share_micro: u64,
    feed_id: u32,
    barrier_ki_micro: u64,
    etn_initial_spot_micro: u64,
    etn_is_squared: bool,
    etn_last_oracle_ts_s: i64,
    expected_margin_key: [u8; 32],
    expected_mint_key: [u8; 32],
    expected_vault_key: [u8; 32],
    series_is_pool_bound: bool,
    series_total_shares_before: u64,
}

#[derive(Copy, Clone)]
struct MintBindingPlan<'a> {
    acct: Option<&'a AccountInfo>,
    bump: u8,
    needs_init: bool,
    binding_cap_tracked: bool,
    is_rebind_from_zero: bool,
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn prepare_series_pool_binding_for_mint<'a>(
    program_id: &Pubkey,
    series_key: &Pubkey,
    series_id: u64,
    pool_id: u16,
    series_total_shares_before: u64,
    series_is_pool_bound: bool,
    pool_has_tvl_cap: bool,
    rest: &'a [AccountInfo],
) -> Result<MintBindingPlan<'a>, ProgramError> {
    if !pool_has_tvl_cap && !series_is_pool_bound {
        return Ok(MintBindingPlan {
            acct: None,
            bump: 0,
            needs_init: false,
            binding_cap_tracked: false,
            is_rebind_from_zero: false,
        });
    }
    let (expected_binding_key, expected_binding_bump) =
        derive_series_pool_binding_pda(series_key, program_id)?;
    let binding_acct = rest
        .iter()
        .find(|a| a.key() == &expected_binding_key && a.is_writable())
        .ok_or_else(|| to_program_error(StructuredError::InvalidTemplateConfig))?;
    let is_uninit_sys =
        binding_acct.data_len() == 0 && binding_acct.is_owned_by(&SYSTEM_PROGRAM_ID);
    let is_uninit_program_pda = binding_acct.is_owned_by(program_id)
        && binding_acct.data_len() == SERIES_POOL_BINDING_SIZE
        && {
            let d = binding_acct.try_borrow_data()?;
            d.get(0..8) == Some([0u8; 8].as_slice())
        };
    if is_uninit_sys || is_uninit_program_pda {
        // `[P0-1]`: Reject retroactive first-time `SeriesPoolBinding` initialization on a
        // non-empty uncapped series (prevents mixed uncapped/capped shares, permanent
        // primary-holder lockup, and TVL cap bypass).
        if series_total_shares_before > 0 {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        return Ok(MintBindingPlan {
            acct: Some(binding_acct),
            bump: expected_binding_bump,
            needs_init: true,
            binding_cap_tracked: false,
            is_rebind_from_zero: false,
        });
    }
    let binding = load_structured_ref::<SeriesPoolBinding>(binding_acct, program_id)?;
    if binding.series_id != series_id || binding.bump != expected_binding_bump {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    let is_rebind_from_zero =
        series_total_shares_before == 0 && binding.active_principal_micro == 0;
    if (binding.flags & RECEIPT_POOL_FLAG_BOUND) != 0
        && binding.bound_pool_id != pool_id
        && !is_rebind_from_zero
    {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    let binding_cap_tracked = if is_rebind_from_zero {
        false
    } else {
        (binding.flags & RECEIPT_POOL_FLAG_CAP_TRACKED) != 0
    };
    // `[CR P1-1 / Adv P1-1]`: Reject mid-flight retroactive cap activation on a non-empty
    // series that was bound onto an uncapped pool (prevents mixed uncapped/capped shares and
    // TVL cap bypass when admin later enables `max_pool_tvl_cap_micro > 0` via `0x86`).
    if !is_rebind_from_zero
        && !binding_cap_tracked
        && pool_has_tvl_cap
        && series_total_shares_before > 0
    {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    Ok(MintBindingPlan {
        acct: Some(binding_acct),
        bump: expected_binding_bump,
        needs_init: false,
        binding_cap_tracked,
        is_rebind_from_zero,
    })
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn commit_series_pool_binding_for_mint(
    program_id: &Pubkey,
    user: &AccountInfo,
    series_key: &Pubkey,
    sys_prog: &AccountInfo,
    series_id: u64,
    pool_id: u16,
    plan: MintBindingPlan<'_>,
    should_track_cap: bool,
    principal_usdc_micro: u64,
) -> Result<u16, ProgramError> {
    let Some(binding_acct) = plan.acct else {
        return Ok(0);
    };
    if plan.needs_init {
        if binding_acct.data_len() == 0 && binding_acct.is_owned_by(&SYSTEM_PROGRAM_ID) {
            let bump_b = [plan.bump];
            let seeds = [
                Seed::from(SEED_SERIES_POOL),
                Seed::from(series_key.as_slice()),
                Seed::from(bump_b.as_slice()),
            ];
            allocate_structured_pda(
                user,
                binding_acct,
                sys_prog,
                program_id,
                SERIES_POOL_BINDING_SIZE,
                &seeds,
            )?;
        }
        let mut binding = init_structured_zero_copy::<SeriesPoolBinding>(binding_acct, program_id)?;
        binding.series_id = series_id;
        binding.bound_pool_id = pool_id;
        binding.flags = RECEIPT_POOL_FLAG_BOUND;
        binding.bump = plan.bump;
        binding.active_principal_micro = 0;
        if should_track_cap {
            binding.active_principal_micro = principal_usdc_micro;
            binding.flags |= RECEIPT_POOL_FLAG_CAP_TRACKED;
            return Ok(SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED);
        }
        return Ok(SERIES_FEE_FLAG_POOL_BOUND);
    }

    let mut binding = load_structured_mut::<SeriesPoolBinding>(binding_acct, program_id)?;
    binding.bound_pool_id = pool_id;
    if should_track_cap {
        binding.active_principal_micro = binding
            .active_principal_micro
            .checked_add(principal_usdc_micro)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        binding.flags = RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED;
        Ok(SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED)
    } else if plan.is_rebind_from_zero {
        binding.flags = RECEIPT_POOL_FLAG_BOUND;
        Ok(SERIES_FEE_FLAG_POOL_BOUND)
    } else {
        binding.flags |= RECEIPT_POOL_FLAG_BOUND;
        Ok(SERIES_FEE_FLAG_POOL_BOUND)
    }
}

/// Opcode `0x82`: `MintStructuredNote`
/// Accounts:
/// `0: user[S,W]`, `1: user_usdc_ata[W]`, `2: user_receipt_ata[W]`, `3: note_receipt_pda[W]`,
/// `4: series_pda[W]`, `5: series_auth_pda[W]`, `6: receipt_mint[W]`, `7: series_usdc_vault[W]`,
/// `8: op_amm_pool[W]`, `9: series_margin_pda[W]`, `10: global_config[W]`,
/// `11: insurance_vault[W]`, `12: lazer_storage[R]`, `13: sysvar_ix[R]`,
/// `14: clearing_program[R]`, `15: token_program[R]`, `16: system_program[R]`,
/// optional trailing `series_pool_binding[W]` (required when pool has TVL cap or series is pool-bound)
#[inline(never)]
pub fn process_mint_structured_note(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [user, user_usdc_ata, user_receipt_ata, note_receipt_acct, series_acct, series_auth_acct, receipt_mint, series_usdc_vault, op_amm_pool_acct, series_margin_acct, global_acct, insurance_vault, lazer_storage, sysvar_ix, clearing_prog, token_prog, sys_prog, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(user)?;
    require_writable(user_usdc_ata)?;
    require_writable(user_receipt_ata)?;
    require_writable(note_receipt_acct)?;
    require_writable(series_acct)?;
    require_writable(series_usdc_vault)?;
    require_writable(op_amm_pool_acct)?;
    require_writable(receipt_mint)?;

    let args: MintNoteArgs = decode_packed_structured(payload)?;
    if args.shares_to_mint == 0 {
        return Err(to_program_error(StructuredError::InsufficientShares));
    }
    if clearing_prog.key() != &meridian_svm::ID {
        return Err(ProgramError::IncorrectProgramId);
    }

    let (global_admin, expected_storage_key, fallback_ts) = {
        let global = load_verified_global_ref(global_acct, clearing_prog.key())?;
        (
            global.admin_authority,
            global.pyth_lazer_storage,
            global.last_oracle_sync_ts_s.max(1_700_000_000),
        )
    };
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    let batch = verify_lazer_oracle_batch(
        sysvar_ix,
        lazer_storage,
        args.lazer_ed25519_ix,
        &expected_storage_key,
        now_ts_s,
    )?;

    let series_meta = {
        let series = load_structured_ref::<StructuredNoteSeries>(series_acct, program_id)?;
        verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;
        verify_series_auth_pda(
            series_auth_acct,
            series.series_id,
            series.auth_bump,
            program_id,
        )?;
        if series.status != SERIES_STATUS_ACTIVE {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }
        if !is_valid_template_kind(series.template_kind) {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        // `[P0-4 / P0-5 / R2-P0-4]`: Reject mints after expiry, past an Autocallable observation
        // boundary, or once a Range Accrual has entered/completed its observation schedule!
        if series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }
        if series.template_kind == TEMPLATE_SOL_AUTOCALLABLE
            && series.next_obs_ts_s > 0
            && now_ts_s >= series.next_obs_ts_s
        {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }
        if series.template_kind == TEMPLATE_RANGE_ACCRUAL
            && (series.obs_index > 0
                || series.coupons_paid_count > 0
                || (series.next_obs_ts_s > 0 && now_ts_s >= series.next_obs_ts_s))
        {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }
        let etn_init = if series.template_kind == TEMPLATE_ETN {
            resolve_series_initial_spot_micro(&series)
        } else {
            0
        };
        let etn_sq = series.leg_count >= 2
            && series.legs[1].market_id == ETN_DEFAULT_EQUATION_MARKET_ID;
        MintSeriesMeta {
            series_id: series.series_id,
            auth_bump: series.auth_bump,
            template_kind: series.template_kind,
            series_risk_group_id: series.risk_group_id,
            nav_per_share_micro: series.nav_per_share_micro,
            feed_id: series.pyth_lazer_feed_id,
            barrier_ki_micro: series.barrier_ki_micro,
            etn_initial_spot_micro: etn_init,
            etn_is_squared: etn_sq,
            etn_last_oracle_ts_s: series.last_funding_check_ts_s,
            expected_margin_key: series.margin_account,
            expected_mint_key: series.receipt_mint,
            expected_vault_key: series.usdc_vault,
            series_is_pool_bound: series.is_pool_bound(),
            series_total_shares_before: series.total_shares_minted,
        }
    };
    let series_id = series_meta.series_id;
    let auth_bump = series_meta.auth_bump;
    let template_kind = series_meta.template_kind;
    let series_risk_group_id = series_meta.series_risk_group_id;
    let mut nav_per_share_micro = series_meta.nav_per_share_micro;
    let feed_id = series_meta.feed_id;
    let barrier_ki_micro = series_meta.barrier_ki_micro;
    let etn_initial_spot_micro = series_meta.etn_initial_spot_micro;
    let etn_is_squared = series_meta.etn_is_squared;
    let etn_last_oracle_ts_s = series_meta.etn_last_oracle_ts_s;
    let expected_margin_key = series_meta.expected_margin_key;
    let expected_mint_key = series_meta.expected_mint_key;
    let expected_vault_key = series_meta.expected_vault_key;
    let series_is_pool_bound = series_meta.series_is_pool_bound;
    let series_total_shares_before = series_meta.series_total_shares_before;

    if receipt_mint.key() != &expected_mint_key
        || series_usdc_vault.key() != &expected_vault_key
        || series_margin_acct.key() != &expected_margin_key
    {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    // `[R3-P0-2]`: Enforce `user_receipt_ata` mint & ownership so minter cannot divert receipt tokens to another wallet.
    let (rcpt_ata_mint, rcpt_ata_owner) = read_spl_token_mint_and_owner(user_receipt_ata)?;
    if rcpt_ata_mint != expected_mint_key || &rcpt_ata_owner != user.key() {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    let feed_ts_s = i64::try_from(batch.timestamp_us / 1_000_000)
        .map_err(|_| to_program_error(StructuredError::InvalidOracleAttestation))?;
    if template_kind != TEMPLATE_ETN
        && (now_ts_s.saturating_sub(feed_ts_s) > MAX_LIVE_MTM_STALENESS_S
            || feed_ts_s > now_ts_s.saturating_add(MAX_LIVE_MTM_FUTURE_SKEW_S))
    {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let feed = batch.find_by_id(feed_id)?;
    if feed.price_micro_usdc == 0 || feed.conf_bps > 250 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    // `[R2-P0-4 / R3-P0-1]`: Require authentic `LAZER_PROP_EMA_PRICE` (`> 0`) and block Shark-Fin
    // minting if EITHER spot OR 300s EMA has breached the KO barrier!
    if template_kind == TEMPLATE_SHARK_FIN {
        if feed.ema_price_micro_usdc == 0 {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        if feed.price_micro_usdc >= barrier_ki_micro
            || feed.ema_price_micro_usdc >= barrier_ki_micro
        {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }
    }
    if template_kind == TEMPLATE_ETN {
        // `[R2-P0-3 / R3-P0-2]`: Enforce monotonic oracle timestamp and tight 2s staleness / 1s future skew on ETN!
        if feed_ts_s < etn_last_oracle_ts_s
            || now_ts_s.saturating_sub(feed_ts_s) > MAX_ETN_MTM_STALENESS_S
            || feed_ts_s > now_ts_s.saturating_add(MAX_ETN_MTM_FUTURE_SKEW_S)
        {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        let mtm_nav = compute_etn_mtm_nav_micro(
            etn_initial_spot_micro,
            feed.price_micro_usdc,
            etn_is_squared,
        )
        .map_err(to_program_error)?;
        if mtm_nav == 0 {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        nav_per_share_micro = mtm_nav;
    }

    // `[R2-P0-1]`: Unconditionally pin `op_amm_pool` to protocol `global_admin`, non-zero
    // `e_mlp_micro`, matching `risk_group_id`, and unpaused status BEFORE RFQ auth or pricing!
    let (pool_authority, min_nonce, pool_id, pool_has_tvl_cap) = {
        let pool = load_structured_ref::<OpAmmPoolState>(op_amm_pool_acct, program_id)?;
        verify_op_amm_pool_pda(op_amm_pool_acct, pool.pool_id, pool.bump, program_id)?;
        if pool.authority != global_admin {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if pool.e_mlp_micro == 0 || pool.risk_group_id != series_risk_group_id {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        if pool.is_paused != 0 {
            return Err(to_program_error(StructuredError::PoolPaused));
        }
        (
            pool.authority,
            pool.rfq_replay_nonce_epoch,
            pool.pool_id,
            pool.max_pool_tvl_cap_micro > 0,
        )
    };

    // `[Adv P1-1 / CR P1-1]`: Validate series-level `SeriesPoolBinding` PDA whenever the pool
    // has a progressive TVL cap OR the series is already pool-bound (100% backward compatible
    // for uncapped Phase 0/1 series with zero extra accounts).
    let binding_plan = prepare_series_pool_binding_for_mint(
        program_id,
        series_acct.key(),
        series_id,
        pool_id,
        series_total_shares_before,
        series_is_pool_bound,
        pool_has_tvl_cap,
        rest,
    )?;
    let should_track_cap = pool_has_tvl_cap || binding_plan.binding_cap_tracked;

    verify_note_receipt_pda(
        note_receipt_acct,
        series_acct.key(),
        user.key(),
        args.receipt_bump,
        program_id,
    )?;
    let receipt_bump_b = [args.receipt_bump];
    let receipt_seeds = [
        Seed::from(SEED_NOTE_RECEIPT),
        Seed::from(series_acct.key().as_slice()),
        Seed::from(user.key().as_slice()),
        Seed::from(receipt_bump_b.as_slice()),
    ];
    allocate_structured_pda(
        user,
        note_receipt_acct,
        sys_prog,
        program_id,
        NOTE_RECEIPT_ACCOUNT_SIZE,
        &receipt_seeds,
    )?;

    // Optional Maker RFQ Ed25519 verification (`min(MakerRFQ, OP-AMM)`)
    let (rfq_spread_opt, rfq_nonce_opt) =
        if args.use_rfq != 0 && args.rfq_ed25519_ix != NO_ED25519_IX {
            let (maker_pk, rfq_msg) = verify_maker_rfq_ed25519(
                sysvar_ix,
                args.rfq_ed25519_ix,
                program_id,
                series_acct.key(),
                user.key(),
                0, // Mint/Buy
                args.shares_to_mint,
                now_ts_s,
                min_nonce,
            )?;
            // `[P0-2]`: Authenticate authorized maker key, cap nonce jump, and forbid $0 spread.
            if maker_pk != pool_authority && maker_pk != global_admin {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            if rfq_msg.nonce == u64::MAX || rfq_msg.nonce > min_nonce.saturating_add(1_000_000) {
                return Err(to_program_error(StructuredError::InvalidRfqQuote));
            }
            if rfq_msg.quote_spread_micro == 0
                || rfq_msg.quote_spread_micro != args.rfq_quote_spread_micro
                || rfq_msg.nonce != args.rfq_nonce
                || rfq_msg.expiry_ts_s != args.rfq_expiry_ts_s
            {
                return Err(to_program_error(StructuredError::InvalidRfqQuote));
            }
            (Some(rfq_msg.quote_spread_micro), Some(rfq_msg.nonce))
        } else {
            (None, None)
        };

    // Run Intent-Aware OP-AMM DP & compare with Maker RFQ (plus `[R2-P0-2]` fair-mint NAV floor
    // and progressive `OpAmmPoolState::max_pool_tvl_cap_micro` enforcement).
    let (quote_summary, exec_spread_micro, exec_source, principal_usdc_micro, total_debit) = {
        let series = load_structured_ref::<StructuredNoteSeries>(series_acct, program_id)?;
        let mut pool = load_structured_mut::<OpAmmPoolState>(op_amm_pool_acct, program_id)?;
        verify_op_amm_pool_pda(op_amm_pool_acct, pool.pool_id, pool.bump, program_id)?;
        if pool.authority != global_admin {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if pool.e_mlp_micro == 0 || pool.risk_group_id != series.risk_group_id {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        let fair_mint = if series.series_type == SERIES_TYPE_FIXED {
            let init_spot = resolve_series_initial_spot_micro(&series);
            let mtm_spot = if series.template_kind == TEMPLATE_SHARK_FIN {
                feed.price_micro_usdc.max(feed.ema_price_micro_usdc)
            } else {
                feed.price_micro_usdc
            };
            compute_fixed_series_mtm_bounds_micro(&series, mtm_spot, init_spot, now_ts_s)
                .map_err(to_program_error)?
                .1
        } else {
            nav_per_share_micro
        };
        let effective_mint_nav = nav_per_share_micro.max(fair_mint);
        if effective_mint_nav == 0 {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }
        let principal_micro = u64::try_from(mul_div_u128_ceil(
            args.shares_to_mint as u128,
            effective_mint_nav as u128,
            PAR_NAV_MICRO as u128,
        ))
        .map_err(|_| to_program_error(StructuredError::MathOverflow))?;
        if principal_micro == 0 {
            return Err(to_program_error(StructuredError::InsufficientShares));
        }
        let next_active_principal = if should_track_cap {
            let next = pool
                .active_underwritten_principal_micro
                .checked_add(principal_micro)
                .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
            if pool.max_pool_tvl_cap_micro > 0 && next > pool.max_pool_tvl_cap_micro {
                return Err(to_program_error(StructuredError::BidCapExceeded));
            }
            Some(next)
        } else {
            None
        };
        let res = run_op_amm_quote_and_optional_fill(
            &series,
            &mut pool,
            args.shares_to_mint,
            feed.price_micro_usdc,
            rfq_spread_opt,
            now_ts_s,
        )?;
        if let Some(rfq_spread) = rfq_spread_opt {
            if rfq_spread < res.0.base_fee_micro {
                return Err(to_program_error(StructuredError::InvalidRfqQuote));
            }
        }
        let total_debit = principal_micro
            .checked_add(res.1)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        if total_debit > args.max_total_debit_micro {
            return Err(to_program_error(StructuredError::SlippageExceeded));
        }
        if res.2 == EXEC_SOURCE_MAKER_RFQ {
            if let Some(n) = rfq_nonce_opt {
                pool.rfq_replay_nonce_epoch = n;
            }
        }
        if let Some(next_active) = next_active_principal {
            pool.active_underwritten_principal_micro = next_active;
        }
        (res.0, res.1, res.2, principal_micro, total_debit)
    };

    let discount_saved_micro = if exec_source == EXEC_SOURCE_MAKER_RFQ {
        quote_summary
            .leg_by_leg_spread_micro
            .saturating_sub(exec_spread_micro)
            .max(quote_summary.discount_saved_micro)
    } else {
        quote_summary.discount_saved_micro
    };

    // Transfer principal + execution spread from user -> `series_usdc_vault`
    spl_transfer_from_user(
        user_usdc_ata,
        series_usdc_vault,
        user,
        token_prog,
        total_debit,
    )?;

    // Allocate/update `SeriesPoolBinding` PDA before mutably borrowing `series` (zero RefMut across CPI).
    let series_pool_flags_to_set = commit_series_pool_binding_for_mint(
        program_id,
        user,
        series_acct.key(),
        sys_prog,
        series_id,
        pool_id,
        binding_plan,
        should_track_cap,
        principal_usdc_micro,
    )?;

    // Record series & receipt accounting (including [T1-E] unvested discount pool)
    {
        let mut series = load_structured_mut::<StructuredNoteSeries>(series_acct, program_id)?;
        if binding_plan.is_rebind_from_zero && !should_track_cap {
            series.early_exit_fee_bps = (series.early_exit_fee_bps & !SERIES_FEE_FLAG_CAP_TRACKED)
                | SERIES_FEE_FLAG_POOL_BOUND;
        } else if series_pool_flags_to_set != 0 {
            series.early_exit_fee_bps |= series_pool_flags_to_set;
        }
        if template_kind == TEMPLATE_ETN {
            // `[R4-P1-1 / R4-P1-2]`: Track `(etn_last_mint_ts_s, etn_min_mint_nav_this_ts)` in
            // `(next_obs_ts_s, barrier_ki_micro)` (leaving `obs_defer_start_ts_s` exclusively for `[T1-D]`).
            if now_ts_s > series.next_obs_ts_s {
                series.next_obs_ts_s = now_ts_s;
                series.barrier_ki_micro = nav_per_share_micro;
            } else if series.barrier_ki_micro == 0 || nav_per_share_micro < series.barrier_ki_micro
            {
                series.barrier_ki_micro = nav_per_share_micro;
            }
            series.nav_per_share_micro = nav_per_share_micro;
            series.last_funding_check_ts_s = feed_ts_s;
        }
        let mut receipt =
            init_structured_zero_copy::<NoteReceiptAccount>(note_receipt_acct, program_id)?;
        if receipt.owner != [0u8; 32] && &receipt.owner != user.key() {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        // `[Adv P2-1]`: Once a series has been fully drained (`series_total_shares_before == 0`),
        // any stale receipt counters left behind by an earlier SPL transfer + secondary redemption
        // (`has_user_receipt == false`) must be reset so the original minter is never locked out
        // when minting again onto a different uncapped OP-AMM pool.
        if series_total_shares_before == 0 {
            receipt.shares_active = 0;
            receipt.notice_shares = 0;
            receipt.bound_pool_flags = 0;
            receipt.bound_pool_id = 0;
        }
        // `[Adv P1-1 / P0-1 / Adv P2-1]`: Pin each receipt PDA to a single OP-AMM pool when no
        // authoritative `SeriesPoolBinding` governs the series and shares are still outstanding;
        // when `SeriesPoolBinding` is present, or `series_total_shares_before == 0`, or the
        // receipt has zero active/notice shares, allow clean rebind updates after a series drain.
        if binding_plan.acct.is_none()
            && series_total_shares_before > 0
            && (receipt.bound_pool_flags & RECEIPT_POOL_FLAG_BOUND) != 0
            && receipt.bound_pool_id != pool_id
            && (receipt.shares_active > 0 || receipt.notice_shares > 0)
        {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        receipt.series = *series_acct.key();
        receipt.owner = *user.key();
        receipt.bump = args.receipt_bump;
        receipt.bound_pool_id = pool_id;
        receipt.bound_pool_flags = if should_track_cap {
            RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED
        } else {
            RECEIPT_POOL_FLAG_BOUND
        };
        record_mint_accounting(
            &mut series,
            &mut receipt,
            args.shares_to_mint,
            principal_usdc_micro,
            exec_spread_micro,
            discount_saved_micro,
            exec_source,
            now_ts_s,
        )
        .map_err(to_program_error)?;
    }

    // Back the series hedge in `meridian-clearing` `MarginAccount` via `0x42`
    let reserve_hold = if template_kind == TEMPLATE_MBASIS_SOL {
        mul_div_u128_floor(principal_usdc_micro as u128, 500, 10_000) as u64
    } else {
        0
    };
    let margin_deposit = principal_usdc_micro.saturating_sub(reserve_hold);
    if margin_deposit > 0 {
        cpi_clearing_deposit_or_withdraw_margin(
            program_id,
            clearing_prog,
            series_auth_acct,
            global_acct,
            series_margin_acct,
            series_usdc_vault,
            insurance_vault,
            token_prog,
            None,
            series_id,
            auth_bump,
            true,
            margin_deposit,
        )?;
    }

    // Mint Classic SPL (`Tokenkeg`) receipt tokens to `user_receipt_ata`
    let id_le = series_id.to_le_bytes();
    let auth_bump_b = [auth_bump];
    let auth_seeds = [
        Seed::from(SEED_SERIES_AUTH),
        Seed::from(id_le.as_slice()),
        Seed::from(auth_bump_b.as_slice()),
    ];
    spl_mint_to_signed(
        receipt_mint,
        user_receipt_ata,
        series_auth_acct,
        token_prog,
        args.shares_to_mint,
        &auth_seeds,
    )?;

    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn observe_action_mbasis_breaker(
    program_id: &Pubkey,
    crank: &AccountInfo,
    series_acct: &AccountInfo,
    series_auth_acct: &AccountInfo,
    rest: &[AccountInfo],
    funding_apr_bps: i64,
    global_admin: &[u8; 32],
    usdc_mint_pk: &[u8; 32],
    now_ts_s: i64,
) -> Result<(u64, u8, bool), ProgramError> {
    let clearing_id_check = MERIDIAN_CLEARING_PROGRAM_ID_BYTES;
    if crank.key() != global_admin {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    let (series_id, auth_bump, series_vault_key, series_margin_key, accrued_spread, carry_8h) = {
        let series = load_structured_ref::<StructuredNoteSeries>(series_acct, program_id)?;
        verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;
        verify_series_auth_pda(
            series_auth_acct,
            series.series_id,
            series.auth_bump,
            program_id,
        )?;
        if series.template_kind != TEMPLATE_MBASIS_SOL {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        if series.circuit_breaker_tripped != 0 {
            return Err(to_program_error(StructuredError::BreakerAlreadyTripped));
        }
        if series.status != SERIES_STATUS_ACTIVE {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }
        if series.last_funding_check_ts_s > 0
            && now_ts_s
                < series
                    .last_funding_check_ts_s
                    .saturating_add(MBASIS_FUNDING_CHECK_INTERVAL_S)
        {
            return Err(to_program_error(StructuredError::ObservationNotDue));
        }
        let (_active_basis, carry_8h) =
            compute_mbasis_carry_8h_micro(&series, funding_apr_bps, 750);
        (
            series.series_id,
            series.auth_bump,
            series.usdc_vault,
            series.margin_account,
            series.accrued_spread_usdc_micro,
            carry_8h,
        )
    };

    let (max_vault_cap, max_equity_cap) = if carry_8h > 0 {
        let (opt_margin, opt_vault, opt_payer_ata, opt_tok_prog) =
            if rest.len() >= 5 && rest[3].key() == &clearing_id_check {
                (Some(&rest[0]), Some(&rest[1]), rest.get(5), Some(&rest[4]))
            } else if rest.len() >= 3 {
                (None, Some(&rest[0]), Some(&rest[1]), Some(&rest[2]))
            } else if !rest.is_empty() {
                (None, Some(&rest[0]), None, None)
            } else {
                (None, None, None, None)
            };

        let vault_acct = opt_vault.ok_or(ProgramError::NotEnoughAccountKeys)?;
        if vault_acct.key() != &series_vault_key {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let (v_mint, v_owner) = read_spl_token_mint_and_owner(vault_acct)?;
        if &v_mint != usdc_mint_pk || &v_owner != series_auth_acct.key() {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }

        if let (Some(payer_ata), Some(tok_prog)) = (opt_payer_ata, opt_tok_prog) {
            if tok_prog.key() != &meridian_svm::cpi::SPL_TOKEN_PROGRAM_ID {
                return Err(ProgramError::IncorrectProgramId);
            }
            let (p_mint, p_owner) = read_spl_token_mint_and_owner(payer_ata)?;
            if &p_mint != usdc_mint_pk || &p_owner != crank.key() {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            require_writable(payer_ata)?;
            require_writable(vault_acct)?;
            let carry_u64 = u64::try_from(carry_8h)
                .map_err(|_| to_program_error(StructuredError::MathOverflow))?;
            spl_transfer_from_user(payer_ata, vault_acct, crank, tok_prog, carry_u64)?;
        }

        let vault_bal = read_token_balance(vault_acct)?.saturating_sub(accrued_spread);
        let eq_cap = if let Some(margin_acct) = opt_margin {
            if margin_acct.key() != &series_margin_key {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            let margin = meridian_svm::loader::load_account_ref::<
                meridian_core::state::MarginAccount,
            >(margin_acct, &clearing_id_check)?;
            let m_bal = if margin.usdc_balance_micro > 0 {
                margin.usdc_balance_micro as u128
            } else {
                0u128
            };
            Some(m_bal.saturating_add(vault_bal as u128))
        } else {
            None
        };
        (Some(vault_bal), eq_cap)
    } else {
        (None, None)
    };

    let mut series = load_structured_mut::<StructuredNoteSeries>(series_acct, program_id)?;
    let tripped = step_mbasis_funding_check_backed(
        &mut series,
        funding_apr_bps,
        750,
        250,
        150,
        now_ts_s,
        max_vault_cap,
        max_equity_cap,
    )
    .map_err(to_program_error)?;
    Ok((series_id, auth_bump, tripped))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn observe_action_autocall_or_range(
    program_id: &Pubkey,
    series_acct: &AccountInfo,
    series_auth_acct: &AccountInfo,
    rest: &[AccountInfo],
    lazer_ed25519_ix: u8,
    expected_storage_key: &[u8; 32],
    now_ts_s: i64,
) -> Result<(u64, u8, bool), ProgramError> {
    let mut series = load_structured_mut::<StructuredNoteSeries>(series_acct, program_id)?;
    verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;
    verify_series_auth_pda(
        series_auth_acct,
        series.series_id,
        series.auth_bump,
        program_id,
    )?;
    let [lazer_storage, sysvar_ix, ..] = rest else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(to_program_error(StructuredError::SeriesNotActive));
    }
    if now_ts_s < series.next_obs_ts_s {
        return Err(to_program_error(StructuredError::ObservationNotDue));
    }
    let batch = verify_lazer_oracle_batch(
        sysvar_ix,
        lazer_storage,
        lazer_ed25519_ix,
        expected_storage_key,
        now_ts_s,
    )?;
    // `[R2-P1-4]`: Reject pre-boundary oracle timestamps (cannot settle boundary using earlier price).
    let feed_ts_s = i64::try_from(batch.timestamp_us / 1_000_000)
        .map_err(|_| to_program_error(StructuredError::InvalidOracleAttestation))?;
    if (series.next_obs_ts_s > 0 && feed_ts_s < series.next_obs_ts_s)
        || (series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s && feed_ts_s < series.expiry_ts_s)
    {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let feed = batch.find_by_id(series.pyth_lazer_feed_id)?;
    if feed.price_micro_usdc == 0 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let is_anomaly = feed.conf_bps > 250;
    let is_ema_fallback_due = is_anomaly
        && series.obs_defer_start_ts_s != 0
        && now_ts_s.saturating_sub(series.obs_defer_start_ts_s) >= MAX_OBS_DEFER_S;
    // `[R2-P1-1]`: Require authentic `LAZER_PROP_EMA_PRICE` on `[T1-D]` 1,800s anomaly EMA fallback!
    if is_ema_fallback_due && feed.ema_price_micro_usdc == 0 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }

    if series.template_kind == TEMPLATE_RANGE_ACCRUAL {
        if series.barrier_ki_micro == 0 || series.strike_price_micro <= series.barrier_ki_micro {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        if is_anomaly {
            if series.obs_defer_start_ts_s == 0 {
                series.obs_defer_start_ts_s = now_ts_s;
                return Ok((series.series_id, series.auth_bump, false));
            }
            if now_ts_s.saturating_sub(series.obs_defer_start_ts_s) < MAX_OBS_DEFER_S {
                return Ok((series.series_id, series.auth_bump, false));
            }
        }
        series.obs_defer_start_ts_s = 0;

        let obs_price = if is_anomaly {
            feed.ema_price_micro_usdc
        } else {
            feed.price_micro_usdc
        };
        let in_range =
            obs_price >= series.barrier_ki_micro && obs_price <= series.strike_price_micro;
        let new_hits = if in_range {
            series.coupons_paid_count.saturating_add(1)
        } else {
            series.coupons_paid_count
        };
        let total_obs = series.obs_count.max(2);
        // `[P1-2 / R2-P1-3]`: Fixed observation cadence `period_s` (eliminating 29-second
        // compression!). At/after maturity, force immediate final settlement.
        let is_final = series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s;
        if !is_final {
            let full_tenor_s = if series.leg_count > 0 && series.legs[0].tau_days_e4 > 0 {
                mul_div_u128_floor(series.legs[0].tau_days_e4 as u128, 86_400, 10_000)
                    .min(i64::MAX as u128) as i64
            } else {
                series.expiry_ts_s.saturating_sub(series.next_obs_ts_s).max(1)
            };
            let period_s =
                (div_u128_floor(full_tenor_s.max(1) as u128, total_obs as u128) as i64).max(1);
            let elapsed_since_due = now_ts_s.saturating_sub(series.next_obs_ts_s).max(0) as u128;
            let missed = div_u128_floor(elapsed_since_due, period_s as u128)
                .min(total_obs as u128) as u8;
            let advanced_idx = series
                .obs_index
                .saturating_add(1)
                .saturating_add(missed)
                .min(total_obs.saturating_sub(1));

            series.coupons_paid_count = new_hits;
            series.obs_index = advanced_idx;
            if series.obs_index.saturating_add(1) >= total_obs {
                series.next_obs_ts_s = series.expiry_ts_s;
            } else {
                let advance_s = (1i64.saturating_add(missed as i64)).saturating_mul(period_s);
                series.next_obs_ts_s = series
                    .next_obs_ts_s
                    .saturating_add(advance_s)
                    .min(series.expiry_ts_s);
            }
            return Ok((series.series_id, series.auth_bump, false));
        }
        let _payout = settle_template_at_maturity(&mut series, obs_price, 0, new_hits, now_ts_s)
            .map_err(to_program_error)?;
        return Ok((
            series.series_id,
            series.auth_bump,
            series.status != SERIES_STATUS_ACTIVE,
        ));
    }

    let ema_for_step = if is_ema_fallback_due || feed.ema_price_micro_usdc > 0 {
        feed.ema_price_micro_usdc
    } else {
        feed.price_micro_usdc
    };
    let initial_spot_micro = resolve_series_initial_spot_micro(&series);
    let status = observe_autocall_step(
        &mut series,
        feed.price_micro_usdc,
        ema_for_step,
        initial_spot_micro,
        is_anomaly,
        now_ts_s,
    )
    .map_err(to_program_error)?;
    let settled = status != SERIES_STATUS_ACTIVE;
    Ok((series.series_id, series.auth_bump, settled))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn observe_action_shark_fin_ko(
    program_id: &Pubkey,
    series_acct: &AccountInfo,
    series_auth_acct: &AccountInfo,
    rest: &[AccountInfo],
    lazer_ed25519_ix: u8,
    expected_storage_key: &[u8; 32],
    now_ts_s: i64,
) -> Result<(u64, u8, bool), ProgramError> {
    let mut series = load_structured_mut::<StructuredNoteSeries>(series_acct, program_id)?;
    verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;
    verify_series_auth_pda(
        series_auth_acct,
        series.series_id,
        series.auth_bump,
        program_id,
    )?;
    let [lazer_storage, sysvar_ix, ..] = rest else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let batch = verify_lazer_oracle_batch(
        sysvar_ix,
        lazer_storage,
        lazer_ed25519_ix,
        expected_storage_key,
        now_ts_s,
    )?;
    let feed_ts_s = i64::try_from(batch.timestamp_us / 1_000_000)
        .map_err(|_| to_program_error(StructuredError::InvalidOracleAttestation))?;
    if series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s && feed_ts_s < series.expiry_ts_s {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let feed = batch.find_by_id(series.pyth_lazer_feed_id)?;
    // `[R2-P1-1]`: Shark-Fin KO MUST verify authentic `LAZER_PROP_EMA_PRICE` (`> 0`).
    if feed.price_micro_usdc == 0 || feed.ema_price_micro_usdc == 0 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let is_anomaly = feed.conf_bps > 250;
    let status = observe_shark_fin_knock_out(
        &mut series,
        feed.price_micro_usdc,
        feed.ema_price_micro_usdc,
        is_anomaly,
        now_ts_s,
    )
    .map_err(to_program_error)?;
    Ok((
        series.series_id,
        series.auth_bump,
        status != SERIES_STATUS_ACTIVE,
    ))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn observe_action_cln_dcr(
    program_id: &Pubkey,
    series_acct: &AccountInfo,
    series_auth_acct: &AccountInfo,
    global_acct: &AccountInfo,
    rest: &[AccountInfo],
    ed25519_ix: u8,
    now_ts_s: i64,
) -> Result<(u64, u8, bool), ProgramError> {
    let mut series = load_structured_mut::<StructuredNoteSeries>(series_acct, program_id)?;
    verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;
    verify_series_auth_pda(
        series_auth_acct,
        series.series_id,
        series.auth_bump,
        program_id,
    )?;
    if series.template_kind != TEMPLATE_CLN {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(to_program_error(StructuredError::SeriesNotActive));
    }

    let recovery_rate_bps = if series.leg_count >= 2
        && (series.legs[1].flags & LEG_FLAG_IS_DCR_CREDIT) != 0
    {
        unpack_cln_credit_params(series.legs[1].strike_micro).1
    } else if series.barrier_ki_micro > 0 && series.barrier_ki_micro < 10_000 {
        series.barrier_ki_micro as u16
    } else {
        DEFAULT_CLN_RECOVERY_BPS
    };

    let status = if ed25519_ix != NO_ED25519_IX {
        let sysvar_ix = if rest
            .first()
            .is_some_and(|a| a.key() == &SYSVAR_INSTRUCTIONS_ID)
        {
            &rest[0]
        } else if rest
            .get(1)
            .is_some_and(|a| a.key() == &SYSVAR_INSTRUCTIONS_ID)
        {
            &rest[1]
        } else if rest.is_empty() {
            return Err(ProgramError::NotEnoughAccountKeys);
        } else {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        };

        let (tee_signers, tee_quorum) = {
            let global =
                load_verified_global_ref(global_acct, &MERIDIAN_CLEARING_PROGRAM_ID_BYTES)?;
            (global.tee_enclave_signers, global.tee_quorum_threshold)
        };
        let (verified_count, event_ts_s, default_flag) = verify_cln_dcr_ed25519(
            sysvar_ix,
            ed25519_ix,
            &tee_signers,
            tee_quorum,
            program_id,
            series_acct.key(),
            now_ts_s,
        )?;
        // `[P1-3]`: Enforce 1h freshness and forbid pre-expiry no-default heartbeat replay.
        if now_ts_s.saturating_sub(event_ts_s) > 3_600 {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        if default_flag == 0 && series.expiry_ts_s > 0 && event_ts_s < series.expiry_ts_s {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        observe_cln_dcr_event(
            &mut series,
            verified_count,
            default_flag != 0,
            recovery_rate_bps,
            now_ts_s,
        )
        .map_err(to_program_error)?
    } else {
        // Permissionless 14-day emergency-void fallback (strictly validated by core).
        observe_cln_dcr_event(&mut series, 0, false, 0, now_ts_s).map_err(to_program_error)?
    };

    Ok((
        series.series_id,
        series.auth_bump,
        status != SERIES_STATUS_ACTIVE,
    ))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn observe_action_maturity_settle(
    program_id: &Pubkey,
    crank: &AccountInfo,
    series_acct: &AccountInfo,
    series_auth_acct: &AccountInfo,
    rest: &[AccountInfo],
    lazer_ed25519_ix: u8,
    global_admin: &[u8; 32],
    expected_storage_key: &[u8; 32],
    now_ts_s: i64,
) -> Result<(u64, u8, bool), ProgramError> {
    let mut series = load_structured_mut::<StructuredNoteSeries>(series_acct, program_id)?;
    verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;
    verify_series_auth_pda(
        series_auth_acct,
        series.series_id,
        series.auth_bump,
        program_id,
    )?;
    if !is_valid_template_kind(series.template_kind) || series.template_kind == TEMPLATE_CLN {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(to_program_error(StructuredError::SeriesNotActive));
    }
    if series.template_kind == TEMPLATE_MBASIS_SOL && crank.key() != global_admin {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    if series.template_kind == TEMPLATE_ETN
        && !(series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s)
        && crank.key() != global_admin
    {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    if series.series_type == SERIES_TYPE_FIXED {
        if series.expiry_ts_s <= 0 || now_ts_s < series.expiry_ts_s {
            return Err(to_program_error(StructuredError::ObservationNotDue));
        }
    } else if series.expiry_ts_s > 0 && now_ts_s < series.expiry_ts_s {
        return Err(to_program_error(StructuredError::ObservationNotDue));
    }

    let [lazer_storage, sysvar_ix, ..] = rest else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let batch = verify_lazer_oracle_batch(
        sysvar_ix,
        lazer_storage,
        lazer_ed25519_ix,
        expected_storage_key,
        now_ts_s,
    )?;
    let feed_ts_s = i64::try_from(batch.timestamp_us / 1_000_000)
        .map_err(|_| to_program_error(StructuredError::InvalidOracleAttestation))?;
    if series.expiry_ts_s > 0 && feed_ts_s < series.expiry_ts_s {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let feed = batch.find_by_id(series.pyth_lazer_feed_id)?;
    if feed.price_micro_usdc == 0 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    // `[R2-P1-1 / R2-P1-4]`: Shark-Fin maturity settlement MUST use authentic `LAZER_PROP_EMA_PRICE`
    // (matching `action == 2` 100% deterministically!).
    if series.template_kind == TEMPLATE_SHARK_FIN && feed.ema_price_micro_usdc == 0 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }

    // `[T1-D / R2-P1-1]`: Enforce 1,800s anomaly deferral cap with authentic 300s EMA fallback at maturity.
    let is_anomaly = feed.conf_bps > 250;
    let final_spot_micro = if is_anomaly {
        if series.obs_defer_start_ts_s == 0 {
            series.obs_defer_start_ts_s = now_ts_s;
            return Ok((series.series_id, series.auth_bump, false));
        }
        if now_ts_s.saturating_sub(series.obs_defer_start_ts_s) < MAX_OBS_DEFER_S {
            return Ok((series.series_id, series.auth_bump, false));
        }
        if feed.ema_price_micro_usdc == 0 {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        feed.ema_price_micro_usdc
    } else if series.template_kind == TEMPLATE_SHARK_FIN {
        feed.ema_price_micro_usdc
    } else {
        feed.price_micro_usdc
    };
    series.obs_defer_start_ts_s = 0;

    let initial_spot_micro = resolve_series_initial_spot_micro(&series);
    let in_range_obs_hits = if series.template_kind == TEMPLATE_RANGE_ACCRUAL {
        let total_obs = series.obs_count.max(1);
        let mut hits = series.coupons_paid_count;
        if series.obs_index < total_obs
            && final_spot_micro >= series.barrier_ki_micro
            && final_spot_micro <= series.strike_price_micro
        {
            hits = hits.saturating_add(1);
        }
        hits.min(total_obs)
    } else {
        0
    };
    let _payout = settle_template_at_maturity(
        &mut series,
        final_spot_micro,
        initial_spot_micro,
        in_range_obs_hits,
        now_ts_s,
    )
    .map_err(to_program_error)?;
    Ok((
        series.series_id,
        series.auth_bump,
        series.status != SERIES_STATUS_ACTIVE,
    ))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn maybe_unwind_settled_series_margin(
    program_id: &Pubkey,
    series_auth_acct: &AccountInfo,
    global_acct: &AccountInfo,
    unwind_accounts: &[AccountInfo],
    series_id: u64,
    auth_bump: u8,
    expected_margin_key: &[u8; 32],
    expected_vault_key: &[u8; 32],
    expected_ins_vault_key: &[u8; 32],
) -> ProgramResult {
    let clearing_id_check = MERIDIAN_CLEARING_PROGRAM_ID_BYTES;
    if let [margin_acct, vault_acct, ins_vault, clearing_prog, token_prog, ..] = unwind_accounts {
        if clearing_prog.key() != &clearing_id_check {
            return Err(ProgramError::IncorrectProgramId);
        }
        // `[P0-1]`: Strictly pin unwind margin, series USDC vault, insurance vault, and vault owner.
        if margin_acct.key() != expected_margin_key
            || vault_acct.key() != expected_vault_key
            || ins_vault.key() != expected_ins_vault_key
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if read_spl_token_mint_and_owner(vault_acct)?.1 != *series_auth_acct.key() {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let withdrawable = {
            let margin = meridian_svm::loader::load_account_ref::<
                meridian_core::state::MarginAccount,
            >(margin_acct, clearing_prog.key())?;
            if margin.usdc_balance_micro > 0 {
                margin.usdc_balance_micro as u64
            } else {
                0
            }
        };
        if withdrawable > 0 {
            cpi_clearing_deposit_or_withdraw_margin(
                program_id,
                clearing_prog,
                series_auth_acct,
                global_acct,
                margin_acct,
                vault_acct,
                ins_vault,
                token_prog,
                None,
                series_id,
                auth_bump,
                false,
                withdrawable,
            )?;
        }
    }
    Ok(())
}

/// Opcode `0x83`: `ObserveAutocallOrBreaker`
/// Accounts:
/// `0: crank[S]`, `1: series_pda[W]`, `2: series_auth_pda[R]`, `3: global_config[R]`,
/// - `action == 0` (Autocall / Range Accrual obs): `4: lazer_storage[R]`, `5: sysvar_ix[R]`
/// - `action == 1` (mBASIS-SOL 16h funding breaker): optional vault/payer/unwind accounts
/// - `action == 2` (Shark-Fin Knock-Out obs): `4: lazer_storage[R]`, `5: sysvar_ix[R]`
/// - `action == 3` (CLN 3-of-5 TEE DCR or 14d emergency-void): `sysvar_ix[R]` at idx 4 or 5 when `lazer_ed25519_ix != 0xFF`
/// - `action == 4` (Maturity Settlement, all 14 templates): `4: lazer_storage[R]`, `5: sysvar_ix[R]`
///
/// Optional trailing 5 accounts for margin unwind (`series_margin_pda[W]`, `series_usdc_vault[W]`,
/// `insurance_vault[W]`, `clearing_program[R]`, `token_program[R]`).
#[inline(never)]
pub fn process_observe_autocall_or_breaker(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [crank, series_acct, series_auth_acct, global_acct, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(crank)?;
    require_writable(series_acct)?;

    let args: ObserveArgs = decode_packed_structured(payload)?;

    let clearing_id_check = MERIDIAN_CLEARING_PROGRAM_ID_BYTES;
    let unwind_accounts = match args.action {
        OBSERVE_ACTION_MBASIS_BREAKER => {
            if rest.len() >= 5 {
                &rest[..5]
            } else {
                &[][..]
            }
        }
        OBSERVE_ACTION_CLN_DCR => {
            if args.lazer_ed25519_ix == NO_ED25519_IX {
                if rest.len() >= 5 && rest[3].key() == &clearing_id_check {
                    &rest[..5]
                } else if rest.len() >= 7 && rest[5].key() == &clearing_id_check {
                    &rest[2..]
                } else {
                    &[][..]
                }
            } else if rest
                .first()
                .is_some_and(|a| a.key() == &SYSVAR_INSTRUCTIONS_ID)
            {
                if rest.len() >= 6 {
                    &rest[1..]
                } else {
                    &[][..]
                }
            } else if rest.len() >= 7 {
                &rest[2..]
            } else {
                &[][..]
            }
        }
        _ => {
            if rest.len() >= 7 {
                &rest[2..]
            } else {
                &[][..]
            }
        }
    };

    let (
        global_admin,
        usdc_mint_pk,
        expected_storage_key,
        expected_ins_vault_key,
        fallback_ts,
    ) = {
        let global = load_verified_global_ref(global_acct, &clearing_id_check)?;
        (
            global.admin_authority,
            global.usdc_mint,
            global.pyth_lazer_storage,
            global.insurance_vault,
            global.last_oracle_sync_ts_s.max(1_700_000_000),
        )
    };
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    let (series_id, auth_bump, tripped_or_settled) = match args.action {
        OBSERVE_ACTION_AUTOCALL => observe_action_autocall_or_range(
            program_id,
            series_acct,
            series_auth_acct,
            rest,
            args.lazer_ed25519_ix,
            &expected_storage_key,
            now_ts_s,
        )?,
        OBSERVE_ACTION_MBASIS_BREAKER => observe_action_mbasis_breaker(
            program_id,
            crank,
            series_acct,
            series_auth_acct,
            rest,
            args.funding_apr_bps,
            &global_admin,
            &usdc_mint_pk,
            now_ts_s,
        )?,
        OBSERVE_ACTION_SHARK_FIN_KO => observe_action_shark_fin_ko(
            program_id,
            series_acct,
            series_auth_acct,
            rest,
            args.lazer_ed25519_ix,
            &expected_storage_key,
            now_ts_s,
        )?,
        OBSERVE_ACTION_CLN_DCR => observe_action_cln_dcr(
            program_id,
            series_acct,
            series_auth_acct,
            global_acct,
            rest,
            args.lazer_ed25519_ix,
            now_ts_s,
        )?,
        OBSERVE_ACTION_MATURITY_SETTLE => observe_action_maturity_settle(
            program_id,
            crank,
            series_acct,
            series_auth_acct,
            rest,
            args.lazer_ed25519_ix,
            &global_admin,
            &expected_storage_key,
            now_ts_s,
        )?,
        _ => return Err(to_program_error(StructuredError::InvalidOpcode)),
    };

    if tripped_or_settled {
        let (expected_margin_key, expected_vault_key) = {
            let series = load_structured_ref::<StructuredNoteSeries>(series_acct, program_id)?;
            (series.margin_account, series.usdc_vault)
        };
        maybe_unwind_settled_series_margin(
            program_id,
            series_auth_acct,
            global_acct,
            unwind_accounts,
            series_id,
            auth_bump,
            &expected_margin_key,
            &expected_vault_key,
            &expected_ins_vault_key,
        )?;
    }

    Ok(())
}

/// Opcode `0x84`: `RequestNoteExitNotice`
/// Accounts: `0: owner[S]`, `1: series_pda[R]`, `2: note_receipt_pda[W]`, `3: user_receipt_ata[R]`
#[inline(never)]
pub fn process_request_note_exit_notice(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [owner, series_acct, note_receipt_acct, user_receipt_ata, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(owner)?;
    require_writable(note_receipt_acct)?;

    let args: ExitNoticeArgs = decode_packed_structured(payload)?;
    let series = load_structured_ref::<StructuredNoteSeries>(series_acct, program_id)?;
    verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;

    let mut receipt = load_structured_mut::<NoteReceiptAccount>(note_receipt_acct, program_id)?;
    verify_note_receipt_pda(
        note_receipt_acct,
        series_acct.key(),
        owner.key(),
        receipt.bump,
        program_id,
    )?;
    if &receipt.owner != owner.key() || &receipt.series != series_acct.key() {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(user_receipt_ata)?;
    if ata_mint != series.receipt_mint || &ata_owner != owner.key() {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    let spl_bal = read_token_balance(user_receipt_ata)?;
    if spl_bal < args.shares {
        return Err(to_program_error(StructuredError::InsufficientShares));
    }
    let now_ts_s = read_clock_unix_timestamp(series.last_funding_check_ts_s.max(1_700_000_000));
    request_exit_notice(&series, &mut receipt, args.shares, now_ts_s).map_err(to_program_error)?;
    Ok(())
}

#[inline(always)]
const fn is_downside_exposed_fixed_template(template_kind: u8) -> bool {
    matches!(
        template_kind,
        TEMPLATE_SOL_AUTOCALLABLE
            | TEMPLATE_SOL_COVERED_CALL
            | TEMPLATE_REVERSE_CONVERTIBLE
            | TEMPLATE_DCI
            | TEMPLATE_LEVERAGED_BOOSTER
            | TEMPLATE_DELTA_NEUTRAL_YIELD
    )
}

#[inline(never)]
fn refresh_active_etn_nav_from_lazer(
    series: &mut StructuredNoteSeries,
    rest: &[AccountInfo],
    lazer_ed25519_ix: u8,
    expected_storage_key: &[u8; 32],
    now_ts_s: i64,
) -> ProgramResult {
    if lazer_ed25519_ix == NO_ED25519_IX {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let [lazer_storage, sysvar_ix, ..] = rest else {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    };
    let batch = verify_lazer_oracle_batch(
        sysvar_ix,
        lazer_storage,
        lazer_ed25519_ix,
        expected_storage_key,
        now_ts_s,
    )?;
    // `[R2-P0-3 / R3-P0-2]`: Enforce monotonic oracle timestamp and tight 2s staleness / 1s future skew on active ETN!
    let feed_ts_s = i64::try_from(batch.timestamp_us / 1_000_000)
        .map_err(|_| to_program_error(StructuredError::InvalidOracleAttestation))?;
    if feed_ts_s < series.last_funding_check_ts_s
        || now_ts_s.saturating_sub(feed_ts_s) > MAX_ETN_MTM_STALENESS_S
        || feed_ts_s > now_ts_s.saturating_add(MAX_ETN_MTM_FUTURE_SKEW_S)
    {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let feed = batch.find_by_id(series.pyth_lazer_feed_id)?;
    if feed.price_micro_usdc == 0 || feed.conf_bps > 250 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let initial_spot_micro = resolve_series_initial_spot_micro(series);
    let is_squared =
        series.leg_count >= 2 && series.legs[1].market_id == ETN_DEFAULT_EQUATION_MARKET_ID;
    series.nav_per_share_micro =
        compute_etn_mtm_nav_micro(initial_spot_micro, feed.price_micro_usdc, is_squared)
            .map_err(to_program_error)?;
    series.last_funding_check_ts_s = feed_ts_s;
    Ok(())
}

#[inline(never)]
fn cap_active_fixed_exit_nav_from_lazer(
    series: &StructuredNoteSeries,
    rest: &[AccountInfo],
    lazer_ed25519_ix: u8,
    expected_storage_key: &[u8; 32],
    now_ts_s: i64,
) -> Result<u64, ProgramError> {
    if lazer_ed25519_ix == NO_ED25519_IX {
        if is_downside_exposed_fixed_template(series.template_kind) {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        return Ok(series.nav_per_share_micro.min(PAR_NAV_MICRO));
    }
    let [lazer_storage, sysvar_ix, ..] = rest else {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    };
    let batch = verify_lazer_oracle_batch(
        sysvar_ix,
        lazer_storage,
        lazer_ed25519_ix,
        expected_storage_key,
        now_ts_s,
    )?;
    let feed_ts_s = i64::try_from(batch.timestamp_us / 1_000_000)
        .map_err(|_| to_program_error(StructuredError::InvalidOracleAttestation))?;
    if now_ts_s.saturating_sub(feed_ts_s) > MAX_LIVE_MTM_STALENESS_S
        || feed_ts_s > now_ts_s.saturating_add(MAX_LIVE_MTM_FUTURE_SKEW_S)
    {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let feed = batch.find_by_id(series.pyth_lazer_feed_id)?;
    if feed.price_micro_usdc == 0 || feed.conf_bps > 250 {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let init_spot = resolve_series_initial_spot_micro(series);
    let (conservative_exit_nav, _) = compute_fixed_series_mtm_bounds_micro(
        series,
        feed.price_micro_usdc,
        init_spot,
        now_ts_s,
    )
    .map_err(to_program_error)?;
    Ok(series.nav_per_share_micro.min(conservative_exit_nav))
}

#[derive(Copy, Clone)]
struct RedeemSeriesMeta {
    series_id: u64,
    auth_bump: u8,
    series_risk_group_id: u8,
    series_is_pool_bound: bool,
    series_is_cap_tracked: bool,
    series_total_shares_after: u64,
    principal_released_micro: u64,
    net_payout_micro: u64,
    post_reserve_buffer: u64,
    accrued_spread: u64,
    is_terminal: bool,
    receipt_bound_pool_id: u16,
    receipt_bound_pool_flags: u8,
}

#[inline(never)]
fn release_series_pool_cap_on_redeem(
    program_id: &Pubkey,
    series_key: &Pubkey,
    meta: RedeemSeriesMeta,
    global_admin: &[u8; 32],
    rest: &[AccountInfo],
) -> ProgramResult {
    if meta.series_is_cap_tracked {
        let (expected_binding_key, expected_binding_bump) =
            derive_series_pool_binding_pda(series_key, program_id)?;
        let binding_acct = rest
            .iter()
            .find(|a| {
                a.key() == &expected_binding_key
                    && a.is_writable()
                    && a.is_owned_by(program_id)
                    && a.data_len() == SERIES_POOL_BINDING_SIZE
            })
            .ok_or_else(|| to_program_error(StructuredError::InvalidTemplateConfig))?;
        let mut binding = load_structured_mut::<SeriesPoolBinding>(binding_acct, program_id)?;
        if binding.series_id != meta.series_id
            || binding.bump != expected_binding_bump
            || (binding.flags & RECEIPT_POOL_FLAG_BOUND) == 0
        {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }

        let mut pool_acct_opt: Option<&AccountInfo> = None;
        for cand in rest {
            if cand.is_owned_by(program_id)
                && cand.is_writable()
                && cand.data_len() == OP_AMM_POOL_STATE_SIZE
            {
                let is_pool_disc = {
                    let d = cand.try_borrow_data()?;
                    d.get(0..8) == Some(DISC_OP_AMM_POOL_STATE.to_le_bytes().as_slice())
                };
                if is_pool_disc {
                    pool_acct_opt = Some(cand);
                    break;
                }
            }
        }
        let pool_acct = pool_acct_opt
            .ok_or_else(|| to_program_error(StructuredError::InvalidTemplateConfig))?;
        let mut pool = load_structured_mut::<OpAmmPoolState>(pool_acct, program_id)?;
        verify_op_amm_pool_pda(pool_acct, pool.pool_id, pool.bump, program_id)?;
        if &pool.authority != global_admin {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if pool.risk_group_id != meta.series_risk_group_id || pool.pool_id != binding.bound_pool_id
        {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }

        let release_micro = if meta.series_total_shares_after == 0 {
            binding.active_principal_micro
        } else {
            meta.principal_released_micro
                .min(binding.active_principal_micro)
        };
        binding.active_principal_micro = binding
            .active_principal_micro
            .saturating_sub(release_micro);
        pool.active_underwritten_principal_micro = pool
            .active_underwritten_principal_micro
            .saturating_sub(release_micro);
        return Ok(());
    }

    // `!series_is_cap_tracked`: NEVER decrement any `OpAmmPoolState::active_underwritten_principal_micro`.
    // Still validate cross-pool consistency if an unbound primary minter passed a writable pool account.
    if !meta.series_is_pool_bound && (meta.receipt_bound_pool_flags & RECEIPT_POOL_FLAG_BOUND) != 0
    {
        for cand in rest {
            if cand.is_owned_by(program_id)
                && cand.is_writable()
                && cand.data_len() == OP_AMM_POOL_STATE_SIZE
            {
                let is_pool_disc = {
                    let d = cand.try_borrow_data()?;
                    d.get(0..8) == Some(DISC_OP_AMM_POOL_STATE.to_le_bytes().as_slice())
                };
                if !is_pool_disc {
                    continue;
                }
                let pool = load_structured_ref::<OpAmmPoolState>(cand, program_id)?;
                verify_op_amm_pool_pda(cand, pool.pool_id, pool.bump, program_id)?;
                if &pool.authority != global_admin {
                    return Err(to_program_error(StructuredError::UnauthorizedCaller));
                }
                if pool.risk_group_id != meta.series_risk_group_id
                    || pool.pool_id != meta.receipt_bound_pool_id
                {
                    return Err(to_program_error(StructuredError::InvalidTemplateConfig));
                }
                break;
            }
        }
    }

    Ok(())
}

/// Opcode `0x85`: `RedeemStructuredNote`
/// Accounts:
/// `0: user[S,W]`, `1: user_usdc_ata[W]`, `2: user_receipt_ata[W]`, `3: note_receipt_pda[W]` (canonical PDA; uninitialized `0 B` SystemProgram-owned for secondary SPL holders),
/// `4: series_pda[W]`, `5: series_auth_pda[R]`, `6: receipt_mint[W]`, `7: series_usdc_vault[W]`,
/// `8: series_margin_pda[W]`, `9: global_config[W]`, `10: insurance_vault[W]`,
/// `11: clearing_program[R]`, `12: token_program[R]`,
/// optional `13: lazer_storage[R]`, `14: sysvar_ix[R]` (required for active `TEMPLATE_ETN` and downside-exposed active fixed series)
#[inline(never)]
pub fn process_redeem_structured_note(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [user, user_usdc_ata, user_receipt_ata, note_receipt_acct, series_acct, series_auth_acct, receipt_mint, series_usdc_vault, series_margin_acct, global_acct, insurance_vault, clearing_prog, token_prog, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(user)?;
    require_writable(user_usdc_ata)?;
    require_writable(user_receipt_ata)?;
    require_writable(series_acct)?;
    require_writable(receipt_mint)?;
    require_writable(series_usdc_vault)?;
    require_writable(series_margin_acct)?;
    require_writable(global_acct)?;
    require_writable(insurance_vault)?;

    let args: RedeemNoteArgs = decode_packed_structured(payload)?;
    if clearing_prog.key() != &meridian_svm::ID {
        return Err(ProgramError::IncorrectProgramId);
    }

    let (global_admin, expected_storage_key, expected_ins_vault_key, fallback_ts) = {
        let global = load_verified_global_ref(global_acct, clearing_prog.key())?;
        (
            global.admin_authority,
            global.pyth_lazer_storage,
            global.insurance_vault,
            global.last_oracle_sync_ts_s.max(1_700_000_000),
        )
    };
    if insurance_vault.key() != &expected_ins_vault_key {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    // `[P1-1]`: Enforce canonical `NoteReceiptAccount` PDA unconditionally (NEVER accept SystemProgram placeholder).
    let _receipt_bump = verify_structured_pda_find(
        note_receipt_acct.key(),
        &[
            SEED_NOTE_RECEIPT,
            series_acct.key().as_slice(),
            user.key().as_slice(),
        ],
        program_id,
    )?;
    let has_user_receipt = if note_receipt_acct.data_len() == 0
        && note_receipt_acct.is_owned_by(&SYSTEM_PROGRAM_ID)
    {
        false
    } else if note_receipt_acct.is_owned_by(program_id)
        && note_receipt_acct.data_len() == NOTE_RECEIPT_ACCOUNT_SIZE
    {
        let d = note_receipt_acct.try_borrow_data()?;
        if d.get(0..8) != Some(DISC_NOTE_RECEIPT_ACCOUNT.to_le_bytes().as_slice()) {
            return Err(to_program_error(StructuredError::InvalidDiscriminator));
        }
        true
    } else {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    };

    let redeem_meta = {
        let mut series = load_structured_mut::<StructuredNoteSeries>(series_acct, program_id)?;
        verify_series_pda(series_acct, series.series_id, series.bump, program_id)?;
        verify_series_auth_pda(
            series_auth_acct,
            series.series_id,
            series.auth_bump,
            program_id,
        )?;
        if receipt_mint.key() != &series.receipt_mint
            || series_usdc_vault.key() != &series.usdc_vault
            || series_margin_acct.key() != &series.margin_account
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let is_terminal = is_terminal_series_status(series.status);
        if series.status != SERIES_STATUS_ACTIVE && !is_terminal {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }

        // `[R2-P0-4]`: Reject active CLN, post-expiry, and post-autocall-boundary redemptions up-front.
        if !is_terminal
            && (series.template_kind == TEMPLATE_CLN
                || (series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s)
                || (series.template_kind == TEMPLATE_SOL_AUTOCALLABLE
                    && series.next_obs_ts_s > 0
                    && now_ts_s >= series.next_obs_ts_s))
        {
            return Err(to_program_error(StructuredError::SeriesNotActive));
        }

        // `[R2-P1-2 / R2-P2-2]`: Verify user SPL receipt ATA and snapshot balance BEFORE burn.
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(user_receipt_ata)?;
        if ata_mint != series.receipt_mint || &ata_owner != user.key() {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let spl_balance_before_burn = read_token_balance(user_receipt_ata)?;
        if args.shares == 0 || spl_balance_before_burn < args.shares {
            return Err(to_program_error(StructuredError::InsufficientShares));
        }

        // `[R2-P0-3 / R4-P1-2]`: Block same-timestamp primary-wallet mint-and-redeem loops on active
        // `TEMPLATE_ETN` unconditionally; cross-wallet same-timestamp arbitrage is checked post-MTM
        // so `$0.000002` dust mints cannot grief honest exits during drawdowns!
        if !is_terminal && series.template_kind == TEMPLATE_ETN && has_user_receipt {
            let receipt_ref =
                load_structured_ref::<NoteReceiptAccount>(note_receipt_acct, program_id)?;
            if now_ts_s <= receipt_ref.minted_ts_s {
                return Err(to_program_error(StructuredError::InsufficientNoticePeriod));
            }
        }

        let prev_nav = series.nav_per_share_micro;

        // `[P0-6 / R2-P0-2 / R2-P0-3]`: Mark active `TEMPLATE_ETN` NAV live and cap active
        // `SERIES_TYPE_FIXED` early-exit NAV at conservative MTM from a fresh Pyth Lazer feed!
        if !is_terminal {
            if series.template_kind == TEMPLATE_ETN {
                refresh_active_etn_nav_from_lazer(
                    &mut series,
                    rest,
                    args.lazer_ed25519_ix,
                    &expected_storage_key,
                    now_ts_s,
                )?;
                if now_ts_s <= series.next_obs_ts_s
                    && series.barrier_ki_micro > 0
                    && series.nav_per_share_micro > series.barrier_ki_micro
                {
                    return Err(to_program_error(StructuredError::InsufficientNoticePeriod));
                }
            } else if series.series_type == SERIES_TYPE_FIXED {
                let capped_nav = cap_active_fixed_exit_nav_from_lazer(
                    &series,
                    rest,
                    args.lazer_ed25519_ix,
                    &expected_storage_key,
                    now_ts_s,
                )?;
                series.nav_per_share_micro = capped_nav;
            }
        }

        // `[R2-P0-2]`: Backed-equity pro-rata solvency cap on BOTH active AND terminal redemptions
        // (prevents bank-run drain on underfunded vaults across ETN, mBASIS-SOL, and fixed series).
        if series.total_shares_minted > 0 {
            let vault_bal = read_token_balance(series_usdc_vault)?;
            let margin_usdc_avail = {
                let margin = meridian_svm::loader::load_account_ref::<
                    meridian_core::state::MarginAccount,
                >(series_margin_acct, clearing_prog.key())?;
                if margin.usdc_balance_micro > 0 {
                    margin.usdc_balance_micro as u64
                } else {
                    0u64
                }
            };
            let backed_usdc = (vault_bal.saturating_sub(series.accrued_spread_usdc_micro) as u128)
                .saturating_add(margin_usdc_avail as u128);
            let max_backed_per_share_u128 = mul_div_u128_floor(
                backed_usdc,
                PAR_NAV_MICRO as u128,
                series.total_shares_minted as u128,
            );
            let max_backed_per_share =
                u64::try_from(max_backed_per_share_u128).unwrap_or(u64::MAX);
            let target_nav = if is_terminal {
                series.settled_payout_per_share_micro
            } else {
                series.nav_per_share_micro
            };
            series.nav_per_share_micro = target_nav.min(max_backed_per_share);
        }

        let pre_principal_micro = series.total_principal_usdc_micro;
        let (outcome, receipt_bound_pool_id, receipt_bound_pool_flags) = if has_user_receipt {
            let mut receipt =
                load_structured_mut::<NoteReceiptAccount>(note_receipt_acct, program_id)?;
            verify_note_receipt_pda(
                note_receipt_acct,
                series_acct.key(),
                user.key(),
                receipt.bump,
                program_id,
            )?;
            if &receipt.owner != user.key() || &receipt.series != series_acct.key() {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            let bound_pool_id = receipt.bound_pool_id;
            let bound_pool_flags = receipt.bound_pool_flags;
            let outcome = compute_and_apply_redemption_with_spl_bal(
                &mut series,
                Some(&mut receipt),
                args.shares,
                spl_balance_before_burn,
                args.instant_exit != 0,
                now_ts_s,
            )
            .map_err(to_program_error)?;
            if (receipt.shares_active == 0 && receipt.notice_shares == 0)
                || series.total_shares_minted == 0
            {
                receipt.bound_pool_flags = 0;
                receipt.bound_pool_id = 0;
            }
            (outcome, bound_pool_id, bound_pool_flags)
        } else {
            // `[T1-E]` Secondary SPL holder (canonical uninitialized PDA after Alice -> Bob SPL transfer):
            // Series-level unvested discount recapture still applies!
            let outcome = compute_and_apply_redemption_with_spl_bal(
                &mut series,
                None,
                args.shares,
                spl_balance_before_burn,
                args.instant_exit != 0,
                now_ts_s,
            )
            .map_err(to_program_error)?;
            (outcome, 0u16, 0u8)
        };

        // Burn Classic SPL receipt tokens from `user_receipt_ata` (`user` signs)
        spl_burn_user(
            user_receipt_ata,
            receipt_mint,
            user,
            token_prog,
            args.shares,
        )?;

        if is_terminal && series.total_shares_minted == 0 {
            series.nav_per_share_micro = series.settled_payout_per_share_micro;
        } else if !is_terminal && series.template_kind != TEMPLATE_ETN {
            series.nav_per_share_micro = prev_nav;
        }

        let principal_released_micro =
            pre_principal_micro.saturating_sub(series.total_principal_usdc_micro);
        RedeemSeriesMeta {
            series_id: series.series_id,
            auth_bump: series.auth_bump,
            series_risk_group_id: series.risk_group_id,
            series_is_pool_bound: series.is_pool_bound(),
            series_is_cap_tracked: series.is_cap_tracked(),
            series_total_shares_after: series.total_shares_minted,
            principal_released_micro,
            net_payout_micro: outcome.net_payout_micro,
            post_reserve_buffer: series.reserve_buffer_usdc_micro,
            accrued_spread: series.accrued_spread_usdc_micro,
            is_terminal,
            receipt_bound_pool_id,
            receipt_bound_pool_flags,
        }
    };

    // `[Adv P1-1 / CR P1-1]`: Release series-level `SeriesPoolBinding` + exact bound
    // `OpAmmPoolState::active_underwritten_principal_micro` for BOTH primary minters AND
    // secondary Classic SPL holders whenever `series.is_cap_tracked()`.
    release_series_pool_cap_on_redeem(
        program_id,
        series_acct.key(),
        redeem_meta,
        &global_admin,
        rest,
    )?;

    let series_id = redeem_meta.series_id;
    let auth_bump = redeem_meta.auth_bump;
    let net_payout_micro = redeem_meta.net_payout_micro;
    let post_reserve_buffer = redeem_meta.post_reserve_buffer;
    let accrued_spread = redeem_meta.accrued_spread;
    let is_terminal = redeem_meta.is_terminal;

    if net_payout_micro > 0 {
        let vault_bal = read_token_balance(series_usdc_vault)?;
        // `[R2-P2-2]`: On terminal unwinds (`is_terminal`), only protocol `accrued_spread` is protected;
        // remaining `reserve_buffer` is distributable back to shareholders without spurious margin CPIs.
        let protected_vault = if is_terminal {
            accrued_spread
        } else {
            post_reserve_buffer.saturating_add(accrued_spread)
        };
        let available_vault = vault_bal.saturating_sub(protected_vault);
        if available_vault < net_payout_micro {
            let shortfall = net_payout_micro.saturating_sub(available_vault);
            cpi_clearing_deposit_or_withdraw_margin(
                program_id,
                clearing_prog,
                series_auth_acct,
                global_acct,
                series_margin_acct,
                series_usdc_vault,
                insurance_vault,
                token_prog,
                None,
                series_id,
                auth_bump,
                false,
                shortfall,
            )?;
        }

        let id_le = series_id.to_le_bytes();
        let auth_bump_b = [auth_bump];
        let auth_seeds = [
            Seed::from(SEED_SERIES_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(auth_bump_b.as_slice()),
        ];
        spl_transfer_signed(
            series_usdc_vault,
            user_usdc_ata,
            series_auth_acct,
            token_prog,
            net_payout_micro,
            &auth_seeds,
        )?;
    }

    Ok(())
}

/// Opcode `0x86`: `UpdateOpAmmPool`
/// Accounts: `0: authority[S]`, `1: op_amm_pool[W]`, optional `2: global_config[R]`
#[inline(never)]
pub fn process_update_op_amm_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [authority, pool_acct, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(authority)?;
    require_writable(pool_acct)?;

    let args: UpdateOpAmmArgs = decode_packed_structured(payload)?;
    let base_sz = core::mem::size_of::<UpdateOpAmmArgs>();
    if payload.len() != base_sz
        && payload.len() != base_sz + 8
        && payload.len() != base_sz + 16
    {
        return Err(to_program_error(StructuredError::PayloadTooShort));
    }
    let mut pool = load_structured_mut::<OpAmmPoolState>(pool_acct, program_id)?;
    verify_op_amm_pool_pda(pool_acct, pool.pool_id, pool.bump, program_id)?;
    // `[Adv P1-2]`: Optional trailing read-only `GlobalConfig` enables syncing `pool.authority`
    // to a rotated `GlobalConfig::admin_authority` while keeping 2-account callers 100% compatible.
    if let Some(global_acct) = accounts.get(2) {
        let global_admin = {
            let global =
                load_verified_global_ref(global_acct, &MERIDIAN_CLEARING_PROGRAM_ID_BYTES)?;
            global.admin_authority
        };
        if authority.key() != &global_admin {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        pool.authority = global_admin;
    } else if &pool.authority != authority.key() {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    pool.svi_a_q64 = meridian_math::AlignedI128::from_i128(args.svi_a_q64);
    pool.svi_b_q64 = meridian_math::AlignedI128::from_i128(args.svi_b_q64);
    pool.svi_rho_q64 = meridian_math::AlignedI128::from_i128(args.svi_rho_q64);
    pool.svi_m_q64 = meridian_math::AlignedI128::from_i128(args.svi_m_q64);
    pool.svi_sigma_q64 = meridian_math::AlignedI128::from_i128(args.svi_sigma_q64);
    pool.rf_rate_q64 = meridian_math::AlignedI128::from_i128(args.rf_rate_q64);
    pool.q_yield_q64 = meridian_math::AlignedI128::from_i128(args.q_yield_q64);
    if args.e_mlp_micro > 0 {
        pool.e_mlp_micro = args.e_mlp_micro;
    }
    pool.is_paused = args.is_paused;
    pool.min_digital_cliff_tau_min = args
        .min_digital_cliff_tau_min
        .max(DEFAULT_MIN_DIGITAL_CLIFF_TAU_MIN);
    if let Some(ext_bytes) = payload.get(base_sz..base_sz + 8) {
        let cap_ext: OpAmmPoolTvlCapExt = decode_packed_structured(ext_bytes)?;
        pool.max_pool_tvl_cap_micro = cap_ext.max_pool_tvl_cap_micro;
    }
    if let Some(sync_bytes) = payload.get(base_sz + 8..base_sz + 16) {
        let sync_ext: OpAmmPoolTvlCapExt = decode_packed_structured(sync_bytes)?;
        pool.active_underwritten_principal_micro = sync_ext.max_pool_tvl_cap_micro;
    }
    pool.last_update_ts_s = read_clock_unix_timestamp(pool.last_update_ts_s.max(1_700_000_000));
    Ok(())
}
