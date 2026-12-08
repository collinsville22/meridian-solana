#![allow(clippy::missing_safety_doc)]

//! Native Rust FFI Bridge (`cdylib`) for Project MERIDIAN (`services/indexer-api/svm-bridge`).
//!
//! Exposes a zero-mock in-memory SVM Arena where every instruction (`0x00..0x43`) executes
//! directly through 's verified `meridian_program::process_instruction`, verifies
//! `MarketState::total_vault_usdc_micro()` & `pm-AMM` solvency invariants on every slot, and
//! exposes exact `Q64.64` Gaussian / `pm-AMM` / 9-node `{K-, K+}` SPAN evaluation to Bun (`bun:ffi`).

use std::collections::BTreeMap;
use std::slice;

use meridian_core::{
    clearing::{
        compute_equation_perp_standalone_req_micro, compute_live_collar_drift,
        evaluate_margin_account_span_health_with_markets, resolve_perp_mark_micro,
        sync_market_amm_decay,
    },
    hybrid_router::compute_perp_funding_owed_micro,
    payloads::{
        decode_packed, parse_opcode, CollateralArgs, InitOrFundVaultArgs, UpdateGlobalConfigArgs,
        VaultWithdrawExt, ASSET_JITOSOL, ASSET_SOL, ASSET_USDC, GOV_ACTION_SWEEP_PROTOCOL_FEES,
    },
    slab::{best_ask_phys_tick, best_bid_phys_tick},
    state::{
        CompactBinarySlab, GlobalConfig, HyperSimplexMarket, LiquidityVault, MarginAccount,
        MarketState, OrderbookSlab, COMPACT_SLAB_MAX_ORDERS, INSTRUMENT_BINARY_OUTCOME,
        LEVERAGE_MODE_TRANCHED_COLLAR, MARKET_STATUS_RESOLVED, MAX_OUTCOME_SLOTS, MAX_PERP_SLOTS,
        ORDER_FLAG_ACTIVE, ORDER_FLAG_EVICTED_ORPHAN, ORDER_FLAG_IS_BID,
        ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_RPI, SENTINEL_SLOT, SIMPLEX_FLAG_WINNER_LOCKED,
        SLAB_MAX_ORDERS, SLAB_MAX_TICKS,
    },
    stage2_state::TrancheVaultState,
    InstructionOpcode, MeridianAccountPod, DISC_COMPACT_SLAB, DISC_GLOBAL_CONFIG,
    DISC_HYPER_SIMPLEX_MARKET, DISC_LIQUIDITY_VAULT, DISC_MARGIN_ACCOUNT, DISC_MARKET_STATE,
    DISC_ORDERBOOK_SLAB, DISC_TRANCHE_VAULT, SEED_JITOSOL_VAULT, SEED_SOL_VAULT,
};
use meridian_math::{
    amm_effective_ask_price_q64, amm_effective_bid_price_q64, amm_target_score_for_clob_ask_q64,
    amm_target_score_for_clob_bid_q64, bps_to_q64, compute_asymmetric_fee_bps,
    compute_dynamic_fee_bps, div_q64_floor, effective_stress_radius_bps,
    frechet_simplex_cohort_loss_micro, invariant_f_q64, normal_pdf_cdf_q64, normal_ppf_q64,
    pin_risk_decay_factor_bps, segment_buy_yes_capacity_q64, segment_score_step_lots_q64,
    segment_sell_yes_capacity_q64, shifted_score_z_q64, value_collateral_conservative_micro,
    SpanOutcomeLeg, SpanPerpLeg, MAX_Z_Q64, ONE_Q64,
};
use meridian_program::{
    cpi::{SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID},
    ed25519::{verify_ed25519_entry, ED25519_PROGRAM_ID, SYSVAR_INSTRUCTIONS_ID},
    loader::{derive_pda, RawSvmAccountHeader, SvmTestAccount},
    pinocchio::{account_info::AccountInfo, program_error::ProgramError, pubkey::Pubkey},
    process_instruction, ID as MERIDIAN_PROGRAM_ID,
};
use meridian_structured_core::{
    op_amm::{evaluate_series_legs, price_op_amm_dp_into, OpAmmQuoteResult},
    state::{
        FairGenesisAuction, OpAmmPoolState, StructuredNoteSeries, MAX_STRUCTURED_LEGS,
    },
    DISC_FAIR_GENESIS_AUCTION, DISC_OP_AMM_POOL_STATE, DISC_STRUCTURED_NOTE_SERIES,
    FAIR_GENESIS_AUCTION_SIZE, OP_AMM_POOL_STATE_SIZE, STRUCTURED_NOTE_SERIES_SIZE,
};
use meridian_structured_svm::{
    process_instruction as process_structured_instruction, ID as MERIDIAN_STRUCTURED_PROGRAM_ID,
};

// ============================================================================
// C-ABI REPORT STRUCTS
// ============================================================================

#[repr(C)]
#[derive(Copy, Clone)]
pub struct ConservationReport {
    pub slot: u64,
    pub total_system_usdc_micro: i64,
    pub expected_system_usdc_micro: i64,
    pub drift_micro_usdc: i64,
    pub sum_trader_usdc_micro: i64,
    pub sum_market_vault_usdc_micro: i64,
    pub sum_liquidity_vault_usdc_micro: i64,
    pub sum_trader_locked_usdc_micro: i64,
    pub sum_resting_bid_collateral_micro: i64,
    pub sum_perp_base_lots: i64,
    pub sum_sol_lamports: u64,
    pub expected_sol_lamports: u64,
    pub sum_jito_lamports: u64,
    pub expected_jito_lamports: u64,
    pub market_count: u32,
    pub margin_count: u32,
    pub vault_count: u32,
    pub pm_amm_solvency_ok: u8,
    pub slab_integrity_ok: u8,
    pub conservation_ok: u8,
    pub _pad: u8,
}

#[repr(C)]
pub struct SpanEvalReport {
    pub health_init_bps: i64,
    pub health_maint_bps: i64,
    pub equity_micro: i64,
    pub weighted_coll_init_micro: i64,
    pub weighted_coll_maint_micro: i64,
    pub unrealized_pnl_micro: i64,
    pub total_init_req_micro: i64,
    pub total_maint_req_micro: i64,
    pub group_init_reqs: [i64; 3],
    pub group_maint_reqs: [i64; 3],
    pub group_spot_micro: [i64; 3],
    pub group_worst_node_idx: [u8; 3],
    pub group_node_counts: [u8; 3],
    pub _pad: [u8; 2],
    pub scenario_pnl_nodes_micro: [[i64; 9]; 3],
    pub scenario_node_spots_micro: [[i64; 9]; 3],
}

#[repr(C)]
pub struct PmAmmCurveSample {
    pub amm_ask_eff_bps: u16,
    pub amm_bid_eff_bps: u16,
    pub amm_prob_bps: u16,
    pub amm_dyn_fee_bps: u16,
    pub ask_cumulative_lots: [u64; 100],
    pub bid_cumulative_lots: [u64; 100],
    pub ask_bucket_lots: [u64; 100],
    pub bid_bucket_lots: [u64; 100],
}

// ============================================================================
// IN-MEMORY SVM ARENA
// ============================================================================

/// Canonical Solana `SysvarC1ock11111111111111111111111111111111` pubkey bytes.
const SYSVAR_CLOCK_ID: Pubkey = [
    6, 167, 213, 23, 24, 199, 116, 201, 40, 86, 99, 152, 105, 29, 94, 182, 139, 94, 184, 163, 155,
    75, 109, 92, 115, 85, 91, 33, 0, 0, 0, 0,
];
/// Canonical Solana `Sysvar1111111111111111111111111111111111111` owner program pubkey bytes.
const SYSVAR_PROGRAM_ID: Pubkey = [
    6, 167, 213, 23, 24, 117, 247, 41, 199, 61, 147, 64, 143, 33, 97, 32, 6, 126, 216, 140, 118,
    224, 140, 40, 127, 193, 148, 96, 0, 0, 0, 0,
];
const SYSVAR_CLOCK_DATA_LEN: usize = 40;
const SYSVAR_CLOCK_LAMPORTS: u64 = 1_169_280;

struct AccountSnapshot {
    key: Pubkey,
    owner: Pubkey,
    lamports: u64,
    is_signer: bool,
    is_writable: bool,
    data: Vec<u8>,
}

struct ParsedMeta {
    pubkey: Pubkey,
    is_signer: bool,
    is_writable: bool,
}

struct ParsedIx {
    program_id: Pubkey,
    metas: Vec<ParsedMeta>,
    data: Vec<u8>,
}

pub struct SvmArena {
    accounts: BTreeMap<Pubkey, SvmTestAccount>,
    slot: u64,
    unix_ts_s: i64,
    expected_system_usdc: i128,
    closed_void_dust_micro: i128,
    expected_sol_lamports: u128,
    expected_jito_lamports: u128,
    last_error_code: u32,
    last_error_msg: [u8; 256],
    last_error_len: usize,
}

impl SvmArena {
    fn new() -> Self {
        let mut accounts = BTreeMap::new();
        // Pre-populate canonical System, SPL Token, Ed25519, SysvarInstructions, and MERIDIAN program accounts
        accounts.insert(
            SYSTEM_PROGRAM_ID,
            SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0),
        );
        accounts.insert(
            SPL_TOKEN_PROGRAM_ID,
            SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0),
        );
        accounts.insert(
            ED25519_PROGRAM_ID,
            SvmTestAccount::new(ED25519_PROGRAM_ID, [0u8; 32], false, false, 1, 0),
        );
        accounts.insert(
            SYSVAR_INSTRUCTIONS_ID,
            SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 4096),
        );
        accounts.insert(
            MERIDIAN_PROGRAM_ID,
            SvmTestAccount::new(MERIDIAN_PROGRAM_ID, [0u8; 32], false, false, 1, 0),
        );
        accounts.insert(
            MERIDIAN_STRUCTURED_PROGRAM_ID,
            SvmTestAccount::new(MERIDIAN_STRUCTURED_PROGRAM_ID, [0u8; 32], false, false, 1, 0),
        );

        let mut arena = Self {
            accounts,
            slot: 1,
            unix_ts_s: 0,
            expected_system_usdc: 0,
            closed_void_dust_micro: 0,
            expected_sol_lamports: 0,
            expected_jito_lamports: 0,
            last_error_code: 0,
            last_error_msg: [0u8; 256],
            last_error_len: 0,
        };
        arena.sync_sysvar_clock();
        arena
    }

    /// Upsert canonical 40-byte `SysvarC1ock11111111111111111111111111111111` account
    /// whenever `self.unix_ts_s > 0`, preserving `[8..32]` if already present; remove
    /// any stale `SysvarClock` account when `self.unix_ts_s <= 0`.
    fn sync_sysvar_clock(&mut self) {
        if self.unix_ts_s <= 0 {
            self.accounts.remove(&SYSVAR_CLOCK_ID);
            return;
        }
        let mut clock_data = [0u8; SYSVAR_CLOCK_DATA_LEN];
        if let Some(existing) = self.accounts.get(&SYSVAR_CLOCK_ID) {
            let existing_data = existing.data();
            if existing_data.len() >= SYSVAR_CLOCK_DATA_LEN {
                clock_data[8..32].copy_from_slice(&existing_data[8..32]);
            }
        }
        clock_data[0..8].copy_from_slice(&self.slot.to_le_bytes());
        clock_data[32..40].copy_from_slice(&self.unix_ts_s.to_le_bytes());

        let acct = SvmTestAccount::new(
            SYSVAR_CLOCK_ID,
            SYSVAR_PROGRAM_ID,
            false,
            false,
            SYSVAR_CLOCK_LAMPORTS,
            SYSVAR_CLOCK_DATA_LEN,
        );
        acct.data_mut().copy_from_slice(&clock_data);
        self.accounts.insert(SYSVAR_CLOCK_ID, acct);
    }

    fn set_error(&mut self, code: u32, msg: &str) {
        self.last_error_code = code;
        let bytes = msg.as_bytes();
        let len = bytes.len().min(self.last_error_msg.len());
        self.last_error_msg[..len].copy_from_slice(&bytes[..len]);
        self.last_error_len = len;
    }

    fn clear_error(&mut self) {
        self.last_error_code = 0;
        self.last_error_len = 0;
    }
}

fn tracked_s2_s3_vault_spl(arena: &SvmArena) -> i128 {
    let mut ins_vault: Option<Pubkey> = None;
    let mut market_vaults: Vec<Pubkey> = Vec::new();
    let mut extra_vaults: Vec<Pubkey> = Vec::new();

    for acct in arena.accounts.values() {
        let data = acct.data();
        let disc = read_disc(data);
        if disc == DISC_GLOBAL_CONFIG && data.len() == GlobalConfig::EXACT_SIZE {
            let g: &GlobalConfig = bytemuck::from_bytes(data);
            ins_vault = Some(g.insurance_vault);
        } else if disc == DISC_MARKET_STATE && data.len() == MarketState::EXACT_SIZE {
            let m: &MarketState = bytemuck::from_bytes(data);
            if m.usdc_vault != [0u8; 32] && !market_vaults.contains(&m.usdc_vault) {
                market_vaults.push(m.usdc_vault);
            }
        } else if disc == DISC_TRANCHE_VAULT && data.len() == TrancheVaultState::EXACT_SIZE {
            let tv: &TrancheVaultState = bytemuck::from_bytes(data);
            if tv.usdc_token_vault != [0u8; 32] && !extra_vaults.contains(&tv.usdc_token_vault) {
                extra_vaults.push(tv.usdc_token_vault);
            }
        } else if disc == DISC_STRUCTURED_NOTE_SERIES && data.len() == STRUCTURED_NOTE_SERIES_SIZE {
            let ss: &StructuredNoteSeries = bytemuck::from_bytes(data);
            if ss.usdc_vault != [0u8; 32] && !extra_vaults.contains(&ss.usdc_vault) {
                extra_vaults.push(ss.usdc_vault);
            }
        } else if disc == DISC_FAIR_GENESIS_AUCTION && data.len() == FAIR_GENESIS_AUCTION_SIZE {
            let fa: &FairGenesisAuction = bytemuck::from_bytes(data);
            if fa.usdc_vault != [0u8; 32] && !extra_vaults.contains(&fa.usdc_vault) {
                extra_vaults.push(fa.usdc_vault);
            }
        }
    }

    let mut total: i128 = 0;
    for pk in extra_vaults {
        if ins_vault == Some(pk) || market_vaults.contains(&pk) {
            continue;
        }
        if let Some(v_acct) = arena.accounts.get(&pk) {
            total += read_spl_token_amount_raw(v_acct) as i128;
        }
    }
    total
}

#[inline]
fn read_disc(data: &[u8]) -> u64 {
    if data.len() < 8 {
        return 0;
    }
    u64::from_le_bytes([
        data[0], data[1], data[2], data[3], data[4], data[5], data[6], data[7],
    ])
}

#[inline]
fn program_error_to_code(err: &ProgramError) -> (u32, String) {
    match err {
        ProgramError::Custom(c) => (*c, format!("MeridianError::Custom({c})")),
        ProgramError::InvalidArgument => (1, "ProgramError::InvalidArgument".to_string()),
        ProgramError::InvalidInstructionData => {
            (2, "ProgramError::InvalidInstructionData".to_string())
        }
        ProgramError::InvalidAccountData => (3, "ProgramError::InvalidAccountData".to_string()),
        ProgramError::AccountDataTooSmall => (4, "ProgramError::AccountDataTooSmall".to_string()),
        ProgramError::InsufficientFunds => (5, "ProgramError::InsufficientFunds".to_string()),
        ProgramError::IncorrectProgramId => (6, "ProgramError::IncorrectProgramId".to_string()),
        ProgramError::MissingRequiredSignature => {
            (7, "ProgramError::MissingRequiredSignature".to_string())
        }
        ProgramError::AccountAlreadyInitialized => {
            (8, "ProgramError::AccountAlreadyInitialized".to_string())
        }
        ProgramError::UninitializedAccount => {
            (9, "ProgramError::UninitializedAccount".to_string())
        }
        ProgramError::NotEnoughAccountKeys => {
            (10, "ProgramError::NotEnoughAccountKeys".to_string())
        }
        ProgramError::AccountBorrowFailed => (11, "ProgramError::AccountBorrowFailed".to_string()),
        ProgramError::ArithmeticOverflow => (12, "ProgramError::ArithmeticOverflow".to_string()),
        _ => (99, format!("ProgramError::{err:?}")),
    }
}

fn parse_tx_buffer(buf: &[u8]) -> Result<Vec<ParsedIx>, String> {
    if buf.is_empty() {
        return Err("Empty transaction buffer".to_string());
    }
    let mut pos = 0usize;
    let num_ixs = buf[pos] as usize;
    pos += 1;
    if num_ixs == 0 || num_ixs > 16 {
        return Err(format!("Invalid instruction count: {num_ixs}"));
    }
    let mut ixs = Vec::with_capacity(num_ixs);
    for ix_i in 0..num_ixs {
        if pos + 33 > buf.len() {
            return Err(format!("Truncated ix header at ix {ix_i}"));
        }
        let mut program_id = [0u8; 32];
        program_id.copy_from_slice(&buf[pos..pos + 32]);
        pos += 32;
        let num_accts = buf[pos] as usize;
        pos += 1;
        if num_accts > 64 {
            return Err(format!("Too many accounts in ix {ix_i}: {num_accts}"));
        }
        let mut metas = Vec::with_capacity(num_accts);
        for _ in 0..num_accts {
            if pos + 34 > buf.len() {
                return Err(format!("Truncated account meta in ix {ix_i}"));
            }
            let mut pubkey = [0u8; 32];
            pubkey.copy_from_slice(&buf[pos..pos + 32]);
            let is_signer = buf[pos + 32] != 0;
            let is_writable = buf[pos + 33] != 0;
            pos += 34;
            metas.push(ParsedMeta {
                pubkey,
                is_signer,
                is_writable,
            });
        }
        if pos + 2 > buf.len() {
            return Err(format!("Truncated data_len in ix {ix_i}"));
        }
        let data_len = u16::from_le_bytes([buf[pos], buf[pos + 1]]) as usize;
        pos += 2;
        if pos + data_len > buf.len() {
            return Err(format!("Truncated ix data in ix {ix_i}"));
        }
        let data = buf[pos..pos + data_len].to_vec();
        pos += data_len;
        ixs.push(ParsedIx {
            program_id,
            metas,
            data,
        });
    }
    Ok(ixs)
}

fn serialize_sysvar_instructions(ixs: &[ParsedIx], current_ix_idx: u16) -> Vec<u8> {
    let num_ixs = ixs.len() as u16;
    let header_len = 2 + (ixs.len() * 2);
    let mut out = Vec::with_capacity(header_len + 1024);
    out.extend_from_slice(&num_ixs.to_le_bytes());
    out.resize(header_len, 0);

    for (i, ix) in ixs.iter().enumerate() {
        let off = out.len() as u16;
        let off_bytes = off.to_le_bytes();
        out[2 + i * 2] = off_bytes[0];
        out[2 + i * 2 + 1] = off_bytes[1];

        let num_accts = ix.metas.len() as u16;
        out.extend_from_slice(&num_accts.to_le_bytes());
        for m in &ix.metas {
            let flags = u8::from(m.is_signer) | (u8::from(m.is_writable) << 1);
            out.push(flags);
            out.extend_from_slice(&m.pubkey);
        }
        out.extend_from_slice(&ix.program_id);
        out.extend_from_slice(&(ix.data.len() as u16).to_le_bytes());
        out.extend_from_slice(&ix.data);
    }
    out.extend_from_slice(&current_ix_idx.to_le_bytes());
    out
}

fn read_account_flags(acct: &SvmTestAccount) -> (bool, bool) {
    // SAFETY: `SvmTestAccount` starts with `RawSvmAccountHeader`.
    unsafe {
        let ptr = acct.as_account_info();
        let hdr_ptr = core::mem::transmute::<AccountInfo, *const RawSvmAccountHeader>(ptr);
        ((*hdr_ptr).is_signer != 0, (*hdr_ptr).is_writable != 0)
    }
}

fn reset_borrow_state(acct: &SvmTestAccount) {
    unsafe {
        let ptr = acct.as_account_info();
        let hdr_ptr = core::mem::transmute::<AccountInfo, *mut RawSvmAccountHeader>(ptr);
        (*hdr_ptr).borrow_state = 0;
    }
}

fn check_slab_integrity(slab: &OrderbookSlab) -> bool {
    let watermark = slab.header.bump_alloc_watermark as usize;
    if watermark > SLAB_MAX_ORDERS {
        return false;
    }
    let mut count = 0usize;
    let mut cur = slab.header.free_list_head;
    while cur != 0xFFFF && count <= watermark {
        if (cur as usize) >= watermark {
            return false;
        }
        cur = slab.orders[cur as usize].next_slot;
        count += 1;
    }
    if count + (slab.header.active_order_count as usize) != watermark {
        return false;
    }
    if let Some(best_b) = best_bid_phys_tick(slab) {
        if !slab.bid_bitmap.is_tick_active(best_b) || slab.ticks[best_b as usize].order_count == 0
        {
            return false;
        }
    }
    if let Some(best_a) = best_ask_phys_tick(slab) {
        if !slab.ask_bitmap.is_tick_active(best_a) || slab.ticks[best_a as usize].order_count == 0
        {
            return false;
        }
    }
    // Check orphan + FIFO consistency across active bitmap ticks
    let mut fifo_count = 0usize;
    for t in 0..SLAB_MAX_TICKS {
        if slab.bid_bitmap.is_tick_active(t as u16) || slab.ask_bitmap.is_tick_active(t as u16) {
            fifo_count += slab.ticks[t].order_count as usize;
        }
    }
    // Walk and verify intrusive `OraclePegged` doubly-linked lists (`Kill-Shot #3`, `[G3-P1-4]`)
    let mut peg_count = 0usize;
    let mut peg_bid_lots = 0u64;
    let mut peg_ask_lots = 0u64;
    for (is_bid_list, head_idx) in [
        (true, slab.header.oracle_peg_head_bid),
        (false, slab.header.oracle_peg_head_ask),
    ] {
        let mut curr = head_idx;
        let mut prev = SENTINEL_SLOT;
        let mut last_off: Option<i8> = None;
        while curr != SENTINEL_SLOT {
            if (curr as usize) >= SLAB_MAX_ORDERS || peg_count >= SLAB_MAX_ORDERS {
                return false;
            }
            let slot = &slab.orders[curr as usize];
            if (slot.flags & ORDER_FLAG_ACTIVE) == 0
                || (slot.flags & ORDER_FLAG_ORACLE_PEGGED) == 0
                || slot.prev_slot != prev
            {
                return false;
            }
            if is_bid_list {
                if (slot.flags & ORDER_FLAG_IS_BID) == 0 {
                    return false;
                }
                if let Some(lo) = last_off {
                    if slot.peg_or_ttl_slots > lo {
                        return false;
                    }
                }
                if (slot.flags & ORDER_FLAG_RPI) == 0 {
                    peg_bid_lots = peg_bid_lots.saturating_add(slot.qty_lots);
                }
            } else {
                if (slot.flags & ORDER_FLAG_IS_BID) != 0 {
                    return false;
                }
                if let Some(lo) = last_off {
                    if slot.peg_or_ttl_slots < lo {
                        return false;
                    }
                }
                if (slot.flags & ORDER_FLAG_RPI) == 0 {
                    peg_ask_lots = peg_ask_lots.saturating_add(slot.qty_lots);
                }
            }
            last_off = Some(slot.peg_or_ttl_slots);
            peg_count += 1;
            prev = curr;
            curr = slot.next_slot;
        }
    }
    if peg_count != slab.header.oracle_peg_count() as usize
        || peg_bid_lots != slab.header.oracle_peg_bid_lots()
        || peg_ask_lots != slab.header.oracle_peg_ask_lots()
    {
        return false;
    }

    let mut orphan_count = 0usize;
    for slot in &slab.orders[..watermark] {
        if (slot.flags & ORDER_FLAG_ACTIVE) != 0 && (slot.flags & ORDER_FLAG_EVICTED_ORPHAN) != 0
        {
            orphan_count += 1;
        }
    }
    fifo_count + peg_count + orphan_count == slab.header.active_order_count as usize
}

fn read_spl_token_amount_raw(acct: &SvmTestAccount) -> u64 {
    let data = acct.data();
    if data.len() < 72 {
        return 0;
    }
    u64::from_le_bytes([
        data[64], data[65], data[66], data[67], data[68], data[69], data[70], data[71],
    ])
}

fn compute_conservation_report(arena: &SvmArena) -> ConservationReport {
    let mut sum_trader_usdc: i128 = 0;
    let mut sum_trader_locked_usdc: i128 = 0;
    let mut sum_perp_quote_entry: i128 = 0;
    let mut sum_perp_base_lots: i128 = 0;
    let mut sum_perp_abs_lots: u128 = 0;
    let mut sum_sol: u128 = 0;
    let mut sum_jito: u128 = 0;
    let mut sum_market_vault: i128 = 0;
    let mut sum_liquidity_vault: i128 = 0;
    let mut sum_resting_bid_coll: i128 = 0;
    let mut withdrawable_market_claims: i128 = 0;

    let mut market_count: u32 = 0;
    let mut margin_count: u32 = 0;
    let mut vault_count: u32 = 0;
    let mut pm_amm_solvency_ok = true;
    let mut slab_integrity_ok = true;
    let mut zero_lot_quote_ok = true;

    let mut opt_global: Option<&GlobalConfig> = None;
    let mut live_markets: Vec<&MarketState> = Vec::new();
    let mut live_margins: Vec<&MarginAccount> = Vec::new();
    let mut live_tranches: Vec<&TrancheVaultState> = Vec::new();
    let mut live_series: Vec<&StructuredNoteSeries> = Vec::new();
    let mut live_auctions: Vec<&FairGenesisAuction> = Vec::new();

    for acct in arena.accounts.values() {
        let data = acct.data();
        let disc = read_disc(data);
        if disc == DISC_GLOBAL_CONFIG && data.len() == GlobalConfig::EXACT_SIZE {
            opt_global = Some(bytemuck::from_bytes(data));
        } else if disc == DISC_MARKET_STATE && data.len() == MarketState::EXACT_SIZE {
            market_count += 1;
            let m: &MarketState = bytemuck::from_bytes(data);
            live_markets.push(m);
            let net_v = m.net_vault_usdc_micro() as i128;
            sum_market_vault += net_v;
            sum_perp_base_lots += m.contingent_void_base_lots() as i128;
            sum_resting_bid_coll += m.resting_bid_collateral_micro as i128;
            withdrawable_market_claims += net_v
                + (m.tail_vault_backed_micro_usdc() as i128)
                - (m.net_funding_escrow_micro() as i128)
                - (m.contingent_void_quote_micro() as i128);
        } else if disc == DISC_ORDERBOOK_SLAB && data.len() == OrderbookSlab::EXACT_SIZE {
            let s: &OrderbookSlab = bytemuck::from_bytes(data);
            if !check_slab_integrity(s) {
                slab_integrity_ok = false;
            }
            // Gate 5 SPL Conservation Identity (`#104`): include `sum_slab(bond [6] + creator_fees [7] - U)`
            // (`P` in `[9]` is a counter only and is NOT part of the conservation sum).
            let slab_micro_net = s.header.micro_slab_net_vault_micro() as i128;
            sum_market_vault += slab_micro_net;
            withdrawable_market_claims += slab_micro_net;
        } else if disc == DISC_HYPER_SIMPLEX_MARKET && data.len() == HyperSimplexMarket::EXACT_SIZE
        {
            market_count += 1;
            let hm: &HyperSimplexMarket = bytemuck::from_bytes(data);
            let net_v = hm.net_vault_usdc_micro() as i128;
            let void_dust = hm.void_dust_micro_usdc() as i128;
            sum_market_vault += net_v;
            withdrawable_market_claims += net_v.saturating_sub(void_dust);
        } else if disc == DISC_COMPACT_SLAB && data.len() == CompactBinarySlab::EXACT_SIZE {
            let cs: &CompactBinarySlab = bytemuck::from_bytes(data);
            if (cs.header.active_order_count as usize) > COMPACT_SLAB_MAX_ORDERS {
                slab_integrity_ok = false;
            }
            let net_v = cs.header.micro_slab_net_vault_micro() as i128;
            sum_market_vault += net_v;
            withdrawable_market_claims += net_v;
        } else if disc == DISC_MARGIN_ACCOUNT && data.len() == MarginAccount::EXACT_SIZE {
            margin_count += 1;
            let t: &MarginAccount = bytemuck::from_bytes(data);
            live_margins.push(t);
            sum_trader_usdc += t.usdc_balance_micro as i128;
            sum_trader_locked_usdc += t.locked_order_usdc_micro as i128;
            sum_sol += t.sol_lamports as u128;
            sum_jito += t.jitosol_lamports as u128;
            for (i, p) in t.perp_positions.iter().enumerate() {
                let is_cont = t.is_contingent_perp_slot(i);
                if p.is_active != 0
                    || p.base_lots != 0
                    || p.quote_entry_micro_usdc != 0
                    || (is_cont && p.realized_pnl_micro != 0)
                {
                    sum_perp_base_lots += p.base_lots as i128;
                    sum_perp_abs_lots += p.base_lots.unsigned_abs() as u128;
                    sum_perp_quote_entry += p.quote_entry_micro_usdc as i128;
                    if is_cont {
                        sum_perp_quote_entry += p.realized_pnl_micro as i128;
                    }
                }
            }
        } else if disc == DISC_LIQUIDITY_VAULT && data.len() == LiquidityVault::EXACT_SIZE {
            vault_count += 1;
            let v: &LiquidityVault = bytemuck::from_bytes(data);
            sum_liquidity_vault += v.total_equity_micro_usdc as i128;
        } else if disc == DISC_TRANCHE_VAULT && data.len() == TrancheVaultState::EXACT_SIZE {
            vault_count += 1;
            let tv: &TrancheVaultState = bytemuck::from_bytes(data);
            live_tranches.push(tv);
        } else if disc == DISC_STRUCTURED_NOTE_SERIES && data.len() == STRUCTURED_NOTE_SERIES_SIZE {
            let ss: &StructuredNoteSeries = bytemuck::from_bytes(data);
            live_series.push(ss);
        } else if disc == DISC_FAIR_GENESIS_AUCTION && data.len() == FAIR_GENESIS_AUCTION_SIZE {
            let fa: &FairGenesisAuction = bytemuck::from_bytes(data);
            live_auctions.push(fa);
        }
    }

    // `[G3.8a]` Evaluate `pm-AMM` / `OR-pm-AMM` / `Simplex-pm-AMM` solvency across all live Binary markets
    // after `live_markets` is populated so Simplex legs can verify `req_yes <= V_i + Q_net(anchor)`!
    for &m in &live_markets {
        if m.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            let x = m.amm_yes_reserve_q64.to_i128();
            let y = m.amm_no_reserve_q64.to_i128();
            let l = m.amm_l_eff_q64.to_i128();
            if m.amm_total_lp_shares == 0 {
                if x != 0 || y != 0 || l != 0 {
                    pm_amm_solvency_ok = false;
                }
            } else if x < ONE_Q64 || y < ONE_Q64 || l < ONE_Q64 {
                pm_amm_solvency_ok = false;
            } else {
                let req_yes = ((x >> 64) as u64).saturating_add(m.amm_bled_yes_lots);
                let req_no = ((y >> 64) as u64).saturating_add(m.amm_bled_no_lots);
                let mut q_net_simplex: i128 = 0;
                let mut simplex_doomed_loser = false;
                if m.is_simplex_market() && m.market_status != MARKET_STATUS_RESOLVED {
                    let anchor_id = m.simplex_anchor_market_id();
                    if let Some(a) = live_markets.iter().copied().find(|a| {
                        a.market_id == anchor_id
                            && a.instrument_kind == INSTRUMENT_BINARY_OUTCOME
                    }) {
                        q_net_simplex = a.simplex_net_complete_sets_lots() as i128;
                        if (a.simplex_flags() & SIMPLEX_FLAG_WINNER_LOCKED) != 0
                            && a.simplex_winner_idx() != m.simplex_outcome_idx()
                        {
                            simplex_doomed_loser = true;
                        }
                    }
                }
                let backing_ok = if m.market_status != MARKET_STATUS_RESOLVED {
                    if simplex_doomed_loser {
                        req_no <= m.vault_minted_pairs_lots
                    } else {
                        (req_yes as i128) <= (m.vault_minted_pairs_lots as i128) + q_net_simplex
                            && req_no <= m.vault_minted_pairs_lots
                    }
                } else if m.resolved_outcome_bps == 10_000 {
                    req_yes <= m.vault_minted_pairs_lots
                } else if m.resolved_outcome_bps == 0 {
                    req_no <= m.vault_minted_pairs_lots
                } else {
                    req_yes.saturating_add(req_no) / 2 <= m.vault_minted_pairs_lots
                };
                if !backing_ok {
                    pm_amm_solvency_ok = false;
                }
                if !m.or_pm_amm_enabled() {
                    let f = invariant_f_q64(x, y, l);
                    if f > 0 {
                        pm_amm_solvency_ok = false;
                    }
                } else {
                    let expected_z = shifted_score_z_q64(x, y, l, m.or_z_offset_q64());
                    // Allow <= 2 ULP (1e-19) Q64 floor-rounding tolerance across proportional time-decay epochs
                    if m.amm_score_z_q64.to_i128().saturating_sub(expected_z).abs() > 2 {
                        pm_amm_solvency_ok = false;
                    }
                }
            }
        }
    }

    // `[P0-1]` + `[G3-P0-1]` + `[G3.5-P1-5]`: Assert `p.base_lots == 0 => p.quote_entry_micro_usdc == 0`
    // on EVERY Perp slot (escrowed Contingent Perp realized PnL now lives strictly in `p.realized_pnl_micro`!).
    for t in &live_margins {
        for p in &t.perp_positions {
            if p.base_lots == 0 && p.quote_entry_micro_usdc != 0 {
                zero_lot_quote_ok = false;
            }
        }
    }

    let sum_s2_s3_vaults = tracked_s2_s3_vault_spl(arena);
    sum_liquidity_vault += sum_s2_s3_vaults;

    let total_system_usdc = sum_trader_usdc
        + sum_perp_quote_entry
        + sum_market_vault
        + sum_liquidity_vault
        + arena.closed_void_dust_micro;
    let mut drift = total_system_usdc - arena.expected_system_usdc;

    // `[P0-1]` & `[P1-1]`: Verify actual SPL `InsuranceVault`, `MarketUsdcVault`, `SolVault`, `JitoSolVault`,
    // and Stage 2 / Structured / Fair-Genesis SPL custody vaults 1:1 against on-chain ledger state!
    let mut spl_custody_solvency_ok = true;
    for tv in &live_tranches {
        if tv.usdc_token_vault != [0u8; 32] {
            let bal = arena
                .accounts
                .get(&tv.usdc_token_vault)
                .map(read_spl_token_amount_raw)
                .unwrap_or(0);
            if (bal as i64) < tv.realized_equity_micro {
                spl_custody_solvency_ok = false;
            }
        }
    }
    for ss in &live_series {
        if ss.usdc_vault != [0u8; 32] {
            let bal = arena
                .accounts
                .get(&ss.usdc_vault)
                .map(read_spl_token_amount_raw)
                .unwrap_or(0);
            let req = ss
                .reserve_buffer_usdc_micro
                .saturating_add(ss.accrued_spread_usdc_micro);
            if bal < req {
                spl_custody_solvency_ok = false;
            }
        }
    }
    for fa in &live_auctions {
        if fa.usdc_vault != [0u8; 32] {
            let bal = arena
                .accounts
                .get(&fa.usdc_vault)
                .map(read_spl_token_amount_raw)
                .unwrap_or(0);
            if bal < fa.pol_usdc_micro {
                spl_custody_solvency_ok = false;
            }
        }
    }
    if let Some(global) = opt_global {
        if let Some(ins_acct) = arena.accounts.get(&global.insurance_vault) {
            let mut total_spl_vault_usdc =
                (read_spl_token_amount_raw(ins_acct) as i128) + sum_s2_s3_vaults;
            for m in &live_markets {
                if m.usdc_vault != global.insurance_vault {
                    if let Some(mv_acct) = arena.accounts.get(&m.usdc_vault) {
                        total_spl_vault_usdc += read_spl_token_amount_raw(mv_acct) as i128;
                    }
                }
            }
            if total_spl_vault_usdc != total_system_usdc {
                spl_custody_solvency_ok = false;
                if drift == 0 {
                    drift = total_system_usdc - total_spl_vault_usdc;
                }
            }

            let mut sum_pos_claims: i128 = 0;
            let mut sum_neg_claims: i128 = 0;
            let mut sum_raw_pos_usdc: i128 = 0;
            let mut sum_raw_neg_usdc: i128 = 0;

            for t in &live_margins {
                let raw_u = t.usdc_balance_micro as i128;
                if raw_u >= 0 {
                    sum_raw_pos_usdc += raw_u;
                } else {
                    sum_raw_neg_usdc += -raw_u;
                }

                let mut net_claim = raw_u;
                for (i, p) in t.perp_positions.iter().enumerate() {
                    let is_cont = t.is_contingent_perp_slot(i);
                    if p.base_lots != 0
                        || p.quote_entry_micro_usdc != 0
                        || (is_cont && p.realized_pnl_micro != 0)
                    {
                        let opt_pm = live_markets.iter().copied().find(|m| {
                            m.market_id == p.market_id
                                && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME
                        });
                        if let Some(pm) = opt_pm {
                            if pm.is_contingent_perp() {
                                let ev_id = pm.contingent_event_market_id();
                                if live_markets.iter().any(|ev| {
                                    ev.market_id == ev_id
                                        && ev.instrument_kind == INSTRUMENT_BINARY_OUTCOME
                                        && ev.market_status == MARKET_STATUS_RESOLVED
                                        && !pm.contingent_condition_met(ev.resolved_outcome_bps)
                                }) {
                                    continue; // Resolved AGAINST: voids at exact $0.00 claim!
                                }
                            }
                        }
                        let g_idx = (p.risk_group_id as usize).min(2);
                        let g_spot = (global.group_spot_price_q64[g_idx].to_i128() >> 64).max(1);
                        let mark_px = opt_pm
                            .map(|m| (m.mark_price_q64.to_i128() >> 64).max(1))
                            .unwrap_or(g_spot);
                        net_claim += (p.base_lots as i128) * mark_px
                            + (p.quote_entry_micro_usdc as i128)
                            + if is_cont {
                                p.realized_pnl_micro as i128
                            } else {
                                0
                            };
                        if p.base_lots != 0 && (!is_cont || opt_pm.is_some_and(|pm| pm.is_micro_slab())) {
                            if let Some(pm) = opt_pm {
                                if !pm.is_contingent_perp() {
                                    let cum_now = if p.base_lots >= 0 {
                                        pm.cum_funding_long_q64.to_i128()
                                    } else {
                                        pm.cum_funding_short_q64.to_i128()
                                    };
                                    let owed = compute_perp_funding_owed_micro(
                                        p.base_lots,
                                        cum_now.saturating_sub(p.last_cum_funding_q64.to_i128()),
                                    );
                                    net_claim -= owed as i128;
                                }
                            }
                        }
                    }
                }
                if net_claim >= 0 {
                    sum_pos_claims += net_claim;
                } else {
                    sum_neg_claims += -net_claim;
                }
            }

            let total_tail_backed: i128 = live_markets
                .iter()
                .map(|m| m.tail_vault_backed_micro_usdc() as i128)
                .sum();
            let unencumbered_liquidity_vault = sum_liquidity_vault - total_tail_backed;
            if total_spl_vault_usdc + sum_neg_claims
                < sum_pos_claims + unencumbered_liquidity_vault + withdrawable_market_claims.max(0)
            {
                spl_custody_solvency_ok = false;
            }
            if sum_perp_abs_lots == 0
                && total_spl_vault_usdc + sum_raw_neg_usdc
                    < sum_raw_pos_usdc
                        + unencumbered_liquidity_vault
                        + withdrawable_market_claims.max(0)
            {
                spl_custody_solvency_ok = false;
            }
        }

        if let Some((sol_vault_pk, _)) = derive_pda(&[SEED_SOL_VAULT], &MERIDIAN_PROGRAM_ID) {
            if let Some(sv_acct) = arena.accounts.get(&sol_vault_pk) {
                if (sv_acct.lamports() as u128) < sum_sol {
                    spl_custody_solvency_ok = false;
                }
            } else if sum_sol > 0 {
                spl_custody_solvency_ok = false;
            }
        }
        if let Some((jito_vault_pk, _)) = derive_pda(&[SEED_JITOSOL_VAULT], &MERIDIAN_PROGRAM_ID) {
            if let Some(jv_acct) = arena.accounts.get(&jito_vault_pk) {
                if (read_spl_token_amount_raw(jv_acct) as u128) < sum_jito {
                    spl_custody_solvency_ok = false;
                }
            } else if sum_jito > 0 {
                spl_custody_solvency_ok = false;
            }
        }
    }

    let conservation_ok = drift == 0
        && zero_lot_quote_ok
        && spl_custody_solvency_ok
        && sum_trader_locked_usdc == sum_resting_bid_coll
        && sum_perp_base_lots == 0
        && sum_sol == arena.expected_sol_lamports
        && sum_jito == arena.expected_jito_lamports
        && pm_amm_solvency_ok
        && slab_integrity_ok;

    ConservationReport {
        slot: arena.slot,
        total_system_usdc_micro: total_system_usdc as i64,
        expected_system_usdc_micro: arena.expected_system_usdc as i64,
        drift_micro_usdc: drift as i64,
        sum_trader_usdc_micro: sum_trader_usdc as i64,
        sum_market_vault_usdc_micro: sum_market_vault as i64,
        sum_liquidity_vault_usdc_micro: sum_liquidity_vault as i64,
        sum_trader_locked_usdc_micro: sum_trader_locked_usdc as i64,
        sum_resting_bid_collateral_micro: sum_resting_bid_coll as i64,
        sum_perp_base_lots: sum_perp_base_lots as i64,
        sum_sol_lamports: sum_sol as u64,
        expected_sol_lamports: arena.expected_sol_lamports as u64,
        sum_jito_lamports: sum_jito as u64,
        expected_jito_lamports: arena.expected_jito_lamports as u64,
        market_count,
        margin_count,
        vault_count,
        pm_amm_solvency_ok: u8::from(pm_amm_solvency_ok),
        slab_integrity_ok: u8::from(slab_integrity_ok),
        conservation_ok: u8::from(conservation_ok),
        _pad: 0,
    }
}

// ============================================================================
// EXTERN "C" FFI EXPORTS
// ============================================================================

#[no_mangle]
pub unsafe extern "C" fn meridian_program_id(out_ptr: *mut u8) -> i32 {
    if out_ptr.is_null() {
        return -1;
    }
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, 32) };
    out.copy_from_slice(&MERIDIAN_PROGRAM_ID);
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_structured_program_id(out_ptr: *mut u8) -> i32 {
    if out_ptr.is_null() {
        return -1;
    }
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, 32) };
    out.copy_from_slice(&MERIDIAN_STRUCTURED_PROGRAM_ID);
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_structured_quote_op_amm(
    arena: *const SvmArena,
    series_pubkey_ptr: *const u8,
    pool_pubkey_ptr: *const u8,
    shares: u64,
    spot_micro: u64,
    out_spread_ptr: *mut u64,
) -> i32 {
    if arena.is_null()
        || series_pubkey_ptr.is_null()
        || pool_pubkey_ptr.is_null()
        || out_spread_ptr.is_null()
        || shares == 0
        || spot_micro == 0
    {
        return -1;
    }
    let a = unsafe { &*arena };
    let mut series_pk = [0u8; 32];
    series_pk.copy_from_slice(unsafe { slice::from_raw_parts(series_pubkey_ptr, 32) });
    let mut pool_pk = [0u8; 32];
    pool_pk.copy_from_slice(unsafe { slice::from_raw_parts(pool_pubkey_ptr, 32) });

    let Some(series_acct) = a.accounts.get(&series_pk) else {
        return -2;
    };
    let Some(pool_acct) = a.accounts.get(&pool_pk) else {
        return -3;
    };
    let s_data = series_acct.data();
    let p_data = pool_acct.data();
    if s_data.len() != STRUCTURED_NOTE_SERIES_SIZE
        || read_disc(s_data) != DISC_STRUCTURED_NOTE_SERIES
        || p_data.len() != OP_AMM_POOL_STATE_SIZE
        || read_disc(p_data) != DISC_OP_AMM_POOL_STATE
    {
        return -4;
    }

    let series: &StructuredNoteSeries = bytemuck::from_bytes(s_data);
    let pool: &OpAmmPoolState = bytemuck::from_bytes(p_data);
    let leg_count = (series.leg_count as usize).min(MAX_STRUCTURED_LEGS);
    let Ok((n, eval_legs)) = evaluate_series_legs(
        &series.legs[..leg_count],
        shares,
        spot_micro,
        series.barrier_ki_micro,
        pool,
    ) else {
        return -5;
    };
    let mut quote = OpAmmQuoteResult::default();
    if price_op_amm_dp_into(&eval_legs[..n], spot_micro, pool, true, &mut quote).is_err() {
        return -6;
    }
    unsafe {
        *out_spread_ptr = quote.final_spread_micro;
    }
    0
}

#[no_mangle]
pub extern "C" fn meridian_arena_create() -> *mut SvmArena {
    Box::into_raw(Box::new(SvmArena::new()))
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_destroy(arena: *mut SvmArena) {
    if !arena.is_null() {
        unsafe {
            drop(Box::from_raw(arena));
        }
        #[cfg(all(target_os = "linux", target_env = "gnu"))]
        {
            unsafe extern "C" {
                fn malloc_trim(pad: usize) -> i32;
            }
            unsafe {
                let _ = malloc_trim(0);
            }
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_slot(arena: *const SvmArena) -> u64 {
    if arena.is_null() {
        return 0;
    }
    unsafe { (*arena).slot }
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_set_clock(
    arena: *mut SvmArena,
    slot: u64,
    unix_ts_s: i64,
) -> i32 {
    if arena.is_null() {
        return -1;
    }
    let a = unsafe { &mut *arena };
    a.slot = slot;
    a.unix_ts_s = unix_ts_s;
    a.sync_sysvar_clock();
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_reset(arena: *mut SvmArena) -> i32 {
    if arena.is_null() {
        return -1;
    }
    let a = unsafe { &mut *arena };
    *a = SvmArena::new();
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_last_error(
    arena: *const SvmArena,
    out_ptr: *mut u8,
    max_len: usize,
) -> usize {
    if arena.is_null() || out_ptr.is_null() || max_len == 0 {
        return 0;
    }
    let a = unsafe { &*arena };
    let n = a.last_error_len.min(max_len);
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, n) };
    out.copy_from_slice(&a.last_error_msg[..n]);
    n
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_upsert_account(
    arena: *mut SvmArena,
    pubkey_ptr: *const u8,
    owner_ptr: *const u8,
    lamports: u64,
    is_signer: u8,
    is_writable: u8,
    data_ptr: *const u8,
    data_len: usize,
) -> i32 {
    if arena.is_null() || pubkey_ptr.is_null() || owner_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &mut *arena };
    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(unsafe { slice::from_raw_parts(pubkey_ptr, 32) });
    let mut owner = [0u8; 32];
    owner.copy_from_slice(unsafe { slice::from_raw_parts(owner_ptr, 32) });
    let pre_s2_s3 = tracked_s2_s3_vault_spl(a);

    // Adjust expected conservation baseline if replacing an existing tracked account
    if let Some(old) = a.accounts.get(&pubkey) {
        let old_data = old.data();
        let old_disc = read_disc(old_data);
        if old_disc == DISC_LIQUIDITY_VAULT && old_data.len() == LiquidityVault::EXACT_SIZE {
            let v: &LiquidityVault = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= v.total_equity_micro_usdc as i128;
        } else if old_disc == DISC_MARKET_STATE && old_data.len() == MarketState::EXACT_SIZE {
            let m: &MarketState = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= m.net_vault_usdc_micro() as i128;
        } else if old_disc == DISC_ORDERBOOK_SLAB && old_data.len() == OrderbookSlab::EXACT_SIZE {
            let s: &OrderbookSlab = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= s.header.micro_slab_net_vault_micro() as i128;
        } else if old_disc == DISC_HYPER_SIMPLEX_MARKET
            && old_data.len() == HyperSimplexMarket::EXACT_SIZE
        {
            let hm: &HyperSimplexMarket = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= hm.net_vault_usdc_micro() as i128;
        } else if old_disc == DISC_COMPACT_SLAB && old_data.len() == CompactBinarySlab::EXACT_SIZE {
            let cs: &CompactBinarySlab = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= cs.header.micro_slab_net_vault_micro() as i128;
        } else if old_disc == DISC_MARGIN_ACCOUNT && old_data.len() == MarginAccount::EXACT_SIZE {
            let t: &MarginAccount = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= t.usdc_balance_micro as i128;
            for (i, p) in t.perp_positions.iter().enumerate() {
                let is_cont = t.is_contingent_perp_slot(i);
                if p.is_active != 0
                    || p.base_lots != 0
                    || p.quote_entry_micro_usdc != 0
                    || (is_cont && p.realized_pnl_micro != 0)
                {
                    a.expected_system_usdc -= p.quote_entry_micro_usdc as i128;
                    if is_cont {
                        a.expected_system_usdc -= p.realized_pnl_micro as i128;
                    }
                }
            }
            a.expected_sol_lamports = a
                .expected_sol_lamports
                .saturating_sub(t.sol_lamports as u128);
            a.expected_jito_lamports = a
                .expected_jito_lamports
                .saturating_sub(t.jitosol_lamports as u128);
        }
    }

    let acct = SvmTestAccount::new(
        pubkey,
        owner,
        is_signer != 0,
        is_writable != 0,
        lamports,
        data_len,
    );
    if !data_ptr.is_null() && data_len > 0 {
        let src = unsafe { slice::from_raw_parts(data_ptr, data_len) };
        acct.data_mut().copy_from_slice(src);
        let disc = read_disc(src);
        if disc == DISC_LIQUIDITY_VAULT && data_len == LiquidityVault::EXACT_SIZE {
            let v: &LiquidityVault = bytemuck::from_bytes(src);
            a.expected_system_usdc += v.total_equity_micro_usdc as i128;
        } else if disc == DISC_MARKET_STATE && data_len == MarketState::EXACT_SIZE {
            let m: &MarketState = bytemuck::from_bytes(src);
            a.expected_system_usdc += m.net_vault_usdc_micro() as i128;
        } else if disc == DISC_ORDERBOOK_SLAB && data_len == OrderbookSlab::EXACT_SIZE {
            let s: &OrderbookSlab = bytemuck::from_bytes(src);
            a.expected_system_usdc += s.header.micro_slab_net_vault_micro() as i128;
        } else if disc == DISC_HYPER_SIMPLEX_MARKET && data_len == HyperSimplexMarket::EXACT_SIZE {
            let hm: &HyperSimplexMarket = bytemuck::from_bytes(src);
            a.expected_system_usdc += hm.net_vault_usdc_micro() as i128;
        } else if disc == DISC_COMPACT_SLAB && data_len == CompactBinarySlab::EXACT_SIZE {
            let cs: &CompactBinarySlab = bytemuck::from_bytes(src);
            a.expected_system_usdc += cs.header.micro_slab_net_vault_micro() as i128;
        } else if disc == DISC_MARGIN_ACCOUNT && data_len == MarginAccount::EXACT_SIZE {
            let t: &MarginAccount = bytemuck::from_bytes(src);
            a.expected_system_usdc += t.usdc_balance_micro as i128;
            for (i, p) in t.perp_positions.iter().enumerate() {
                let is_cont = t.is_contingent_perp_slot(i);
                if p.is_active != 0
                    || p.base_lots != 0
                    || p.quote_entry_micro_usdc != 0
                    || (is_cont && p.realized_pnl_micro != 0)
                {
                    a.expected_system_usdc += p.quote_entry_micro_usdc as i128;
                    if is_cont {
                        a.expected_system_usdc += p.realized_pnl_micro as i128;
                    }
                }
            }
            a.expected_sol_lamports += t.sol_lamports as u128;
            a.expected_jito_lamports += t.jitosol_lamports as u128;
        }
    }
    a.accounts.insert(pubkey, acct);
    let post_s2_s3 = tracked_s2_s3_vault_spl(a);
    a.expected_system_usdc += post_s2_s3 - pre_s2_s3;
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_upsert_spl_token(
    arena: *mut SvmArena,
    pubkey_ptr: *const u8,
    mint_ptr: *const u8,
    token_owner_ptr: *const u8,
    amount: u64,
    is_writable: u8,
) -> i32 {
    if arena.is_null()
        || pubkey_ptr.is_null()
        || mint_ptr.is_null()
        || token_owner_ptr.is_null()
    {
        return -1;
    }
    let a = unsafe { &mut *arena };
    let mut pubkey = [0u8; 32];
    let mut mint = [0u8; 32];
    let mut token_owner = [0u8; 32];
    pubkey.copy_from_slice(unsafe { slice::from_raw_parts(pubkey_ptr, 32) });
    mint.copy_from_slice(unsafe { slice::from_raw_parts(mint_ptr, 32) });
    token_owner.copy_from_slice(unsafe { slice::from_raw_parts(token_owner_ptr, 32) });

    let acct = SvmTestAccount::new_spl_token(pubkey, mint, token_owner, amount, is_writable != 0);
    a.accounts.insert(pubkey, acct);
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_remove_account(
    arena: *mut SvmArena,
    pubkey_ptr: *const u8,
) -> i32 {
    if arena.is_null() || pubkey_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &mut *arena };
    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(unsafe { slice::from_raw_parts(pubkey_ptr, 32) });
    let pre_s2_s3 = tracked_s2_s3_vault_spl(a);
    if let Some(old) = a.accounts.remove(&pubkey) {
        let old_data = old.data();
        let old_disc = read_disc(old_data);
        if old_disc == DISC_LIQUIDITY_VAULT && old_data.len() == LiquidityVault::EXACT_SIZE {
            let v: &LiquidityVault = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= v.total_equity_micro_usdc as i128;
        } else if old_disc == DISC_MARKET_STATE && old_data.len() == MarketState::EXACT_SIZE {
            let m: &MarketState = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= m.net_vault_usdc_micro() as i128;
        } else if old_disc == DISC_ORDERBOOK_SLAB && old_data.len() == OrderbookSlab::EXACT_SIZE {
            let s: &OrderbookSlab = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= s.header.micro_slab_net_vault_micro() as i128;
        } else if old_disc == DISC_HYPER_SIMPLEX_MARKET
            && old_data.len() == HyperSimplexMarket::EXACT_SIZE
        {
            let hm: &HyperSimplexMarket = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= hm.net_vault_usdc_micro() as i128;
        } else if old_disc == DISC_COMPACT_SLAB && old_data.len() == CompactBinarySlab::EXACT_SIZE {
            let cs: &CompactBinarySlab = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= cs.header.micro_slab_net_vault_micro() as i128;
        } else if old_disc == DISC_MARGIN_ACCOUNT && old_data.len() == MarginAccount::EXACT_SIZE {
            let t: &MarginAccount = bytemuck::from_bytes(old_data);
            a.expected_system_usdc -= t.usdc_balance_micro as i128;
            for (i, p) in t.perp_positions.iter().enumerate() {
                let is_cont = t.is_contingent_perp_slot(i);
                if p.is_active != 0
                    || p.base_lots != 0
                    || p.quote_entry_micro_usdc != 0
                    || (is_cont && p.realized_pnl_micro != 0)
                {
                    a.expected_system_usdc -= p.quote_entry_micro_usdc as i128;
                    if is_cont {
                        a.expected_system_usdc -= p.realized_pnl_micro as i128;
                    }
                }
            }
            a.expected_sol_lamports = a
                .expected_sol_lamports
                .saturating_sub(t.sol_lamports as u128);
            a.expected_jito_lamports = a
                .expected_jito_lamports
                .saturating_sub(t.jitosol_lamports as u128);
        }
        let post_s2_s3 = tracked_s2_s3_vault_spl(a);
        a.expected_system_usdc += post_s2_s3 - pre_s2_s3;
        return 1;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_get_account_len(
    arena: *const SvmArena,
    pubkey_ptr: *const u8,
) -> i64 {
    if arena.is_null() || pubkey_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &*arena };
    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(unsafe { slice::from_raw_parts(pubkey_ptr, 32) });
    match a.accounts.get(&pubkey) {
        Some(acct) => acct.data().len() as i64,
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_get_account_lamports(
    arena: *const SvmArena,
    pubkey_ptr: *const u8,
) -> i64 {
    if arena.is_null() || pubkey_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &*arena };
    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(unsafe { slice::from_raw_parts(pubkey_ptr, 32) });
    match a.accounts.get(&pubkey) {
        Some(acct) => (acct.lamports().min(i64::MAX as u64)) as i64,
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_get_account_owner(
    arena: *const SvmArena,
    pubkey_ptr: *const u8,
    out_owner_ptr: *mut u8,
) -> i32 {
    if arena.is_null() || pubkey_ptr.is_null() || out_owner_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &*arena };
    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(unsafe { slice::from_raw_parts(pubkey_ptr, 32) });
    let Some(acct) = a.accounts.get(&pubkey) else {
        return -1;
    };
    let owner = unsafe {
        let hdr = core::mem::transmute::<AccountInfo, *const RawSvmAccountHeader>(
            acct.as_account_info(),
        );
        (*hdr).owner
    };
    let out = unsafe { slice::from_raw_parts_mut(out_owner_ptr, 32) };
    out.copy_from_slice(&owner);
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_read_account(
    arena: *const SvmArena,
    pubkey_ptr: *const u8,
    out_ptr: *mut u8,
    max_len: usize,
) -> i64 {
    if arena.is_null() || pubkey_ptr.is_null() || out_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &*arena };
    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(unsafe { slice::from_raw_parts(pubkey_ptr, 32) });
    let Some(acct) = a.accounts.get(&pubkey) else {
        return -1;
    };
    let data = acct.data();
    let n = data.len().min(max_len);
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, n) };
    out.copy_from_slice(&data[..n]);
    n as i64
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_list_accounts_by_disc(
    arena: *const SvmArena,
    disc: u64,
    out_pubkeys_ptr: *mut u8,
    max_count: usize,
) -> usize {
    if arena.is_null() || out_pubkeys_ptr.is_null() || max_count == 0 {
        return 0;
    }
    let a = unsafe { &*arena };
    let out = unsafe { slice::from_raw_parts_mut(out_pubkeys_ptr, max_count * 32) };
    let mut count = 0usize;
    for (pk, acct) in &a.accounts {
        if read_disc(acct.data()) == disc {
            out[count * 32..(count + 1) * 32].copy_from_slice(pk);
            count += 1;
            if count >= max_count {
                break;
            }
        }
    }
    count
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_exec_tx(
    arena: *mut SvmArena,
    tx_buf_ptr: *const u8,
    tx_buf_len: usize,
) -> i32 {
    if arena.is_null() || tx_buf_ptr.is_null() || tx_buf_len == 0 {
        return -1;
    }
    let a = unsafe { &mut *arena };
    a.clear_error();
    let buf = unsafe { slice::from_raw_parts(tx_buf_ptr, tx_buf_len) };
    let ixs = match parse_tx_buffer(buf) {
        Ok(v) => v,
        Err(msg) => {
            a.set_error(1, &msg);
            return -1;
        }
    };

    // Snapshot all accounts touched by any instruction for atomic rollback on failure
    let mut touched_keys: Vec<Pubkey> = Vec::new();
    for ix in &ixs {
        for m in &ix.metas {
            if !touched_keys.contains(&m.pubkey) {
                touched_keys.push(m.pubkey);
            }
        }
    }
    let has_ed25519 = ixs.iter().any(|ix| ix.program_id == ED25519_PROGRAM_ID);
    if has_ed25519 && !touched_keys.contains(&SYSVAR_INSTRUCTIONS_ID) {
        touched_keys.push(SYSVAR_INSTRUCTIONS_ID);
    }

    let mut snapshots: Vec<AccountSnapshot> = Vec::with_capacity(touched_keys.len());
    for pk in &touched_keys {
        if let Some(acct) = a.accounts.get(pk) {
            let (is_s, is_w) = read_account_flags(acct);
            let owner = unsafe {
                let hdr = core::mem::transmute::<AccountInfo, *const RawSvmAccountHeader>(
                    acct.as_account_info(),
                );
                (*hdr).owner
            };
            snapshots.push(AccountSnapshot {
                key: *pk,
                owner,
                lamports: acct.lamports(),
                is_signer: is_s,
                is_writable: is_w,
                data: acct.data().to_vec(),
            });
        }
    }
    let prev_expected_usdc = a.expected_system_usdc;
    let prev_closed_void_dust = a.closed_void_dust_micro;
    let prev_expected_sol = a.expected_sol_lamports;
    let prev_expected_jito = a.expected_jito_lamports;

    // Populate Sysvar1nstructions if the transaction contains an Ed25519 precompile ix
    if has_ed25519 {
        let sysvar_bytes = serialize_sysvar_instructions(&ixs, 0);
        let sysvar_acct = SvmTestAccount::new(
            SYSVAR_INSTRUCTIONS_ID,
            [0u8; 32],
            false,
            false,
            1,
            sysvar_bytes.len().max(512),
        );
        sysvar_acct.data_mut()[..sysvar_bytes.len()].copy_from_slice(&sysvar_bytes);
        a.accounts.insert(SYSVAR_INSTRUCTIONS_ID, sysvar_acct);
    }

    let mut exec_err: Option<(u32, String)> = None;

    for (ix_idx, ix) in ixs.iter().enumerate() {
        if ix.program_id == ED25519_PROGRAM_ID {
            if ix.data.is_empty() {
                exec_err = Some((6019, "Empty Ed25519SigVerify payload".to_string()));
                break;
            }
            let num_sigs = ix.data[0];
            let mut valid = num_sigs > 0;
            for s in 0..num_sigs {
                if verify_ed25519_entry(&ix.data, s).is_err() {
                    valid = false;
                    break;
                }
            }
            if !valid {
                exec_err = Some((6019, "Invalid Ed25519SigVerify entry".to_string()));
                break;
            }
            continue;
        }

        let is_clearing_ix = ix.program_id == MERIDIAN_PROGRAM_ID;
        let is_structured_ix = ix.program_id == MERIDIAN_STRUCTURED_PROGRAM_ID;
        if !is_clearing_ix && !is_structured_ix {
            exec_err = Some((
                6,
                format!("Unsupported program_id in ix {ix_idx}"),
            ));
            break;
        }

        // Update current_ix_idx inside SysvarInstructions
        if has_ed25519 {
            if let Some(sys_acct) = a.accounts.get(&SYSVAR_INSTRUCTIONS_ID) {
                let d = sys_acct.data_mut();
                if d.len() >= 2 {
                    let sysvar_bytes = serialize_sysvar_instructions(&ixs, ix_idx as u16);
                    if d.len() >= sysvar_bytes.len() {
                        d[..sysvar_bytes.len()].copy_from_slice(&sysvar_bytes);
                    }
                }
            }
        }

        // Verify all referenced accounts exist
        let mut missing_pk: Option<Pubkey> = None;
        for m in &ix.metas {
            if !a.accounts.contains_key(&m.pubkey) {
                missing_pk = Some(m.pubkey);
                break;
            }
        }
        if let Some(pk) = missing_pk {
            exec_err = Some((
                9,
                format!("Account not found in SVM Arena: {pk:?}"),
            ));
            break;
        }

        // Pre-read state for conservation delta tracking on 0x01..0x4C & Stage 2/Structured/Genesis
        let parsed_op = if is_clearing_ix {
            parse_opcode(&ix.data).ok()
        } else {
            None
        };
        let pre_s2_s3_spl = tracked_s2_s3_vault_spl(a);
        let pre_structured_margin_usdc: i128 = if is_structured_ix {
            let mut seen: Vec<Pubkey> = Vec::new();
            let mut sum: i128 = 0;
            for m in &ix.metas {
                if seen.contains(&m.pubkey) {
                    continue;
                }
                seen.push(m.pubkey);
                if let Some(acct) = a.accounts.get(&m.pubkey) {
                    let d = acct.data();
                    if read_disc(d) == DISC_MARGIN_ACCOUNT && d.len() == MarginAccount::EXACT_SIZE {
                        let ma: &MarginAccount = bytemuck::from_bytes(d);
                        sum += ma.usdc_balance_micro as i128;
                    }
                }
            }
            sum
        } else {
            0
        };
        let pre_market_net_vault: Option<i128> = if let Some((op, _)) = parsed_op {
            if matches!(
                op,
                InstructionOpcode::SubmitDcrFastTrack
                    | InstructionOpcode::ChallengeDcrProposal
                    | InstructionOpcode::FinalizeDcrResolution
            ) && ix.metas.len() > 2
            {
                let mut base = a
                    .accounts
                    .get(&ix.metas[2].pubkey)
                    .filter(|acc| {
                        read_disc(acc.data()) == DISC_MARKET_STATE
                            && acc.data().len() == MarketState::EXACT_SIZE
                    })
                    .map(|acc| {
                        let m: &MarketState = bytemuck::from_bytes(acc.data());
                        m.net_vault_usdc_micro() as i128
                    });
                if matches!(op, InstructionOpcode::FinalizeDcrResolution) && ix.metas.len() > 8 {
                    if let Some(ref mut sum) = base {
                        for extra in ix.metas.iter().skip(8) {
                            if extra.pubkey == ix.metas[2].pubkey {
                                continue;
                            }
                            if let Some(acc) = a.accounts.get(&extra.pubkey) {
                                if read_disc(acc.data()) == DISC_MARKET_STATE
                                    && acc.data().len() == MarketState::EXACT_SIZE
                                {
                                    let em: &MarketState = bytemuck::from_bytes(acc.data());
                                    *sum += em.net_vault_usdc_micro() as i128;
                                }
                            }
                        }
                    }
                }
                base
            } else {
                None
            }
        } else {
            None
        };

        // Save original signer/writable flags for metas and apply tx flags
        let mut prev_flags: Vec<(Pubkey, bool, bool)> = Vec::with_capacity(ix.metas.len());
        for m in &ix.metas {
            if !prev_flags.iter().any(|(pk, _, _)| pk == &m.pubkey) {
                let acct = a.accounts.get(&m.pubkey).unwrap();
                let (s, w) = read_account_flags(acct);
                prev_flags.push((m.pubkey, s, w));
                acct.set_signer(false);
                acct.set_writable(false);
            }
        }
        for m in &ix.metas {
            let acct = a.accounts.get(&m.pubkey).unwrap();
            let (cur_s, cur_w) = read_account_flags(acct);
            acct.set_signer(cur_s || m.is_signer);
            acct.set_writable(cur_w || m.is_writable);
        }

        let mut account_infos: Vec<AccountInfo> = Vec::with_capacity(ix.metas.len());
        for m in &ix.metas {
            let acct = a.accounts.get(&m.pubkey).unwrap();
            account_infos.push(acct.as_account_info());
        }

        // Snapshot pre-tx fees/SPL-bonds for exact conservation deltas (`0x04` sweep-all & `0x47:7` SPL void refund)
        let pre_sweep_fee: u64 = if let Some((InstructionOpcode::UpdateGlobalConfig, payload)) = parsed_op {
            if let Ok(args) = decode_packed::<UpdateGlobalConfigArgs>(payload) {
                if args.action == GOV_ACTION_SWEEP_PROTOCOL_FEES && ix.metas.len() >= 4 {
                    if let Some(acct) = a.accounts.get(&ix.metas[3].pubkey) {
                        let d = acct.data();
                        let disc = read_disc(d);
                        if disc == DISC_MARKET_STATE && d.len() == MarketState::EXACT_SIZE {
                            let m = bytemuck::from_bytes::<MarketState>(d);
                            m.protocol_fee_micro_usdc()
                                .saturating_add(m.cashback_pool_micro_usdc())
                        } else if disc == DISC_HYPER_SIMPLEX_MARKET
                            && d.len() == HyperSimplexMarket::EXACT_SIZE
                        {
                            bytemuck::from_bytes::<HyperSimplexMarket>(d).protocol_fee_micro_usdc
                        } else {
                            0
                        }
                    } else {
                        0
                    }
                } else {
                    0
                }
            } else {
                0
            }
        } else {
            0
        };
        let pre_closed_hyper_void_dust: i128 =
            if let Some((InstructionOpcode::CloseAccountRent, _)) = parsed_op {
                if ix.metas.len() >= 3 {
                    if let Some(acct) = a.accounts.get(&ix.metas[2].pubkey) {
                        let d = acct.data();
                        if read_disc(d) == DISC_HYPER_SIMPLEX_MARKET
                            && d.len() == HyperSimplexMarket::EXACT_SIZE
                        {
                            bytemuck::from_bytes::<HyperSimplexMarket>(d).void_dust_micro_usdc()
                                as i128
                        } else {
                            0
                        }
                    } else {
                        0
                    }
                } else {
                    0
                }
            } else {
                0
            };
        let pre_void_spl_bonds: u64 = if let Some((InstructionOpcode::ManageMicroSlab, payload)) = parsed_op {
            if let Ok(args) = decode_packed::<meridian_core::payloads::ManageMicroSlabArgs>(payload) {
                if args.action == meridian_core::payloads::MICRO_ACTION_EMERGENCY_VOID && ix.metas.len() >= 3 {
                    if let Some(acct) = a.accounts.get(&ix.metas[2].pubkey) {
                        let d = acct.data();
                        if read_disc(d) == DISC_MARKET_STATE && d.len() == MarketState::EXACT_SIZE {
                            let m = bytemuck::from_bytes::<MarketState>(d);
                            if m.bond_in_margin == meridian_core::oracle::BOND_CUSTODY_SPL_VAULT {
                                m.proposer_bond_micro_usdc.saturating_add(m.challenger_bond_micro_usdc)
                            } else {
                                0
                            }
                        } else {
                            0
                        }
                    } else {
                        0
                    }
                } else {
                    0
                }
            } else {
                0
            }
        } else {
            0
        };

        let res = if is_clearing_ix {
            process_instruction(&MERIDIAN_PROGRAM_ID, &account_infos, &ix.data)
        } else {
            process_structured_instruction(&MERIDIAN_STRUCTURED_PROGRAM_ID, &account_infos, &ix.data)
        };

        // Reset borrow_state & restore flags
        for (pk, s, w) in &prev_flags {
            if let Some(acct) = a.accounts.get(pk) {
                reset_borrow_state(acct);
                acct.set_signer(*s);
                acct.set_writable(*w);
            }
        }

        if let Err(err) = res {
            exec_err = Some(program_error_to_code(&err));
            break;
        }

        let post_s2_s3_spl = tracked_s2_s3_vault_spl(a);
        a.expected_system_usdc += post_s2_s3_spl - pre_s2_s3_spl;
        if is_structured_ix {
            let mut seen: Vec<Pubkey> = Vec::new();
            let mut post_structured_margin_usdc: i128 = 0;
            for m in &ix.metas {
                if seen.contains(&m.pubkey) {
                    continue;
                }
                seen.push(m.pubkey);
                if let Some(acct) = a.accounts.get(&m.pubkey) {
                    let d = acct.data();
                    if read_disc(d) == DISC_MARGIN_ACCOUNT && d.len() == MarginAccount::EXACT_SIZE {
                        let ma: &MarginAccount = bytemuck::from_bytes(d);
                        post_structured_margin_usdc += ma.usdc_balance_micro as i128;
                    }
                }
            }
            a.expected_system_usdc += post_structured_margin_usdc - pre_structured_margin_usdc;
        }

        // Update expected conservation totals for external deposits/withdrawals & new markets
        if let Some((op, payload)) = parsed_op {
            match op {
                InstructionOpcode::InitMarketAndSlab => {
                    if ix.metas.len() > 2 {
                        if let Some(mkt_acct) = a.accounts.get(&ix.metas[2].pubkey) {
                            let d = mkt_acct.data();
                            if read_disc(d) == DISC_MARKET_STATE && d.len() == MarketState::EXACT_SIZE
                            {
                                let m: &MarketState = bytemuck::from_bytes(d);
                                a.expected_system_usdc += m.net_vault_usdc_micro() as i128;
                            }
                        }
                    }
                }
                InstructionOpcode::InitOrFundLiquidityVault => {
                    // Margin-backed LP deposits/withdrawals (`VaultWithdrawExt`) are internal
                    // conservation-neutral transfers between `MarginAccount` and `LiquidityVault`.
                    if payload.len() < core::mem::size_of::<InitOrFundVaultArgs>() + core::mem::size_of::<VaultWithdrawExt>() {
                        if let Ok(args) = decode_packed::<InitOrFundVaultArgs>(payload) {
                            a.expected_system_usdc += args.deposit_amount_micro_usdc as i128;
                        }
                    }
                }
                InstructionOpcode::UpdateGlobalConfig => {
                    if let Ok(args) = decode_packed::<UpdateGlobalConfigArgs>(payload) {
                        if args.action == GOV_ACTION_SWEEP_PROTOCOL_FEES && ix.metas.len() >= 4 {
                            let post_fee = if let Some(acct) = a.accounts.get(&ix.metas[3].pubkey) {
                                let d = acct.data();
                                let disc = read_disc(d);
                                if disc == DISC_MARKET_STATE && d.len() == MarketState::EXACT_SIZE {
                                    let m = bytemuck::from_bytes::<MarketState>(d);
                                    m.protocol_fee_micro_usdc()
                                        .saturating_add(m.cashback_pool_micro_usdc())
                                } else if disc == DISC_HYPER_SIMPLEX_MARKET
                                    && d.len() == HyperSimplexMarket::EXACT_SIZE
                                {
                                    bytemuck::from_bytes::<HyperSimplexMarket>(d)
                                        .protocol_fee_micro_usdc
                                } else {
                                    pre_sweep_fee
                                }
                            } else {
                                pre_sweep_fee
                            };
                            a.expected_system_usdc -= pre_sweep_fee.saturating_sub(post_fee) as i128;
                        }
                    }
                }
                InstructionOpcode::CloseAccountRent => {
                    if pre_closed_hyper_void_dust > 0 {
                        a.closed_void_dust_micro += pre_closed_hyper_void_dust;
                    }
                }
                InstructionOpcode::ManageMicroSlab => {
                    if pre_void_spl_bonds > 0 && ix.metas.len() >= 3 {
                        if let Some(acct) = a.accounts.get(&ix.metas[2].pubkey) {
                            let d = acct.data();
                            if read_disc(d) == DISC_MARKET_STATE && d.len() == MarketState::EXACT_SIZE {
                                let m = bytemuck::from_bytes::<MarketState>(d);
                                let post_bonds = m
                                    .proposer_bond_micro_usdc
                                    .saturating_add(m.challenger_bond_micro_usdc);
                                a.expected_system_usdc -=
                                    pre_void_spl_bonds.saturating_sub(post_bonds) as i128;
                            }
                        }
                    }
                }
                InstructionOpcode::DepositOrWithdrawMargin => {
                    if let Ok(args) = decode_packed::<CollateralArgs>(payload) {
                        match args.asset_id {
                            ASSET_USDC => {
                                if args.is_deposit != 0 {
                                    a.expected_system_usdc += args.amount as i128;
                                } else {
                                    a.expected_system_usdc -= args.amount as i128;
                                }
                            }
                            ASSET_SOL => {
                                if args.is_deposit != 0 {
                                    a.expected_sol_lamports += args.amount as u128;
                                } else {
                                    a.expected_sol_lamports = a
                                        .expected_sol_lamports
                                        .saturating_sub(args.amount as u128);
                                }
                            }
                            ASSET_JITOSOL => {
                                if args.is_deposit != 0 {
                                    a.expected_jito_lamports += args.amount as u128;
                                } else {
                                    a.expected_jito_lamports = a
                                        .expected_jito_lamports
                                        .saturating_sub(args.amount as u128);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                InstructionOpcode::SubmitDcrFastTrack => {
                    // If external SPL token bond path was used (accounts[3] is NOT MarginAccount),
                    // bond came from outside MarginAccount arena into MarketState.
                    if ix.metas.len() > 3 {
                        let is_margin = a
                            .accounts
                            .get(&ix.metas[3].pubkey)
                            .is_some_and(|acc| acc.data().len() == MarginAccount::EXACT_SIZE);
                        if !is_margin {
                            if let (Some(pre_net), Some(mkt_acct)) =
                                (pre_market_net_vault, a.accounts.get(&ix.metas[2].pubkey))
                            {
                                let m: &MarketState = bytemuck::from_bytes(mkt_acct.data());
                                a.expected_system_usdc +=
                                    (m.net_vault_usdc_micro() as i128) - pre_net;
                            }
                        }
                    }
                }
                InstructionOpcode::ChallengeDcrProposal => {
                    if ix.metas.len() > 3 {
                        let is_margin = a
                            .accounts
                            .get(&ix.metas[3].pubkey)
                            .is_some_and(|acc| acc.data().len() == MarginAccount::EXACT_SIZE);
                        if !is_margin {
                            if let (Some(pre_net), Some(mkt_acct)) =
                                (pre_market_net_vault, a.accounts.get(&ix.metas[2].pubkey))
                            {
                                let m: &MarketState = bytemuck::from_bytes(mkt_acct.data());
                                a.expected_system_usdc +=
                                    (m.net_vault_usdc_micro() as i128) - pre_net;
                            }
                        }
                    }
                }
                InstructionOpcode::FinalizeDcrResolution if ix.metas.len() > 4 => {
                    let is_margin = a
                        .accounts
                        .get(&ix.metas[4].pubkey)
                        .is_some_and(|acc| acc.data().len() == MarginAccount::EXACT_SIZE);
                    if !is_margin {
                        if let (Some(pre_net), Some(mkt_acct)) =
                            (pre_market_net_vault, a.accounts.get(&ix.metas[2].pubkey))
                        {
                            let m: &MarketState = bytemuck::from_bytes(mkt_acct.data());
                            let mut post_net = m.net_vault_usdc_micro() as i128;
                            if ix.metas.len() > 8 {
                                for extra in ix.metas.iter().skip(8) {
                                    if extra.pubkey == ix.metas[2].pubkey {
                                        continue;
                                    }
                                    if let Some(acc) = a.accounts.get(&extra.pubkey) {
                                        if read_disc(acc.data()) == DISC_MARKET_STATE
                                            && acc.data().len() == MarketState::EXACT_SIZE
                                        {
                                            let em: &MarketState = bytemuck::from_bytes(acc.data());
                                            post_net += em.net_vault_usdc_micro() as i128;
                                        }
                                    }
                                }
                            }
                            a.expected_system_usdc += post_net - pre_net;
                        }
                    }
                }
                _ => {}
            }
        }
    }

    if let Some((code, msg)) = exec_err {
        // Atomic rollback of all modified accounts and removal of transient accounts (`[P1-6]`)
        for pk in &touched_keys {
            if !snapshots.iter().any(|s| &s.key == pk) {
                a.accounts.remove(pk);
            }
        }
        for snap in snapshots {
            let restored = SvmTestAccount::new(
                snap.key,
                snap.owner,
                snap.is_signer,
                snap.is_writable,
                snap.lamports,
                snap.data.len(),
            );
            restored.data_mut().copy_from_slice(&snap.data);
            a.accounts.insert(snap.key, restored);
        }
        a.expected_system_usdc = prev_expected_usdc;
        a.closed_void_dust_micro = prev_closed_void_dust;
        a.expected_sol_lamports = prev_expected_sol;
        a.expected_jito_lamports = prev_expected_jito;
        a.set_error(code, &msg);
        return -(code.max(1) as i32);
    }

    a.slot += 1;
    a.sync_sysvar_clock();
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_verify_conservation(
    arena: *const SvmArena,
    out_report_ptr: *mut ConservationReport,
) -> i32 {
    if arena.is_null() || out_report_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &*arena };
    let report = compute_conservation_report(a);
    unsafe {
        *out_report_ptr = report;
    }
    if report.conservation_ok != 0 {
        0
    } else {
        -2
    }
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_sync_market_decay(
    arena: *mut SvmArena,
    market_pubkey_ptr: *const u8,
    now_ts_s: i64,
) -> i32 {
    if arena.is_null() || market_pubkey_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &mut *arena };
    let mut pk = [0u8; 32];
    pk.copy_from_slice(unsafe { slice::from_raw_parts(market_pubkey_ptr, 32) });
    let Some(acct) = a.accounts.get(&pk) else {
        return -1;
    };
    let data = acct.data_mut();
    if read_disc(data) != DISC_MARKET_STATE || data.len() != MarketState::EXACT_SIZE {
        return -2;
    }
    let m: &mut MarketState = bytemuck::from_bytes_mut(data);
    let eff_now_ts_s = if a.unix_ts_s > 0 { a.unix_ts_s } else { now_ts_s };
    sync_market_amm_decay(m, eff_now_ts_s);
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_arena_eval_span_health(
    arena: *const SvmArena,
    global_pubkey_ptr: *const u8,
    margin_pubkey_ptr: *const u8,
    now_ts_s: i64,
    out_report_ptr: *mut SpanEvalReport,
) -> i32 {
    if arena.is_null()
        || global_pubkey_ptr.is_null()
        || margin_pubkey_ptr.is_null()
        || out_report_ptr.is_null()
    {
        return -1;
    }
    let a = unsafe { &*arena };
    let now_ts_s = if a.unix_ts_s > 0 { a.unix_ts_s } else { now_ts_s };
    let mut g_pk = [0u8; 32];
    let mut m_pk = [0u8; 32];
    g_pk.copy_from_slice(unsafe { slice::from_raw_parts(global_pubkey_ptr, 32) });
    m_pk.copy_from_slice(unsafe { slice::from_raw_parts(margin_pubkey_ptr, 32) });

    let (Some(g_acct), Some(m_acct)) = (a.accounts.get(&g_pk), a.accounts.get(&m_pk)) else {
        return -1;
    };
    if read_disc(g_acct.data()) != DISC_GLOBAL_CONFIG
        || g_acct.data().len() != GlobalConfig::EXACT_SIZE
        || read_disc(m_acct.data()) != DISC_MARGIN_ACCOUNT
        || m_acct.data().len() != MarginAccount::EXACT_SIZE
    {
        return -2;
    }

    let global: &GlobalConfig = bytemuck::from_bytes(g_acct.data());
    let margin: &MarginAccount = bytemuck::from_bytes(m_acct.data());

    let mut market_refs: Vec<&MarketState> = Vec::new();
    for acct in a.accounts.values() {
        let d = acct.data();
        if read_disc(d) == DISC_MARKET_STATE && d.len() == MarketState::EXACT_SIZE {
            market_refs.push(bytemuck::from_bytes(d));
        }
    }

    let (health_init_bps, equity_init, total_init_req_micro, group_init_reqs) =
        evaluate_margin_account_span_health_with_markets(
            global,
            margin,
            &market_refs,
            now_ts_s,
            false,
        );
    let (health_maint_bps, equity_maint, total_maint_req_micro, group_maint_reqs) =
        evaluate_margin_account_span_health_with_markets(
            global,
            margin,
            &market_refs,
            now_ts_s,
            true,
        );

    let sol_spot_micro = (global.group_spot_price_q64[0].to_i128() >> 64).max(1) as u64;
    let jito_rate_bps = ((global.jitosol_exchange_rate_q64.to_i128() * 10_000) >> 64)
        .clamp(10_000, 20_000) as u16;
    let locked_i64 = (margin.locked_order_usdc_micro.min(i64::MAX as u64)) as i64;

    let weighted_coll_init_micro = value_collateral_conservative_micro(
        margin.usdc_balance_micro.saturating_add(locked_i64),
        margin.sol_lamports,
        margin.jitosol_lamports,
        sol_spot_micro,
        20,
        sol_spot_micro,
        jito_rate_bps,
        jito_rate_bps,
        global.sol_init_weight_bps,
        global.jitosol_init_weight_bps,
    );
    let weighted_coll_maint_micro = value_collateral_conservative_micro(
        margin.usdc_balance_micro.saturating_add(locked_i64),
        margin.sol_lamports,
        margin.jitosol_lamports,
        sol_spot_micro,
        20,
        sol_spot_micro,
        jito_rate_bps,
        jito_rate_bps,
        global.sol_maint_weight_bps,
        global.jitosol_maint_weight_bps,
    );

    let mut report = SpanEvalReport {
        health_init_bps,
        health_maint_bps,
        equity_micro: equity_maint,
        weighted_coll_init_micro,
        weighted_coll_maint_micro,
        unrealized_pnl_micro: equity_init.saturating_sub(weighted_coll_init_micro),
        total_init_req_micro,
        total_maint_req_micro,
        group_init_reqs,
        group_maint_reqs,
        group_spot_micro: [0; 3],
        group_worst_node_idx: [2; 3],
        group_node_counts: [5; 3],
        _pad: [0; 2],
        scenario_pnl_nodes_micro: [[0; 9]; 3],
        scenario_node_spots_micro: [[0; 9]; 3],
    };

    for g in 0..3usize {
        let s0 = (global.group_spot_price_q64[g].to_i128() >> 64).max(1) as i64;
        report.group_spot_micro[g] = s0;
        // `[G3-P0-3]`: Maintenance stress radius strictly uses EMA-smoothed `global.group_implied_vol_bps(g)`!
        let g_sigma_imp = global.group_implied_vol_bps(g);
        let r_bps = effective_stress_radius_bps(global.group_maint_radius_bps[g], g_sigma_imp, true)
            .max(100) as i64;
        let s_min = (s0 * (10_000 - r_bps)) / 10_000;
        let s_max = (s0 * (10_000 + r_bps)) / 10_000;

        let mut nodes: [i64; 9] = [
            s_min,
            (s0 * (10_000 - r_bps / 2)) / 10_000,
            s0,
            (s0 * (10_000 + r_bps / 2)) / 10_000,
            s_max,
            s0,
            s0,
            s0,
            s0,
        ];
        let mut node_count = 5usize;

        let mut perps_buf = [SpanPerpLeg::default(); MAX_PERP_SLOTS];
        let mut p_len = 0usize;
        let mut contingent_standalone_loss: i64 = 0;
        for p in &margin.perp_positions {
            if p.is_active != 0 && (p.risk_group_id as usize) == g && p.base_lots != 0 {
                let live_pm = market_refs
                    .iter()
                    .copied()
                    .find(|m| m.market_id == p.market_id && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME);
                // `[G3-P1-7]`: Mirror `clearing.rs` Event-Contingent Perp classification!
                let mut contingent_unresolved = false;
                if let Some(pm) = live_pm {
                    if pm.is_contingent_perp() {
                        let ev_id = pm.contingent_event_market_id();
                        let opt_ev = market_refs.iter().copied().find(|m| {
                            m.market_id == ev_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME
                        });
                        if let Some(ev) = opt_ev {
                            if ev.market_status == MARKET_STATUS_RESOLVED {
                                if !pm.contingent_condition_met(ev.resolved_outcome_bps) {
                                    continue; // Resolved AGAINST: voids at exact $0.00!
                                }
                            } else {
                                contingent_unresolved = true;
                            }
                        } else {
                            contingent_unresolved = true;
                        }
                    }
                }
                // `[P0-04]` + `[G3.8c-P1-3b]` + Gate 5 `#6B`/`#7`:
                // Note (`#103` P2): for `EQ_OP_FUNDING_RATE_EMA = 5`, `MarketState::index_price_q64`
                // encodes source `d_gate` (`src_depth_cap` micro-USDC << 64), NEVER an APR/USD price!
                let live_mark =
                    resolve_perp_mark_micro(p.market_id, p.cached_mark_price_q64, s0, &market_refs);
                let oi_mult = p.oi_mult_maint_bps.max(10_000);
                if let Some(pm) = live_pm.filter(|pm| pm.is_equation_market()) {
                    let eq_req = compute_equation_perp_standalone_req_micro(
                        pm,
                        p.base_lots,
                        live_mark,
                        r_bps as u16,
                        oi_mult,
                        &market_refs,
                        true,
                    );
                    contingent_standalone_loss =
                        contingent_standalone_loss.saturating_add(eq_req);
                } else if live_pm.is_some_and(|pm| pm.is_micro_slab()) {
                    let micro_r = (r_bps as u16).max(1_000) as i128;
                    let not_i128 = (p.base_lots.unsigned_abs() as i128) * (live_mark.max(1) as i128);
                    let req_i128 = (not_i128 * micro_r * (oi_mult as i128)) / 100_000_000;
                    contingent_standalone_loss = contingent_standalone_loss
                        .saturating_add(req_i128.clamp(0, i64::MAX as i128) as i64);
                } else if contingent_unresolved {
                    let not_i128 = (p.base_lots.unsigned_abs() as i128) * (live_mark.max(1) as i128);
                    let req_i128 =
                        (not_i128 * (r_bps.max(100) as i128) * (oi_mult as i128)) / 100_000_000;
                    contingent_standalone_loss = contingent_standalone_loss
                        .saturating_add(req_i128.clamp(0, i64::MAX as i128) as i64);
                } else {
                    perps_buf[p_len] = SpanPerpLeg {
                        base_lots: p.base_lots,
                        mark_price_micro: live_mark,
                        oi_mult_bps: oi_mult,
                    };
                    p_len += 1;
                }
            }
        }

        let mut outcomes_buf = [SpanOutcomeLeg::default(); MAX_OUTCOME_SLOTS];
        let mut o_len = 0usize;
        let mut cliff_injected_mask = 0u64;
        for o in &margin.outcome_positions {
            let is_macro_corner =
                (o.risk_group_id as usize) >= 3 || o.parametric_strike_q64.to_i128() < (2i128 << 64);
            if o.is_active != 0 && (o.risk_group_id as usize) == g && !is_macro_corner {
                let opt_mkt = market_refs
                    .iter()
                    .copied()
                    .find(|m| m.market_id == o.market_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME);
                let is_resolved = opt_mkt.is_some_and(|m| m.market_status == MARKET_STATUS_RESOLVED);
                let eff_exp_ts = opt_mkt.map_or(o.expiry_ts_s, |m| m.expiry_ts_s);
                let is_expired_unsettled = !is_resolved && eff_exp_ts > 0 && now_ts_s >= eff_exp_ts;
                if is_resolved || is_expired_unsettled {
                    continue;
                }

                let k_micro = (o.parametric_strike_q64.to_i128() >> 64)
                    .clamp(1, i64::MAX as i128) as i64;
                if p_len > 0 && node_count + 2 <= 9 && k_micro >= s_min && k_micro <= s_max {
                    nodes[node_count] = (k_micro - 1).max(1);
                    nodes[node_count + 1] = k_micro.saturating_add(1);
                    node_count += 2;
                    cliff_injected_mask |= 1u64 << o_len;
                }
                let live_prob_bps = opt_mkt
                    .map(|m| ((m.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16)
                    .unwrap_or_else(|| o.cached_mark_prob_bps.clamp(1, 9_999));
                let is_collar = o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR;
                let (drifted_floor_bps, collar_mark) = if is_collar {
                    let df = if let Some(m) = opt_mkt {
                        compute_live_collar_drift(o, m.cum_tail_funding_q64.to_i128()).1
                    } else {
                        o.collar_floor_bps
                    };
                    let yes_l = o.yes_lots.max(0) as i128;
                    let net_bps = live_prob_bps.saturating_sub(df) as i128;
                    (df, (yes_l * net_bps * 100).clamp(0, i64::MAX as i128) as u64)
                } else {
                    (0u16, 0u64)
                };
                outcomes_buf[o_len] = SpanOutcomeLeg {
                    yes_lots: o.yes_lots,
                    no_lots: o.no_lots,
                    strike_price_micro: k_micro,
                    mark_prob_bps: live_prob_bps,
                    collar_floor_bps: drifted_floor_bps,
                    phi_z_bps: o.cached_phi_z_bps.max(100),
                    expiry_ts_s: eff_exp_ts,
                    comparison_op: o.comparison_op,
                    is_tranched_collar: is_collar,
                    remaining_trader_coll_micro: collar_mark,
                    pyth_lazer_feed_id: opt_mkt.map_or(0, |m| m.pyth_lazer_feed_id),
                };
                o_len += 1;
            }
        }

        // `[G3-P1-7]`: Use exact `frechet_simplex_cohort_loss_micro` on out-of-band / pure outcomes!
        let mut oob_buf = [SpanOutcomeLeg::default(); MAX_OUTCOME_SLOTS];
        let mut oob_len = 0usize;
        for (idx, o) in outcomes_buf.iter().enumerate().take(o_len) {
            if p_len == 0 || (cliff_injected_mask & (1u64 << idx)) == 0 {
                oob_buf[oob_len] = *o;
                oob_len += 1;
            }
        }
        let out_of_band_loss = frechet_simplex_cohort_loss_micro(&oob_buf[..oob_len])
            .saturating_add(contingent_standalone_loss);

        report.group_node_counts[g] = node_count as u8;
        report.scenario_node_spots_micro[g] = nodes;

        let mut worst_loss = i64::MIN;
        let mut worst_idx = 2u8;
        for (n_idx, &s_node) in nodes.iter().enumerate().take(node_count) {
            let mut pnl: i64 = -out_of_band_loss;
            for perp in &perps_buf[..p_len] {
                let eff_mark = perp.mark_price_micro.max(1) as i128;
                let leg_pnl = ((perp.base_lots as i128) * eff_mark * ((s_node - s0) as i128))
                    / (s0.max(1) as i128);
                let leg_pnl_i64 = leg_pnl.clamp(i64::MIN as i128 + 1, i64::MAX as i128) as i64;
                pnl = pnl.saturating_add(leg_pnl_i64);
            }
            if p_len > 0 {
                for (k_idx, o) in outcomes_buf.iter().enumerate().take(o_len) {
                    if (cliff_injected_mask & (1u64 << k_idx)) == 0 {
                        continue;
                    }
                    let net_yes = (o.yes_lots as i128) - (o.no_lots as i128);
                    if net_yes != 0 {
                        let above = if o.comparison_op == 0 {
                            s_node > o.strike_price_micro
                        } else {
                            s_node < o.strike_price_micro
                        };
                        let target_prob_bps: i128 = if above { 10_000 } else { 0 };
                        let raw = if o.is_tranched_collar {
                            let yes_pos = o.yes_lots.max(0) as i128;
                            if target_prob_bps == 10_000 {
                                let eff_mark_bps = o.mark_prob_bps.max(o.collar_floor_bps) as i128;
                                yes_pos * (10_000i128.saturating_sub(eff_mark_bps)) * 100
                            } else {
                                -(o.remaining_trader_coll_micro as i128)
                            }
                        } else {
                            net_yes * (target_prob_bps - (o.mark_prob_bps as i128)) * 100
                        };
                        let adj_i128 = if raw >= 0 {
                            let tau_rem = o.expiry_ts_s.saturating_sub(now_ts_s);
                            let kappa = pin_risk_decay_factor_bps(tau_rem, 86_400) as i128;
                            (raw * kappa) / 10_000
                        } else if o.is_tranched_collar {
                            raw.max(-(o.remaining_trader_coll_micro as i128))
                        } else {
                            raw
                        };
                        let adj = adj_i128.clamp(i64::MIN as i128 + 1, i64::MAX as i128) as i64;
                        pnl = pnl.saturating_add(adj);
                    }
                }
            }
            report.scenario_pnl_nodes_micro[g][n_idx] = pnl;
            let loss = pnl.saturating_neg();
            if loss > worst_loss {
                worst_loss = loss;
                worst_idx = n_idx as u8;
            }
        }
        report.group_worst_node_idx[g] = worst_idx;
    }

    unsafe {
        *out_report_ptr = report;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_math_sample_pm_amm_curve(
    arena: *const SvmArena,
    market_pubkey_ptr: *const u8,
    now_ts_s: i64,
    out_ptr: *mut PmAmmCurveSample,
) -> i32 {
    if arena.is_null() || market_pubkey_ptr.is_null() || out_ptr.is_null() {
        return -1;
    }
    let a = unsafe { &*arena };
    let mut pk = [0u8; 32];
    pk.copy_from_slice(unsafe { slice::from_raw_parts(market_pubkey_ptr, 32) });
    let Some(acct) = a.accounts.get(&pk) else {
        return -1;
    };
    if read_disc(acct.data()) != DISC_MARKET_STATE || acct.data().len() != MarketState::EXACT_SIZE
    {
        return -2;
    }
    let m: &MarketState = bytemuck::from_bytes(acct.data());
    if m.instrument_kind != INSTRUMENT_BINARY_OUTCOME || m.amm_l_eff_q64.to_i128() <= 0 {
        return -3;
    }

    // `[G3.8c-P1-4b]`: Apply `OR-pm-AMM` `delta = m.or_z_offset_q64()` (`shifted_score_z_q64`)
    // AND directional `compute_asymmetric_fee_bps` whenever `m.or_asym_fee_enabled()`!
    let x_q = m.amm_yes_reserve_q64.to_i128();
    let y_q = m.amm_no_reserve_q64.to_i128();
    let l_q = m.amm_l_eff_q64.to_i128();
    let delta_q = m.or_z_offset_q64();
    let or_enabled = m.or_pm_amm_enabled();
    let z_inv = div_q64_floor(y_q - x_q, l_q.max(1)).clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let z_q = if delta_q != 0 {
        shifted_score_z_q64(x_q, y_q, l_q, delta_q)
    } else {
        m.amm_score_z_q64.to_i128()
    };
    let eff_now_ts_s = if a.unix_ts_s > 0 { a.unix_ts_s } else { now_ts_s };
    let tau_s = (m.expiry_ts_s - eff_now_ts_s).max(60);
    let (f_ask_bps, f_bid_bps) = if m.or_asym_fee_enabled() {
        (
            compute_asymmetric_fee_bps(
                m.amm_f_base_bps.max(10),
                m.or_rebal_fee_bps(),
                m.or_skew_slope_bps(),
                tau_s,
                z_inv,
                z_inv,
                true,
            ),
            compute_asymmetric_fee_bps(
                m.amm_f_base_bps.max(10),
                m.or_rebal_fee_bps(),
                m.or_skew_slope_bps(),
                tau_s,
                z_inv,
                z_inv,
                false,
            ),
        )
    } else {
        let fb = compute_dynamic_fee_bps(m.amm_f_base_bps.max(10), tau_s, 0);
        (fb, fb)
    };
    let f_ask_q = bps_to_q64(f_ask_bps);
    let f_bid_q = bps_to_q64(f_bid_bps);
    let f_bps = f_ask_bps.max(f_bid_bps);
    let tau_taker_q = bps_to_q64(m.base_taker_fee_bps);

    let (_, cdf_pos, _) = normal_pdf_cdf_q64(z_q);
    let ask_eff_q = amm_effective_ask_price_q64(z_q, f_ask_q);
    let bid_eff_q = amm_effective_bid_price_q64(z_q, f_bid_q);

    let q64_to_bps = |q: i128| -> u16 {
        (((q.clamp(0, ONE_Q64) * 10_000) + (ONE_Q64 >> 1)) >> 64).clamp(1, 9_999) as u16
    };

    let mut sample = PmAmmCurveSample {
        amm_ask_eff_bps: q64_to_bps(ask_eff_q),
        amm_bid_eff_bps: q64_to_bps(bid_eff_q),
        amm_prob_bps: q64_to_bps(cdf_pos),
        amm_dyn_fee_bps: f_bps,
        ask_cumulative_lots: [0; 100],
        bid_cumulative_lots: [0; 100],
        ask_bucket_lots: [0; 100],
        bid_bucket_lots: [0; 100],
    };

    // Sample 100 x 100-bps (1 cent) buckets from 0..9900 bps (1..=9999)
    let mut prev_ask_cum = 0u64;
    let mut prev_bid_cum = 0u64;
    for b in 0..100usize {
        // Ask side: tick price = (b + 1) * 100 (up to 9999)
        let ask_tick_bps = (((b + 1) * 100) as u16).min(9_999);
        if ask_tick_bps >= sample.amm_ask_eff_bps {
            let p_q = bps_to_q64(ask_tick_bps);
            let z_t = amm_target_score_for_clob_ask_q64(p_q, f_ask_q, tau_taker_q);
            let yes_out_q = if or_enabled || delta_q != 0 {
                if z_t > z_q {
                    segment_score_step_lots_q64(z_q, z_t, l_q)
                } else {
                    0
                }
            } else {
                let (_, _, out_q, _) = segment_buy_yes_capacity_q64(x_q, y_q, z_t, l_q, f_ask_q);
                out_q
            };
            let cum = (yes_out_q >> 64).max(0) as u64;
            let bucket = cum.saturating_sub(prev_ask_cum);
            sample.ask_cumulative_lots[b] = cum;
            sample.ask_bucket_lots[b] = bucket;
            prev_ask_cum = cum;
        }
    }

    for b in (0..100usize).rev() {
        let bid_tick_bps = ((b * 100) as u16).max(1);
        if bid_tick_bps <= sample.amm_bid_eff_bps {
            let p_q = bps_to_q64(bid_tick_bps);
            let z_t = amm_target_score_for_clob_bid_q64(p_q, f_bid_q, tau_taker_q);
            let yes_in_q = if or_enabled || delta_q != 0 {
                if z_t < z_q {
                    segment_score_step_lots_q64(z_q, z_t, l_q)
                } else {
                    0
                }
            } else {
                let (_, _, in_q, _) = segment_sell_yes_capacity_q64(x_q, y_q, z_t, l_q, f_bid_q);
                in_q
            };
            let cum = (yes_in_q >> 64).max(0) as u64;
            let bucket = cum.saturating_sub(prev_bid_cum);
            sample.bid_cumulative_lots[b] = cum;
            sample.bid_bucket_lots[b] = bucket;
            prev_bid_cum = cum;
        }
    }

    unsafe {
        *out_ptr = sample;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_math_prob_cone_bps(
    z_lo: u64,
    z_hi: i64,
    tau_rem_s: i64,
    horizon_s: i64,
    out_points_bps: *mut u16,
) -> i32 {
    // Outputs 5 u16s: [median, +1sigma, -1sigma, +2sigma, -2sigma] in bps (1..9999)
    if out_points_bps.is_null() {
        return -1;
    }
    let z_t = ((z_hi as i128) << 64) | (z_lo as i128);
    let t_rem = tau_rem_s.max(60) as u128;
    let h = horizon_s.clamp(0, tau_rem_s.max(60) - 1) as u128;
    let t_future = (t_rem - h).max(1);

    // sqrt(t_rem / t_future) and sqrt(h / t_future) in Q64.64 via u128 isqrt
    let scale_num_q32 = meridian_math::isqrt_u128((t_rem << 64) / t_future);
    let sigma_shift_q32 = meridian_math::isqrt_u128((h << 64) / t_future);
    let z_proj_base = (z_t * (scale_num_q32 as i128)) >> 32;
    let one_sigma_q = (sigma_shift_q32 as i128) << 32;

    let to_bps = |z: i128| -> u16 {
        let (_, cdf, _) = normal_pdf_cdf_q64(z);
        (((cdf * 10_000) + (ONE_Q64 >> 1)) >> 64).clamp(1, 9_999) as u16
    };

    let out = unsafe { slice::from_raw_parts_mut(out_points_bps, 5) };
    out[0] = to_bps(z_proj_base);
    out[1] = to_bps(z_proj_base + one_sigma_q);
    out[2] = to_bps(z_proj_base - one_sigma_q);
    out[3] = to_bps(z_proj_base + (one_sigma_q * 2));
    out[4] = to_bps(z_proj_base - (one_sigma_q * 2));
    0
}

#[no_mangle]
pub unsafe extern "C" fn meridian_math_normal_cdf_bps(z_lo: u64, z_hi: i64) -> u16 {
    let z = ((z_hi as i128) << 64) | (z_lo as i128);
    let (_, cdf, _) = normal_pdf_cdf_q64(z);
    (((cdf * 10_000) + (ONE_Q64 >> 1)) >> 64).clamp(1, 9_999) as u16
}

#[no_mangle]
pub unsafe extern "C" fn meridian_math_normal_ppf_q64(prob_bps: u16, out_q64_ptr: *mut u8) -> i32 {
    if out_q64_ptr.is_null() {
        return -1;
    }
    let p_q = bps_to_q64(prob_bps.clamp(1, 9_999));
    let z_q = normal_ppf_q64(p_q);
    let lo = z_q as u64;
    let hi = (z_q >> 64) as i64;
    let out = unsafe { slice::from_raw_parts_mut(out_q64_ptr, 16) };
    out[0..8].copy_from_slice(&lo.to_le_bytes());
    out[8..16].copy_from_slice(&hi.to_le_bytes());
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arena_tracks_live_account_lamports_and_conservation() {
        let arena = meridian_arena_create();
        assert!(!arena.is_null());
        unsafe {
            let owner_pk = [0x42u8; 32];
            assert_eq!(meridian_arena_get_account_lamports(arena, owner_pk.as_ptr()), -1);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    owner_pk.as_ptr(),
                    SYSTEM_PROGRAM_ID.as_ptr(),
                    20_000_000_000,
                    1,
                    1,
                    core::ptr::null(),
                    0,
                ),
                0
            );
            assert_eq!(
                meridian_arena_get_account_lamports(arena, owner_pk.as_ptr()),
                20_000_000_000
            );
            let mut rep: ConservationReport = core::mem::zeroed();
            assert_eq!(meridian_arena_verify_conservation(arena, &mut rep), 0);
            assert_eq!(rep.conservation_ok, 1);
            assert_eq!(rep.drift_micro_usdc, 0);
            meridian_arena_destroy(arena);
        }
    }

    #[test]
    fn gate3_8a_simplex_0x45_and_equation_0x01_zero_drift_in_svm_bridge() {
        use meridian_core::payloads::{
            encode_instruction_with_opcode, ConvertNegRiskSimplexArgs, HybridTradeArgs,
            InitGlobalArgs, InitMarketArgs, MarketEquationInitExt, SimplexMarketInitExt,
            TIF_IMMEDIATE_OR_CANCEL,
        };
        use meridian_core::state::{
            INSTRUMENT_LINEAR_PERP, RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PERPETUAL,
        };
        use meridian_core::{
            GLOBAL_CONFIG_SIZE, MARGIN_ACCOUNT_SIZE, MARKET_STATE_SIZE, ORDERBOOK_SLAB_SIZE,
            SEED_GLOBAL_CONFIG, SEED_MARGIN, SEED_MARKET_STATE, SEED_MARKET_VAULT, SEED_SLAB,
        };
        use meridian_math::EQ_OP_RATIO;

        fn pack_single_ix(metas: &[([u8; 32], bool, bool)], data: &[u8]) -> Vec<u8> {
            let mut tx = Vec::new();
            tx.push(1u8);
            tx.extend_from_slice(&MERIDIAN_PROGRAM_ID);
            tx.push(metas.len() as u8);
            for &(pk, s, w) in metas {
                tx.extend_from_slice(&pk);
                tx.push(u8::from(s));
                tx.push(u8::from(w));
            }
            tx.extend_from_slice(&(data.len() as u16).to_le_bytes());
            tx.extend_from_slice(data);
            tx
        }

        fn make_spl_bytes(mint: [u8; 32], owner: [u8; 32], amount: u64) -> [u8; 165] {
            let mut d = [0u8; 165];
            d[0..32].copy_from_slice(&mint);
            d[32..64].copy_from_slice(&owner);
            d[64..72].copy_from_slice(&amount.to_le_bytes());
            d[108] = 1;
            d
        }

        let arena = meridian_arena_create();
        assert!(!arena.is_null());
        unsafe {
            let admin = [1u8; 32];
            let trader = [2u8; 32];
            let keeper = [3u8; 32];
            let usdc_mint = [4u8; 32];
            let jito_mint = [5u8; 32];
            let ins_vault = [17u8; 32];
            let admin_usdc = [18u8; 32];
            let trader_usdc = [19u8; 32];
            let keeper_usdc = [20u8; 32];

            let (global_pk, global_bump) =
                derive_pda(&[SEED_GLOBAL_CONFIG], &MERIDIAN_PROGRAM_ID).unwrap();
            let (t_m_pk, _) =
                derive_pda(&[SEED_MARGIN, &trader, &0u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID)
                    .unwrap();
            let (k_m_pk, _) =
                derive_pda(&[SEED_MARGIN, &keeper, &0u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID)
                    .unwrap();

            for pk in [admin, trader, keeper] {
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        SYSTEM_PROGRAM_ID.as_ptr(),
                        10_000_000_000,
                        1,
                        1,
                        core::ptr::null(),
                        0,
                    ),
                    0
                );
            }
            let z_global = vec![0u8; GLOBAL_CONFIG_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    global_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_global.as_ptr(),
                    z_global.len(),
                ),
                0
            );
            let z_margin = vec![0u8; MARGIN_ACCOUNT_SIZE];
            for mp in [t_m_pk, k_m_pk] {
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        mp.as_ptr(),
                        MERIDIAN_PROGRAM_ID.as_ptr(),
                        10_000_000,
                        0,
                        1,
                        z_margin.as_ptr(),
                        z_margin.len(),
                    ),
                    0
                );
            }
            for (pk, owner, amt) in [
                (ins_vault, global_pk, 0u64),
                (admin_usdc, admin, 500_000_000_000u64),
                (trader_usdc, trader, 100_000_000_000u64),
                (keeper_usdc, keeper, 100_000_000_000u64),
            ] {
                let d = make_spl_bytes(usdc_mint, owner, amt);
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        SPL_TOKEN_PROGRAM_ID.as_ptr(),
                        2_039_280,
                        0,
                        1,
                        d.as_ptr(),
                        d.len(),
                    ),
                    0
                );
            }

            // 1. 0x00 InitGlobalConfig
            let mut ix_buf = [0u8; 512];
            let n00 = encode_instruction_with_opcode(
                InstructionOpcode::InitGlobalConfig,
                &InitGlobalArgs {
                    usdc_mint,
                    jitosol_mint: jito_mint,
                    jito_stake_pool: [6u8; 32],
                    insurance_vault: ins_vault,
                    pyth_lazer_storage: [7u8; 32],
                    dcr_council_merkle_root: [8u8; 32],
                    group_spot_micro_usdc: [200_000_000, 90_000_000_000, 4_000_000_000],
                    group_maint_radius_bps: [300, 250, 250],
                    group_init_radius_bps: [800, 600, 600],
                    sol_lazer_feed_id: 6,
                    sol_maint_weight_bps: 9_250,
                    sol_init_weight_bps: 8_500,
                    jitosol_maint_weight_bps: 9_000,
                    jitosol_init_weight_bps: 8_000,
                    tee_quorum_threshold: 3,
                    bump: global_bump,
                    _pad: [0; 6],
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx00 = pack_single_ix(&[(admin, true, true), (global_pk, false, true)], &ix_buf[..n00]);
            assert_eq!(meridian_arena_exec_tx(arena, tx00.as_ptr(), tx00.len()), 0);

            // 2. Deposit USDC for trader & keeper via 0x42
            for (u_pk, m_pk, u_tok) in [(trader, t_m_pk, trader_usdc), (keeper, k_m_pk, keeper_usdc)] {
                let n42 = encode_instruction_with_opcode(
                    InstructionOpcode::DepositOrWithdrawMargin,
                    &CollateralArgs {
                        is_deposit: 1,
                        asset_id: ASSET_USDC,
                        amount: 50_000_000_000,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let tx42 = pack_single_ix(
                    &[
                        (u_pk, true, false),
                        (global_pk, false, true),
                        (m_pk, false, true),
                        (u_tok, false, true),
                        (ins_vault, false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n42],
                );
                assert_eq!(meridian_arena_exec_tx(arena, tx42.as_ptr(), tx42.len()), 0);
            }

            // 3. Init 3-leg Simplex group (ids 10, 11, 12; 103 B `0x01`) + 1 RATIO Equation Perp (id 20; 105 B `0x01`)
            let z_mkt = vec![0u8; MARKET_STATE_SIZE];
            let z_slab = vec![0u8; ORDERBOOK_SLAB_SIZE];
            let mut leg_pks = [[0u8; 32]; 3];
            let mut leg_slabs = [[0u8; 32]; 3];
            for idx in 0..3usize {
                let id = (10 + idx) as u16;
                let (m_pk, mb) =
                    derive_pda(&[SEED_MARKET_STATE, &id.to_le_bytes()], &MERIDIAN_PROGRAM_ID)
                        .unwrap();
                let (s_pk, sb) =
                    derive_pda(&[SEED_SLAB, &id.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
                let (v_pk, vb) =
                    derive_pda(&[SEED_MARKET_VAULT, &id.to_le_bytes()], &MERIDIAN_PROGRAM_ID)
                        .unwrap();
                leg_pks[idx] = m_pk;
                leg_slabs[idx] = s_pk;
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        m_pk.as_ptr(),
                        MERIDIAN_PROGRAM_ID.as_ptr(),
                        10_000_000,
                        0,
                        1,
                        z_mkt.as_ptr(),
                        z_mkt.len(),
                    ),
                    0
                );
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        s_pk.as_ptr(),
                        MERIDIAN_PROGRAM_ID.as_ptr(),
                        950_000_000,
                        0,
                        1,
                        z_slab.as_ptr(),
                        z_slab.len(),
                    ),
                    0
                );
                let vd = make_spl_bytes(usdc_mint, global_pk, 0);
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        v_pk.as_ptr(),
                        SPL_TOKEN_PROGRAM_ID.as_ptr(),
                        2_039_280,
                        0,
                        1,
                        vd.as_ptr(),
                        vd.len(),
                    ),
                    0
                );
                let n01 = encode_instruction_with_opcode(
                    InstructionOpcode::InitMarketAndSlab,
                    &InitMarketArgs {
                        market_id: id,
                        instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                        risk_group_id: 255,
                        resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                        comparison_op: 0,
                        bump: mb,
                        vault_bump: vb,
                        slab_bump: sb,
                        _pad0: [0; 3],
                        pyth_lazer_feed_id: 0,
                        base_taker_fee_bps: 10,
                        base_maker_rebate_bps: -2,
                        amm_f_base_bps: 15,
                        init_mark_prob_or_price_bps: 3_333,
                        lot_size_micro_usdc: 1_000_000,
                        expiry_ts_s: 1_700_086_400,
                        parametric_strike_micro_usdc: 0,
                        amm_initial_l_lots: 3_000,
                        init_d_eff_micro_usdc: 50_000_000_000,
                        resolution_spec_hash: [(0xC0 + idx) as u8; 32],
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let sx = SimplexMarketInitExt {
                    simplex_group_id: 9,
                    simplex_n_outcomes: 3,
                    simplex_outcome_idx: idx as u8,
                    simplex_anchor_market_id: 10,
                };
                core::ptr::copy_nonoverlapping(
                    &sx as *const _ as *const u8,
                    ix_buf[n01..].as_mut_ptr(),
                    6,
                );
                let tx01 = pack_single_ix(
                    &[
                        (admin, true, true),
                        (global_pk, false, true),
                        (m_pk, false, true),
                        (s_pk, false, true),
                        (v_pk, false, true),
                        (admin_usdc, false, true),
                        (ins_vault, false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n01 + 6],
                );
                assert_eq!(meridian_arena_exec_tx(arena, tx01.as_ptr(), tx01.len()), 0);
            }

            // Init RATIO Equation Perp (105 B `0x01`)
            let (eq_m, eq_mb) =
                derive_pda(&[SEED_MARKET_STATE, &20u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID)
                    .unwrap();
            let (eq_s, eq_sb) =
                derive_pda(&[SEED_SLAB, &20u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let (eq_v, eq_vb) =
                derive_pda(&[SEED_MARKET_VAULT, &20u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID)
                    .unwrap();
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    eq_m.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_mkt.as_ptr(),
                    z_mkt.len(),
                ),
                0
            );
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    eq_s.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    950_000_000,
                    0,
                    1,
                    z_slab.as_ptr(),
                    z_slab.len(),
                ),
                0
            );
            let eq_vd = make_spl_bytes(usdc_mint, global_pk, 0);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    eq_v.as_ptr(),
                    SPL_TOKEN_PROGRAM_ID.as_ptr(),
                    2_039_280,
                    0,
                    1,
                    eq_vd.as_ptr(),
                    eq_vd.len(),
                ),
                0
            );
            let n01_eq = encode_instruction_with_opcode(
                InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 20,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: eq_mb,
                    vault_bump: eq_vb,
                    slab_bump: eq_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 5,
                    base_maker_rebate_bps: -1,
                    amm_f_base_bps: 0,
                    init_mark_prob_or_price_bps: 50,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 0,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 100_000_000_000,
                    resolution_spec_hash: [0u8; 32],
                },
                &mut ix_buf,
            )
            .unwrap();
            let eq_ext = MarketEquationInitExt {
                feed_b_id: 7,
                eq_op: EQ_OP_RATIO,
                linked_event_mkt_id: 0,
                scale_exp: 3,
            };
            core::ptr::copy_nonoverlapping(
                &eq_ext as *const _ as *const u8,
                ix_buf[n01_eq..].as_mut_ptr(),
                8,
            );
            let tx01_eq = pack_single_ix(
                &[
                    (admin, true, true),
                    (global_pk, false, true),
                    (eq_m, false, true),
                    (eq_s, false, true),
                    (eq_v, false, true),
                ],
                &ix_buf[..n01_eq + 8],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx01_eq.as_ptr(), tx01_eq.len()), 0);

            // 4. Skew leg 0 UP via 0x40 and execute 0x45 ConvertNegRiskSimplex!
            let n40 = encode_instruction_with_opcode(
                InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 9_900,
                    max_lots: 2_000,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx40 = pack_single_ix(
                &[
                    (trader, true, false),
                    (global_pk, false, true),
                    (leg_pks[0], false, true),
                    (leg_slabs[0], false, true),
                    (t_m_pk, false, true),
                ],
                &ix_buf[..n40],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx40.as_ptr(), tx40.len()), 0);

            let n45 = encode_instruction_with_opcode(
                InstructionOpcode::ConvertNegRiskSimplex,
                &ConvertNegRiskSimplexArgs {
                    simplex_group_id: 9,
                    n_outcomes: 3,
                    max_q_lots: 10_000,
                    min_surplus_micro_usdc: 1,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx45 = pack_single_ix(
                &[
                    (keeper, true, false),
                    (global_pk, false, true),
                    (k_m_pk, false, true),
                    (leg_pks[0], false, true),
                    (leg_pks[1], false, true),
                    (leg_pks[2], false, true),
                ],
                &ix_buf[..n45],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx45.as_ptr(), tx45.len()), 0);

            // 5. Verify exact 0 drift, pm_amm_solvency_ok == 1, slab_integrity_ok == 1!
            let mut rep: ConservationReport = core::mem::zeroed();
            assert_eq!(meridian_arena_verify_conservation(arena, &mut rep), 0);
            assert_eq!(rep.drift_micro_usdc, 0, "svm-bridge 0x45 conservation drift != 0!");
            assert_eq!(rep.pm_amm_solvency_ok, 1, "svm-bridge pm_amm_solvency_ok failed!");
            assert_eq!(rep.slab_integrity_ok, 1, "svm-bridge slab_integrity_ok failed!");
            assert_eq!(rep.conservation_ok, 1, "svm-bridge conservation_ok failed!");
            meridian_arena_destroy(arena);
        }
    }

    #[test]
    fn test_gate3_8c_svm_bridge_p1_3b_equation_span_and_p1_4b_or_curve_sample() {
        use bytemuck::Zeroable;
        use meridian_core::state::{
            OR_FLAG_ASYM_FEE_ENABLED, OR_FLAG_ENABLED, RESOLUTION_PERPETUAL,
        };
        use meridian_math::{AlignedI128, EQ_OP_PROB_WEIGHTED, OR_DEFAULT_SIGMA_BPS};
        unsafe {
            let now_ts = 1_700_000_000i64;
            let arena = meridian_arena_create();
            let admin = [1u8; 32];
            let (global_pk, g_bump) = derive_pda(&[meridian_core::SEED_GLOBAL_CONFIG], &MERIDIAN_PROGRAM_ID).unwrap();

            // Put GlobalConfig directly for direct FFI evaluation tests
            let mut g_pod = GlobalConfig::zeroed();
            g_pod.discriminator = DISC_GLOBAL_CONFIG;
            g_pod.admin_authority = admin;
            g_pod.bump = g_bump;
            g_pod.group_spot_price_q64[0] = AlignedI128::from_i128(200_000_000i128 << 64);
            g_pod.group_init_radius_bps = [1_000, 1_000, 1_000];
            g_pod.group_maint_radius_bps = [300, 300, 300];
            g_pod.sol_init_weight_bps = 9_000;
            g_pod.sol_maint_weight_bps = 9_500;
            g_pod.jitosol_init_weight_bps = 8_500;
            g_pod.jitosol_maint_weight_bps = 9_000;
            g_pod.jitosol_exchange_rate_q64 = AlignedI128::from_i128((11_800i128 << 64) / 10_000);
            let g_bytes = bytemuck::bytes_of(&g_pod);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    global_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    g_bytes.as_ptr(),
                    g_bytes.len(),
                ),
                0
            );

            // 1. [P1-4b] OR-pm-AMM shifted curve sample with asymmetric fee
            let (or_pk, or_bump) = derive_pda(&[meridian_core::SEED_MARKET_STATE, &1u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let mut or_m = MarketState::zeroed();
            or_m.discriminator = DISC_MARKET_STATE;
            or_m.market_id = 1;
            or_m.bump = or_bump;
            or_m.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
            or_m.market_status = 1;
            or_m.expiry_ts_s = now_ts + 86_400;
            or_m.amm_f_base_bps = 15;
            or_m.base_taker_fee_bps = 10;
            let l_q = 2_000i128 << 64;
            let (x0, y0) = meridian_math::optimal_reserves_q64(0, l_q);
            or_m.amm_l_eff_q64 = AlignedI128::from_i128(l_q);
            or_m.amm_yes_reserve_q64 = AlignedI128::from_i128(x0);
            or_m.amm_no_reserve_q64 = AlignedI128::from_i128(y0);
            or_m.amm_score_z_q64 = AlignedI128::ZERO;
            or_m.init_or_pm_amm(OR_FLAG_ENABLED | OR_FLAG_ASYM_FEE_ENABLED, OR_DEFAULT_SIGMA_BPS, 0);
            // Set non-zero oracle score offset delta = +1.0 (`Phi(1.0) ~= 84.13%`), while leaving amm_score_z_q64 stale at 0
            or_m.set_or_z_offset_q64(ONE_Q64);
            let or_bytes = bytemuck::bytes_of(&or_m);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    or_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    or_bytes.as_ptr(),
                    or_bytes.len(),
                ),
                0
            );

            let mut sample: PmAmmCurveSample = core::mem::zeroed();
            assert_eq!(
                meridian_math_sample_pm_amm_curve(arena, or_pk.as_ptr(), now_ts, &mut sample),
                0
            );
            assert!(
                sample.amm_prob_bps >= 8_350 && sample.amm_prob_bps <= 8_450,
                "[P1-4b] OR-pm-AMM curve sample must reflect shifted delta=+1.0 (~8413 bps), got {}",
                sample.amm_prob_bps
            );
            assert!(
                sample.ask_cumulative_lots[99] > 0 && sample.bid_cumulative_lots[0] > 0,
                "[P1-4b] Shifted OR-pm-AMM curve must expose non-zero ask & bid bucket depth!"
            );

            // 2. [P1-3b] SPAN heatmap isolates PROB_WEIGHTED equation perp & uses live mark (never cross-nets!)
            let (ev_pk, ev_bump) = derive_pda(&[meridian_core::SEED_MARKET_STATE, &2u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let mut ev_m = MarketState::zeroed();
            ev_m.discriminator = DISC_MARKET_STATE;
            ev_m.market_id = 2;
            ev_m.bump = ev_bump;
            ev_m.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
            ev_m.market_status = 1;
            ev_m.mark_price_q64 = AlignedI128::from_i128((5_000i128 << 64) / 10_000); // 50%
            let ev_bytes = bytemuck::bytes_of(&ev_m);
            assert_eq!(
                meridian_arena_upsert_account(arena, ev_pk.as_ptr(), MERIDIAN_PROGRAM_ID.as_ptr(), 10_000_000, 0, 1, ev_bytes.as_ptr(), ev_bytes.len()),
                0
            );

            let (pw_pk, pw_bump) = derive_pda(&[meridian_core::SEED_MARKET_STATE, &3u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let mut pw_m = MarketState::zeroed();
            pw_m.discriminator = DISC_MARKET_STATE;
            pw_m.market_id = 3;
            pw_m.bump = pw_bump;
            pw_m.instrument_kind = 0; // LinearPerp
            pw_m.resolution_kind = RESOLUTION_PERPETUAL;
            pw_m.risk_group_id = 0;
            pw_m.market_status = 1;
            pw_m.tick_size_micro_usdc = 1_000_000;
            pw_m.index_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64); // $200 scaled
            pw_m.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64);
            pw_m.set_equation_config(0, EQ_OP_PROB_WEIGHTED, 2, 2);
            let pw_bytes = bytemuck::bytes_of(&pw_m);
            assert_eq!(
                meridian_arena_upsert_account(arena, pw_pk.as_ptr(), MERIDIAN_PROGRAM_ID.as_ptr(), 10_000_000, 0, 1, pw_bytes.as_ptr(), pw_bytes.len()),
                0
            );

            let (std_pk, std_bump) = derive_pda(&[meridian_core::SEED_MARKET_STATE, &4u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let mut std_m = MarketState::zeroed();
            std_m.discriminator = DISC_MARKET_STATE;
            std_m.market_id = 4;
            std_m.bump = std_bump;
            std_m.instrument_kind = 0;
            std_m.resolution_kind = RESOLUTION_PERPETUAL;
            std_m.risk_group_id = 0;
            std_m.market_status = 1;
            std_m.mark_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);
            let std_bytes = bytemuck::bytes_of(&std_m);
            assert_eq!(
                meridian_arena_upsert_account(arena, std_pk.as_ptr(), MERIDIAN_PROGRAM_ID.as_ptr(), 10_000_000, 0, 1, std_bytes.as_ptr(), std_bytes.len()),
                0
            );

            // Trader holds +10 PROB_WEIGHTED ($1,000 notional) AND -10 standard SOL-PERP ($2,000 notional):
            // Equation Perp MUST NOT cross-net with standard SOL-PERP in the SPAN scenario grid!
            let owner = [9u8; 32];
            let (m_pk, m_bump) = derive_pda(&[meridian_core::SEED_MARGIN, &owner, &0u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let mut ma = MarginAccount::zeroed();
            ma.discriminator = DISC_MARGIN_ACCOUNT;
            ma.owner = owner;
            ma.bump = m_bump;
            ma.usdc_balance_micro = 5_000_000_000;
            let s0 = ma.find_or_alloc_perp_slot(3, 0).unwrap();
            ma.perp_positions[s0].base_lots = 10;
            ma.perp_positions[s0].quote_entry_micro_usdc = -1_000_000_000;
            let s1 = ma.find_or_alloc_perp_slot(4, 0).unwrap();
            ma.perp_positions[s1].base_lots = -10;
            ma.perp_positions[s1].quote_entry_micro_usdc = 2_000_000_000;
            ma.sync_active_masks();
            let ma_bytes = bytemuck::bytes_of(&ma);
            assert_eq!(
                meridian_arena_upsert_account(arena, m_pk.as_ptr(), MERIDIAN_PROGRAM_ID.as_ptr(), 10_000_000, 0, 1, ma_bytes.as_ptr(), ma_bytes.len()),
                0
            );

            let mut span_rep: SpanEvalReport = core::mem::zeroed();
            assert_eq!(
                meridian_arena_eval_span_health(arena, global_pk.as_ptr(), m_pk.as_ptr(), now_ts, &mut span_rep),
                0
            );
            // Group 0 worst scenario PnL must equal:
            // -(isolated PROB_WEIGHTED long corner $1,000 + standard SOL-PERP -10 @ $200 * 3% MM $60) = -$1,060!
            let worst_pnl_g0 = span_rep.scenario_pnl_nodes_micro[0]
                .iter()
                .take(span_rep.group_node_counts[0] as usize)
                .copied()
                .min()
                .unwrap_or(0);
            assert_eq!(
                -worst_pnl_g0, 1_060_000_000,
                "[P1-3b] SPAN heatmap must isolate PROB_WEIGHTED ($1,000) + standard perp ($60) without cross-netting!"
            );
            assert_eq!(span_rep.total_maint_req_micro, 1_060_000_000);
            meridian_arena_destroy(arena);
        }
    }

    #[test]
    fn test_gate5_atomic_pair_flow_funding_ema_and_micro_slab_zero_drift() {
        use meridian_core::payloads::{
            AtomicPairFlowArgs, HybridTradeArgs, InitGlobalArgs, InitMarketArgs,
            ManageMicroSlabArgs, MarketEquationInitExt, MicroSlabInitExt, PlaceMakerArgs,
            SyncLazerArgs, MICRO_ACTION_CHECKPOINT, MICRO_ACTION_CLAIM_CREATOR_FEES,
            MICRO_ACTION_TOPUP_BOND, PAIR_MODE_BILATERAL_FLOW_CROSS, PAIR_MODE_PROPORTIONAL_FLOW,
            TIF_IMMEDIATE_OR_CANCEL,
        };
        use meridian_core::{
            encode_instruction_with_opcode, InstructionOpcode, MarketState, OrderbookSlab,
            GLOBAL_CONFIG_SIZE, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
            MARGIN_ACCOUNT_SIZE, MARKET_STATE_SIZE, ORDERBOOK_SLAB_SIZE,
            RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PERPETUAL, SEED_GLOBAL_CONFIG, SEED_MARGIN,
            SEED_MARKET_STATE, SEED_MARKET_VAULT, SEED_SLAB,
        };
        use meridian_math::EQ_OP_FUNDING_RATE_EMA;
        use meridian_program::ed25519::{
            write_ed25519_ix_data, write_single_sysvar_instructions, ED25519_PROGRAM_ID,
            PYTH_LAZER_MAGIC, PYTH_LAZER_STORAGE_ID, SELF_INSTRUCTION_INDEX,
            SYSVAR_INSTRUCTIONS_ID,
        };

        fn pack_single_ix(accounts: &[([u8; 32], bool, bool)], ix_data: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.push(1u8);
            out.extend_from_slice(&MERIDIAN_PROGRAM_ID);
            out.push(accounts.len() as u8);
            for &(pk, is_signer, is_writable) in accounts {
                out.extend_from_slice(&pk);
                out.push(u8::from(is_signer));
                out.push(u8::from(is_writable));
            }
            out.extend_from_slice(&(ix_data.len() as u16).to_le_bytes());
            out.extend_from_slice(ix_data);
            out
        }

        fn make_spl_bytes(mint: [u8; 32], owner: [u8; 32], amount: u64) -> [u8; 165] {
            let mut buf = [0u8; 165];
            buf[0..32].copy_from_slice(&mint);
            buf[32..64].copy_from_slice(&owner);
            buf[64..72].copy_from_slice(&amount.to_le_bytes());
            buf[108] = 1; // Initialized
            buf
        }

        fn build_lazer_msg(ts_us: u64, feed_id: u32, price_micro: u64, conf_bps: u16) -> [u8; 28] {
            let mut msg = [0u8; 28];
            msg[0..4].copy_from_slice(&PYTH_LAZER_MAGIC.to_le_bytes());
            msg[4..12].copy_from_slice(&ts_us.to_le_bytes());
            msg[12] = 1;
            msg[13] = 1;
            msg[14..18].copy_from_slice(&feed_id.to_le_bytes());
            msg[18..26].copy_from_slice(&price_micro.to_le_bytes());
            msg[26..28].copy_from_slice(&conf_bps.to_le_bytes());
            msg
        }

        unsafe {
            let arena = meridian_arena_create();
            assert!(!arena.is_null());
            let arena_raw = arena;
            let now_ts: i64 = 1_700_000_000;

            let admin = [0x11u8; 32];
            let maker = [0x22u8; 32];
            let taker = [0x33u8; 32];
            let creator = [0x44u8; 32];
            let micro_taker = [0x55u8; 32];
            let usdc_mint = [0xAAu8; 32];
            let jito_mint = [0xA5u8; 32];
            let jito_pool = [0xA6u8; 32];
            let ins_vault = [0xA7u8; 32];
            let admin_usdc = [0xABu8; 32];
            let maker_usdc = [0xACu8; 32];
            let taker_usdc = [0xADu8; 32];
            let creator_usdc = [0xAEu8; 32];
            let micro_taker_usdc = [0xAFu8; 32];
            let lazer_signer = [0x77u8; 32];

            let (global_pk, global_bump) =
                derive_pda(&[SEED_GLOBAL_CONFIG], &MERIDIAN_PROGRAM_ID).unwrap();

            for pk in [admin, maker, taker, creator, micro_taker] {
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        SYSTEM_PROGRAM_ID.as_ptr(),
                        10_000_000_000,
                        1,
                        1,
                        core::ptr::null(),
                        0,
                    ),
                    0
                );
            }
            let z_global = vec![0u8; GLOBAL_CONFIG_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    global_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_global.as_ptr(),
                    z_global.len(),
                ),
                0
            );
            // Oracle & Jito accounts
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    PYTH_LAZER_STORAGE_ID.as_ptr(),
                    SYSTEM_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    0,
                    lazer_signer.as_ptr(),
                    lazer_signer.len(),
                ),
                0
            );
            let mut jito_data = vec![0u8; 300];
            jito_data[258..266].copy_from_slice(&11_000_000_000_000u64.to_le_bytes());
            jito_data[266..274].copy_from_slice(&10_000_000_000_000u64.to_le_bytes());
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    jito_pool.as_ptr(),
                    SYSTEM_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    0,
                    jito_data.as_ptr(),
                    jito_data.len(),
                ),
                0
            );

            for (pk, owner, amt) in [
                (ins_vault, global_pk, 0u64),
                (admin_usdc, admin, 500_000_000_000u64),
                (maker_usdc, maker, 200_000_000_000u64),
                (taker_usdc, taker, 200_000_000_000u64),
                (creator_usdc, creator, 50_000_000_000u64),
                (micro_taker_usdc, micro_taker, 50_000_000_000u64),
            ] {
                let d = make_spl_bytes(usdc_mint, owner, amt);
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        SPL_TOKEN_PROGRAM_ID.as_ptr(),
                        2_039_280,
                        0,
                        1,
                        d.as_ptr(),
                        d.len(),
                    ),
                    0
                );
            }

            let mut ix_buf = [0u8; 512];
            let n00 = encode_instruction_with_opcode(
                InstructionOpcode::InitGlobalConfig,
                &InitGlobalArgs {
                    usdc_mint,
                    jitosol_mint: jito_mint,
                    jito_stake_pool: jito_pool,
                    insurance_vault: ins_vault,
                    pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
                    dcr_council_merkle_root: [8u8; 32],
                    group_spot_micro_usdc: [100_000_000, 90_000_000_000, 100_000_000],
                    group_maint_radius_bps: [300, 250, 250],
                    group_init_radius_bps: [800, 600, 600],
                    sol_lazer_feed_id: 6,
                    sol_maint_weight_bps: 9_250,
                    sol_init_weight_bps: 8_500,
                    jitosol_maint_weight_bps: 9_000,
                    jitosol_init_weight_bps: 8_000,
                    tee_quorum_threshold: 3,
                    bump: global_bump,
                    _pad: [0; 6],
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx00 = pack_single_ix(&[(admin, true, true), (global_pk, false, true)], &ix_buf[..n00]);
            assert_eq!(meridian_arena_exec_tx(arena, tx00.as_ptr(), tx00.len()), 0);

            // Init + deposit USDC via real 0x42 SPL transfers for all 4 traders!
            let z_margin = vec![0u8; MARGIN_ACCOUNT_SIZE];
            let mut deposit_margin = |owner: [u8; 32], u_tok: [u8; 32], amt: u64| -> [u8; 32] {
                let (m_pk, _) =
                    derive_pda(&[SEED_MARGIN, &owner, &0u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID)
                        .unwrap();
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        m_pk.as_ptr(),
                        MERIDIAN_PROGRAM_ID.as_ptr(),
                        15_000_000,
                        0,
                        1,
                        z_margin.as_ptr(),
                        z_margin.len(),
                    ),
                    0
                );
                let n42 = encode_instruction_with_opcode(
                    InstructionOpcode::DepositOrWithdrawMargin,
                    &CollateralArgs {
                        is_deposit: 1,
                        asset_id: ASSET_USDC,
                        amount: amt,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let tx42 = pack_single_ix(
                    &[
                        (owner, true, false),
                        (global_pk, false, true),
                        (m_pk, false, true),
                        (u_tok, false, true),
                        (ins_vault, false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n42],
                );
                assert_eq!(meridian_arena_exec_tx(arena, tx42.as_ptr(), tx42.len()), 0);
                m_pk
            };
            let maker_m = deposit_margin(maker, maker_usdc, 200_000_000_000);
            let taker_m = deposit_margin(taker, taker_usdc, 200_000_000_000);
            let creator_m = deposit_margin(creator, creator_usdc, 50_000_000_000);
            let micro_taker_m = deposit_margin(micro_taker, micro_taker_usdc, 50_000_000_000);

            let z_mkt = vec![0u8; MARKET_STATE_SIZE];
            let z_slab = vec![0u8; ORDERBOOK_SLAB_SIZE];
            let upsert_market_trio = |id: u16| -> ([u8; 32], u8, [u8; 32], u8, [u8; 32], u8) {
                let (m_pk, mb) =
                    derive_pda(&[SEED_MARKET_STATE, &id.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
                let (s_pk, sb) =
                    derive_pda(&[SEED_SLAB, &id.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
                let (v_pk, vb) =
                    derive_pda(&[SEED_MARKET_VAULT, &id.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        m_pk.as_ptr(),
                        MERIDIAN_PROGRAM_ID.as_ptr(),
                        10_000_000,
                        0,
                        1,
                        z_mkt.as_ptr(),
                        z_mkt.len(),
                    ),
                    0
                );
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        s_pk.as_ptr(),
                        MERIDIAN_PROGRAM_ID.as_ptr(),
                        950_000_000,
                        0,
                        1,
                        z_slab.as_ptr(),
                        z_slab.len(),
                    ),
                    0
                );
                let vd = make_spl_bytes(usdc_mint, global_pk, 0);
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        v_pk.as_ptr(),
                        SPL_TOKEN_PROGRAM_ID.as_ptr(),
                        2_039_280,
                        0,
                        1,
                        vd.as_ptr(),
                        vd.len(),
                    ),
                    0
                );
                (m_pk, mb, s_pk, sb, v_pk, vb)
            };

            let put_lazer_sysvar = |ts_us: u64, feed_id: u32, price_micro: u64| {
                let msg = build_lazer_msg(ts_us, feed_id, price_micro, 10);
                let mut ed_buf = [0u8; 256];
                let ed_len = write_ed25519_ix_data(
                    &[lazer_signer],
                    &[[0xCCu8; 64]],
                    &msg,
                    SELF_INSTRUCTION_INDEX,
                    &mut ed_buf,
                )
                .unwrap();
                let mut sys_buf = [0u8; 512];
                write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed_buf[..ed_len], &mut sys_buf)
                    .unwrap();
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        SYSVAR_INSTRUCTIONS_ID.as_ptr(),
                        SYSTEM_PROGRAM_ID.as_ptr(),
                        1,
                        0,
                        0,
                        sys_buf.as_ptr(),
                        sys_buf.len(),
                    ),
                    0
                );
            };

            // 1. Init core Perp #10 ($100 mark) and core Binary #11 (50% prob, L=3000)
            let (p0_m, p0_mb, p0_s, p0_sb, p0_v, p0_vb) = upsert_market_trio(10);
            let n01_p0 = encode_instruction_with_opcode(
                InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 10,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: p0_mb,
                    vault_bump: p0_vb,
                    slab_bump: p0_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 5,
                    base_maker_rebate_bps: -1,
                    amm_f_base_bps: 0,
                    init_mark_prob_or_price_bps: 100,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 0,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 100_000_000_000,
                    resolution_spec_hash: [0u8; 32],
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx01_p0 = pack_single_ix(
                &[
                    (admin, true, true),
                    (global_pk, false, true),
                    (p0_m, false, true),
                    (p0_s, false, true),
                    (p0_v, false, true),
                ],
                &ix_buf[..n01_p0],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx01_p0.as_ptr(), tx01_p0.len()), 0);

            let (b1_m, b1_mb, b1_s, b1_sb, b1_v, b1_vb) = upsert_market_trio(11);
            let n01_b1 = encode_instruction_with_opcode(
                InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 11,
                    instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                    risk_group_id: 255,
                    resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                    comparison_op: 0,
                    bump: b1_mb,
                    vault_bump: b1_vb,
                    slab_bump: b1_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 0,
                    base_taker_fee_bps: 10,
                    base_maker_rebate_bps: -2,
                    amm_f_base_bps: 15,
                    init_mark_prob_or_price_bps: 5_000,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: now_ts + 86_400,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 3_000,
                    init_d_eff_micro_usdc: 50_000_000_000,
                    resolution_spec_hash: [0xB1u8; 32],
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx01_b1 = pack_single_ix(
                &[
                    (admin, true, true),
                    (global_pk, false, true),
                    (b1_m, false, true),
                    (b1_s, false, true),
                    (b1_v, false, true),
                    (admin_usdc, false, true),
                    (ins_vault, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n01_b1],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx01_b1.as_ptr(), tx01_b1.len()), 0);

            // 2. Invention #6A — 0x46 AtomicPairFlow Mode 1 (ProportionalFlow) + Mode 2 (BilateralFlowCross)
            let p0_base_tick = {
                let ar = &*arena;
                bytemuck::from_bytes::<OrderbookSlab>(ar.accounts[&p0_s].data())
                    .header
                    .base_global_tick
            };
            let tick_p0_100 = (100i64 - p0_base_tick) as u16;
            let n30_p0 = encode_instruction_with_opcode(
                InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 0, // Ask
                    is_no: 0,
                    price_bps: tick_p0_100,
                    qty_lots: 20,
                    client_id: 500_001,
                    flags: meridian_core::ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx30_p0 = pack_single_ix(
                &[
                    (maker, true, false),
                    (global_pk, false, true),
                    (p0_m, false, true),
                    (p0_s, false, true),
                    (maker_m, false, true),
                ],
                &ix_buf[..n30_p0],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx30_p0.as_ptr(), tx30_p0.len()), 0);

            // Mode 1: Buy 10 Perp #0 + Buy 10 YES Binary #1 atomically
            let n46_m1 = encode_instruction_with_opcode(
                InstructionOpcode::AtomicPairFlow,
                &AtomicPairFlowArgs {
                    mode: PAIR_MODE_PROPORTIONAL_FLOW,
                    flags: 0,
                    side_a: 1,
                    is_no_a: 0,
                    limit_price_a_bps: tick_p0_100 + 2,
                    side_b: 1,
                    is_no_b: 0,
                    limit_price_b_bps: 7_500,
                    ratio_a: 1,
                    ratio_b: 1,
                    min_bundles: 1,
                    max_bundles: 10,
                    max_net_debit_per_bundle_micro: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx46_m1 = pack_single_ix(
                &[
                    (taker, true, false),
                    (global_pk, false, true),
                    (p0_m, false, true),
                    (p0_s, false, true),
                    (b1_m, false, true),
                    (b1_s, false, true),
                    (taker_m, false, true),
                    (maker_m, false, true),
                ],
                &ix_buf[..n46_m1],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx46_m1.as_ptr(), tx46_m1.len()), 0);

            // Mode 2: Bilateral co-signed Perp + Binary cross
            let n46_m2 = encode_instruction_with_opcode(
                InstructionOpcode::AtomicPairFlow,
                &AtomicPairFlowArgs {
                    mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
                    flags: 0,
                    side_a: 1,
                    is_no_a: 0,
                    limit_price_a_bps: tick_p0_100,
                    side_b: 1,
                    is_no_b: 0,
                    limit_price_b_bps: 5_000,
                    ratio_a: 1,
                    ratio_b: 1,
                    min_bundles: 5,
                    max_bundles: 5,
                    max_net_debit_per_bundle_micro: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx46_m2 = pack_single_ix(
                &[
                    (taker, true, false),
                    (global_pk, false, true),
                    (p0_m, false, true),
                    (p0_s, false, true),
                    (b1_m, false, true),
                    (b1_s, false, true),
                    (taker_m, false, true),
                    (maker_m, false, true),
                    (maker, true, false),
                ],
                &ix_buf[..n46_m2],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx46_m2.as_ptr(), tx46_m2.len()), 0);

            // 3. Invention #6B — EQ_OP_FUNDING_RATE_EMA = 5 (0x01 105B + 0x02 source MarketState-only)
            put_lazer_sysvar((now_ts as u64) * 1_000_000, 6, 100_000_000);
            let mut ix02_buf = [0u8; 32];
            let n02_1 = encode_instruction_with_opcode(
                InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 1,
                    ed25519_ix_idx: 0,
                },
                &mut ix02_buf,
            )
            .unwrap();
            let tx02_p0 = pack_single_ix(
                &[
                    (admin, true, false),
                    (global_pk, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool, false, false),
                    (p0_m, false, true),
                    (p0_s, false, true),
                ],
                &ix02_buf[..n02_1],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx02_p0.as_ptr(), tx02_p0.len()), 0);
            // Set d_raw_last >= $50k on source perp #0 so d_gate = min($100k, $80k) = $80k
            {
                let acct = (*arena_raw).accounts.get_mut(&p0_m).unwrap();
                let m = bytemuck::from_bytes_mut::<MarketState>(acct.data_mut());
                m.d_eff_micro_usdc = 100_000_000_000;
                m.d_raw_last_micro_usdc = 80_000_000_000;
                m.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
            }

            let (f2_m, f2_mb, f2_s, f2_sb, f2_v, f2_vb) = upsert_market_trio(12);
            let n01_f2 = encode_instruction_with_opcode(
                InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 12,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 1,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: f2_mb,
                    vault_bump: f2_vb,
                    slab_bump: f2_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 5,
                    base_maker_rebate_bps: -1,
                    amm_f_base_bps: 0,
                    init_mark_prob_or_price_bps: 100,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 0,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 60_000_000_000,
                    resolution_spec_hash: [0u8; 32],
                },
                &mut ix_buf,
            )
            .unwrap();
            let f2_ext = MarketEquationInitExt {
                feed_b_id: 100, // par = $100
                eq_op: EQ_OP_FUNDING_RATE_EMA,
                linked_event_mkt_id: 10, // source perp #10
                scale_exp: 0,
            };
            core::ptr::copy_nonoverlapping(
                &f2_ext as *const _ as *const u8,
                ix_buf[n01_f2..].as_mut_ptr(),
                8,
            );
            let tx01_f2 = pack_single_ix(
                &[
                    (admin, true, true),
                    (global_pk, false, true),
                    (f2_m, false, true),
                    (f2_s, false, true),
                    (f2_v, false, true),
                    (p0_m, false, false),
                    (p0_s, false, true),
                ],
                &ix_buf[..n01_f2 + 8],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx01_f2.as_ptr(), tx01_f2.len()), 0);
            {
                let ar = &*arena;
                let p0_slab = bytemuck::from_bytes::<OrderbookSlab>(ar.accounts[&p0_s].data());
                assert!(p0_slab.header.has_funding_child());
                assert_eq!(p0_slab.header.funding_child_market_id(), 12);
            }

            // Sync funding-rate perp #2 at now_ts + 10 with ONLY source MarketState (NO source slab!)
            put_lazer_sysvar(((now_ts + 10) as u64) * 1_000_000, 6, 100_000_000);
            let tx02_f2 = pack_single_ix(
                &[
                    (admin, true, false),
                    (global_pk, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool, false, false),
                    (f2_m, false, true),
                    (f2_s, false, true),
                    (p0_m, false, false),
                ],
                &ix02_buf[..n02_1],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx02_f2.as_ptr(), tx02_f2.len()), 0);
            {
                let ar = &*arena;
                let f2_mkt = bytemuck::from_bytes::<MarketState>(ar.accounts[&f2_m].data());
                assert_eq!(
                    f2_mkt.funding_source_d_gate_micro(),
                    80_000_000_000,
                    "op 5 index_price_q64 must cache d_gate = min(100k, 80k) = $80k!"
                );
            }

            // 4. Invention #7 — Permissionless $500-Bond Isolated Micro-Slab (0x01 113B) + 0x47 ManageMicroSlab
            let micro_id: u16 = 0x8001;
            let (m7_m, m7_mb, m7_s, m7_sb, m7_v, m7_vb) = upsert_market_trio(micro_id);
            let n01_m7 = encode_instruction_with_opcode(
                InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: micro_id,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 2,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: m7_mb,
                    vault_bump: m7_vb,
                    slab_bump: m7_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 9,
                    base_taker_fee_bps: 10,
                    base_maker_rebate_bps: -2,
                    amm_f_base_bps: 0,
                    init_mark_prob_or_price_bps: 100,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 0,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 0,
                    resolution_spec_hash: [0u8; 32],
                },
                &mut ix_buf,
            )
            .unwrap();
            let m7_ext = MicroSlabInitExt {
                bond_micro_usdc: 500_000_000, // $500 minimum bond
                creator_subaccount_id: 0,
                _pad: [0; 6],
            };
            core::ptr::copy_nonoverlapping(
                &m7_ext as *const _ as *const u8,
                ix_buf[n01_m7..].as_mut_ptr(),
                16,
            );
            let tx01_m7 = pack_single_ix(
                &[
                    (creator, true, true), // non-admin permissionless creator!
                    (global_pk, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (m7_v, false, true),
                    (creator_m, false, true),
                ],
                &ix_buf[..n01_m7 + 16],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx01_m7.as_ptr(), tx01_m7.len()), 0);

            // Place two-sided resting quotes (200 Ask @ $100, 200 Bid @ $99 = $20k/side) & sync 0x02 at dt=60s so d_eff grows organically!
            let m7_base_tick = {
                let ar = &*arena;
                bytemuck::from_bytes::<OrderbookSlab>(ar.accounts[&m7_s].data())
                    .header
                    .base_global_tick
            };
            let tick_m7_100 = (100i64 - m7_base_tick) as u16;
            let tick_m7_99 = (99i64 - m7_base_tick) as u16;
            let n30_m7 = encode_instruction_with_opcode(
                InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: tick_m7_100,
                    qty_lots: 200,
                    client_id: 700_001,
                    flags: meridian_core::ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx30_m7 = pack_single_ix(
                &[
                    (creator, true, false),
                    (global_pk, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (creator_m, false, true),
                ],
                &ix_buf[..n30_m7],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx30_m7.as_ptr(), tx30_m7.len()), 0);
            let n30_m7_bid = encode_instruction_with_opcode(
                InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: tick_m7_99,
                    qty_lots: 200,
                    client_id: 700_002,
                    flags: meridian_core::ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx30_m7_bid = pack_single_ix(
                &[
                    (creator, true, false),
                    (global_pk, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (creator_m, false, true),
                ],
                &ix_buf[..n30_m7_bid],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx30_m7_bid.as_ptr(), tx30_m7_bid.len()), 0);
            put_lazer_sysvar(((now_ts + 70) as u64) * 1_000_000, 9, 100_000_000);
            let tx02_m7_init = pack_single_ix(
                &[
                    (admin, true, false),
                    (global_pk, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool, false, false),
                    (m7_m, false, true),
                    (m7_s, false, true),
                ],
                &ix02_buf[..n02_1],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx02_m7_init.as_ptr(), tx02_m7_init.len()), 0);

            let tick_m7_100_post = {
                let ar = &*arena;
                let bt = bytemuck::from_bytes::<OrderbookSlab>(ar.accounts[&m7_s].data())
                    .header
                    .base_global_tick;
                (100i64 - bt) as u16
            };
            let n40_m7 = encode_instruction_with_opcode(
                InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_m7_100_post + 2,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx40_m7 = pack_single_ix(
                &[
                    (micro_taker, true, false),
                    (global_pk, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (micro_taker_m, false, true),
                    (creator_m, false, true),
                ],
                &ix_buf[..n40_m7],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx40_m7.as_ptr(), tx40_m7.len()), 0);

            // 0x47 Action 6 (TOPUP_BOND $100), Action 1 (CLAIM_CREATOR_FEES), Action 3 (CHECKPOINT)
            let n47_topup = encode_instruction_with_opcode(
                InstructionOpcode::ManageMicroSlab,
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_TOPUP_BOND,
                    _pad: [0; 7],
                    amount_micro_usdc: 100_000_000,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx47_topup = pack_single_ix(
                &[
                    (creator, true, false),
                    (global_pk, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (creator_m, false, true),
                ],
                &ix_buf[..n47_topup],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx47_topup.as_ptr(), tx47_topup.len()), 0);

            let n47_claim = encode_instruction_with_opcode(
                InstructionOpcode::ManageMicroSlab,
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_CLAIM_CREATOR_FEES,
                    _pad: [0; 7],
                    amount_micro_usdc: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx47_claim = pack_single_ix(
                &[
                    (creator, true, false),
                    (global_pk, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (creator_m, false, true),
                ],
                &ix_buf[..n47_claim],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx47_claim.as_ptr(), tx47_claim.len()), 0);

            // Sync micro-slab #0x8001 via 0x02 at now_ts + 3610s (advances host clock & tests micro dt-clamp), then 0x47 CHECKPOINT!
            put_lazer_sysvar(((now_ts + 3_610) as u64) * 1_000_000, 9, 100_000_000);
            let tx02_m7 = pack_single_ix(
                &[
                    (admin, true, false),
                    (global_pk, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool, false, false),
                    (m7_m, false, true),
                    (m7_s, false, true),
                ],
                &ix02_buf[..n02_1],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx02_m7.as_ptr(), tx02_m7.len()), 0);
            let n47_ckpt = encode_instruction_with_opcode(
                InstructionOpcode::ManageMicroSlab,
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_CHECKPOINT,
                    _pad: [0; 7],
                    amount_micro_usdc: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let tx47_ckpt = pack_single_ix(
                &[
                    (creator, true, false),
                    (global_pk, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                ],
                &ix_buf[..n47_ckpt],
            );
            assert_eq!(meridian_arena_exec_tx(arena, tx47_ckpt.as_ptr(), tx47_ckpt.len()), 0);

            // Verify Gate 5 SPL conservation identity: EXACT 0 micro-USDC drift across #6A + #6B + #7!
            let mut rep: ConservationReport = core::mem::zeroed();
            assert_eq!(meridian_arena_verify_conservation(arena, &mut rep), 0);
            assert_eq!(
                rep.drift_micro_usdc, 0,
                "Gate 5 svm-bridge SPL conservation drift MUST be exact 0! got {}",
                rep.drift_micro_usdc
            );
            assert_eq!(rep.pm_amm_solvency_ok, 1, "Gate 5 pm_amm_solvency_ok failed!");
            assert_eq!(rep.slab_integrity_ok, 1, "Gate 5 slab_integrity_ok failed!");
            assert_eq!(rep.conservation_ok, 1, "Gate 5 conservation_ok failed!");

            meridian_arena_destroy(arena);
        }
    }

    #[test]
    fn arena_set_clock_and_reset_clears_state_and_preserves_canonical_accounts() {
        let arena = meridian_arena_create();
        assert!(!arena.is_null());
        unsafe {
            assert_eq!(meridian_arena_set_clock(core::ptr::null_mut(), 99, 1_700_000_000), -1);
            assert_eq!(meridian_arena_reset(core::ptr::null_mut()), -1);

            // Upsert a custom account and advance clock
            let custom_pk = [0x99u8; 32];
            let payload = [0xABu8; 64];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    custom_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    12_345_678,
                    0,
                    1,
                    payload.as_ptr(),
                    payload.len(),
                ),
                0
            );
            assert_eq!(meridian_arena_set_clock(arena, 4242, 1_750_000_123), 0);
            assert_eq!(meridian_arena_slot(arena), 4242);
            assert_eq!((*arena).unix_ts_s, 1_750_000_123);
            assert_eq!(meridian_arena_get_account_len(arena, custom_pk.as_ptr()), 64);

            // Verify canonical 40-byte SysvarClock account is synced on set_clock (`[Adv P1-3]`)
            assert_eq!(
                meridian_arena_get_account_len(arena, SYSVAR_CLOCK_ID.as_ptr()),
                SYSVAR_CLOCK_DATA_LEN as i64
            );
            let mut clock_owner = [0u8; 32];
            assert_eq!(
                meridian_arena_get_account_owner(
                    arena,
                    SYSVAR_CLOCK_ID.as_ptr(),
                    clock_owner.as_mut_ptr()
                ),
                0
            );
            assert_eq!(clock_owner, SYSVAR_PROGRAM_ID);
            {
                let clock_acct = (*arena)
                    .accounts
                    .get(&SYSVAR_CLOCK_ID)
                    .expect("SysvarClock present after set_clock");
                assert_eq!(clock_acct.lamports(), SYSVAR_CLOCK_LAMPORTS);
                let cd = clock_acct.data();
                assert_eq!(cd.len(), SYSVAR_CLOCK_DATA_LEN);
                assert_eq!(u64::from_le_bytes(cd[0..8].try_into().unwrap()), 4242);
                assert_eq!(
                    i64::from_le_bytes(cd[32..40].try_into().unwrap()),
                    1_750_000_123
                );
                // Seed middle [8..32] bytes and verify a subsequent set_clock preserves them
                clock_acct.data_mut()[8..32].fill(0x5A);
            }
            assert_eq!(meridian_arena_set_clock(arena, 4243, 1_750_000_456), 0);
            {
                let clock_acct = (*arena)
                    .accounts
                    .get(&SYSVAR_CLOCK_ID)
                    .expect("SysvarClock updated");
                let cd = clock_acct.data();
                assert_eq!(u64::from_le_bytes(cd[0..8].try_into().unwrap()), 4243);
                assert_eq!(&cd[8..32], &[0x5Au8; 24]);
                assert_eq!(
                    i64::from_le_bytes(cd[32..40].try_into().unwrap()),
                    1_750_000_456
                );
            }

            // Executing a tx advances `slot` and keeps `SysvarClock[0..8]` synchronized (`[Adv P2-1]`)
            let mut ed_buf = [0u8; 256];
            let ed_len = meridian_program::ed25519::write_ed25519_ix_data(
                &[[0x11u8; 32]],
                &[[0x22u8; 64]],
                b"slot-sync",
                meridian_program::ed25519::SELF_INSTRUCTION_INDEX,
                &mut ed_buf,
            )
            .unwrap();
            let mut tx_buf = Vec::with_capacity(1 + 32 + 1 + 2 + ed_len);
            tx_buf.push(1u8);
            tx_buf.extend_from_slice(&ED25519_PROGRAM_ID);
            tx_buf.push(0u8);
            tx_buf.extend_from_slice(&(ed_len as u16).to_le_bytes());
            tx_buf.extend_from_slice(&ed_buf[..ed_len]);
            assert_eq!(meridian_arena_exec_tx(arena, tx_buf.as_ptr(), tx_buf.len()), 0);
            assert_eq!(meridian_arena_slot(arena), 4244);
            {
                let clock_acct = (*arena)
                    .accounts
                    .get(&SYSVAR_CLOCK_ID)
                    .expect("SysvarClock present after exec_tx");
                let cd = clock_acct.data();
                assert_eq!(u64::from_le_bytes(cd[0..8].try_into().unwrap()), 4244);
                assert_eq!(&cd[8..32], &[0x5Au8; 24]);
                assert_eq!(
                    i64::from_le_bytes(cd[32..40].try_into().unwrap()),
                    1_750_000_456
                );
            }

            // Setting unix_ts_s <= 0 removes stale SysvarClock account (`[Adv P2-1]`)
            assert_eq!(meridian_arena_set_clock(arena, 200, 0), 0);
            assert_eq!(meridian_arena_slot(arena), 200);
            assert_eq!((*arena).unix_ts_s, 0);
            assert_eq!(
                meridian_arena_get_account_len(arena, SYSVAR_CLOCK_ID.as_ptr()),
                -1
            );
            assert!(!(*arena).accounts.contains_key(&SYSVAR_CLOCK_ID));
            assert_eq!(meridian_arena_exec_tx(arena, tx_buf.as_ptr(), tx_buf.len()), 0);
            assert_eq!(meridian_arena_slot(arena), 201);
            assert_eq!(
                meridian_arena_get_account_len(arena, SYSVAR_CLOCK_ID.as_ptr()),
                -1
            );

            let mut owner_out = [0u8; 32];
            assert_eq!(
                meridian_arena_get_account_owner(arena, custom_pk.as_ptr(), owner_out.as_mut_ptr()),
                0
            );
            assert_eq!(owner_out, MERIDIAN_PROGRAM_ID);

            // Reset clears custom account, restores slot=1 & unix_ts_s=0, and keeps canonical runtime accounts
            assert_eq!(meridian_arena_reset(arena), 0);
            assert_eq!(meridian_arena_slot(arena), 1);
            assert_eq!((*arena).unix_ts_s, 0);
            assert_eq!(
                meridian_arena_get_account_len(arena, SYSVAR_CLOCK_ID.as_ptr()),
                -1
            );
            assert_eq!(meridian_arena_get_account_len(arena, custom_pk.as_ptr()), -1);
            assert_eq!(
                meridian_arena_get_account_owner(arena, custom_pk.as_ptr(), owner_out.as_mut_ptr()),
                -1
            );
            assert_eq!(meridian_arena_get_account_len(arena, SYSTEM_PROGRAM_ID.as_ptr()), 0);
            assert_eq!(meridian_arena_get_account_len(arena, SPL_TOKEN_PROGRAM_ID.as_ptr()), 0);
            assert_eq!(meridian_arena_get_account_len(arena, ED25519_PROGRAM_ID.as_ptr()), 0);
            assert_eq!(
                meridian_arena_get_account_len(arena, SYSVAR_INSTRUCTIONS_ID.as_ptr()),
                4096
            );

            let mut rep: ConservationReport = core::mem::zeroed();
            assert_eq!(meridian_arena_verify_conservation(arena, &mut rep), 0);
            assert_eq!(rep.slot, 1);
            assert_eq!(rep.conservation_ok, 1);
            assert_eq!(rep.drift_micro_usdc, 0);

            meridian_arena_destroy(arena);
        }
    }

    #[test]
    fn test_stage3_dual_program_dispatch_stage2_structured_rfq_and_genesis_zero_drift() {
        use bytemuck::Zeroable;
        use meridian_core::{
            encode_instruction_with_opcode,
            payloads::InitGlobalArgs,
            stage2_payloads::{
                InitOptionSeriesArgs, InitTrancheVaultArgs, ManageCollateralExtArgs,
                ManageTrancheVaultArgs, COLL_EXT_SUBOP_PLEDGE, COLL_EXT_SUBOP_UNPLEDGE,
                TRANCHE_SUBOP_DEPOSIT, TRANCHE_SUBOP_EXECUTE_WITHDRAW,
                TRANCHE_SUBOP_REQUEST_WITHDRAW,
            },
            stage2_state::{
                COLLATERAL_SOURCE_TRANCHE_VAULT_SPL, OPTION_STYLE_VANILLA, TRANCHE_MUSD_SENIOR,
            },
            GlobalConfig, InstructionOpcode, GLOBAL_CONFIG_SIZE, MARGIN_ACCOUNT_SIZE,
            SEED_COLLATERAL_EXT, SEED_COLLATERAL_VAULT, SEED_GLOBAL_CONFIG, SEED_MARGIN,
            SEED_OPTION_SERIES, SEED_TRANCHE_QUEUE_ESCROW, SEED_TRANCHE_RECEIPT_MINT,
            SEED_TRANCHE_TOKEN_VAULT, SEED_TRANCHE_VAULT, SEED_WITHDRAW_TICKET,
        };
        use meridian_math::AlignedI128;
        use meridian_program::ed25519::{
            write_ed25519_ix_data, ED25519_PROGRAM_ID, PYTH_LAZER_MAGIC, PYTH_LAZER_STORAGE_ID,
            SELF_INSTRUCTION_INDEX,
        };
        use meridian_structured_core::{
            compute_bid_commit_hash,
            payloads::{
                ClaimGenesisArgs, CommitBidArgs, CreateSeriesArgs, FinalizeP1Args,
                FinalizeP1BucketEntry, InitGenesisArgs, InitOpAmmPoolArgs, MintNoteArgs,
                RedeemNoteArgs, RevealBidItem, RevealClearArgs, StructuredRfqQuoteMsg,
            },
            state::{
                FairGenesisAuction, GENESIS_TARGET_SPOT, SERIES_TYPE_OPEN_ENDED_VAULT,
                TEMPLATE_MBASIS_SOL,
            },
            MeridianAccountPod, StructuredOpcode, GENESIS_BID_RECEIPT_SIZE, RFQ_DOMAIN_PREFIX,
            SEED_AUCTION_AUTH, SEED_FAIR_GENESIS, SEED_GENESIS_BID, SEED_GENESIS_TOKEN_VAULT,
            SEED_GENESIS_USDC_VAULT, SEED_NOTE_RECEIPT, SEED_NOTE_SERIES, SEED_OP_AMM_POOL,
            SEED_SERIES_AUTH, SEED_SERIES_RECEIPT_MINT, SEED_SERIES_USDC_VAULT,
        };
        use meridian_structured_svm::{GENESIS_VRF_DOMAIN_PREFIX, GENESIS_VRF_MSG_LEN};

        fn encode_structured<T: Copy>(op: StructuredOpcode, args: &T) -> Vec<u8> {
            let sz = core::mem::size_of::<T>();
            let mut out = Vec::with_capacity(1 + sz);
            out.push(op as u8);
            let ptr = (args as *const T) as *const u8;
            out.extend_from_slice(unsafe { core::slice::from_raw_parts(ptr, sz) });
            out
        }

        type PackedIx<'a> = (&'a [u8; 32], Vec<([u8; 32], bool, bool)>, Vec<u8>);
        fn pack_ixs(ixs: &[PackedIx<'_>]) -> Vec<u8> {
            let mut out = Vec::new();
            out.push(ixs.len() as u8);
            for (prog, accts, data) in ixs {
                out.extend_from_slice(*prog);
                out.push(accts.len() as u8);
                for &(pk, is_signer, is_writable) in accts {
                    out.extend_from_slice(&pk);
                    out.push(u8::from(is_signer));
                    out.push(u8::from(is_writable));
                }
                out.extend_from_slice(&(data.len() as u16).to_le_bytes());
                out.extend_from_slice(data);
            }
            out
        }

        fn make_spl_bytes(mint: [u8; 32], owner: [u8; 32], amount: u64) -> [u8; 165] {
            let mut buf = [0u8; 165];
            buf[0..32].copy_from_slice(&mint);
            buf[32..64].copy_from_slice(&owner);
            buf[64..72].copy_from_slice(&amount.to_le_bytes());
            buf[108] = 1;
            buf
        }

        fn make_mint_bytes(supply: u64, decimals: u8) -> [u8; 82] {
            let mut buf = [0u8; 82];
            buf[36..44].copy_from_slice(&supply.to_le_bytes());
            buf[44] = decimals;
            buf[45] = 1; // is_initialized
            buf
        }

        fn build_lazer_msg(ts_us: u64, feed_id: u32, price_micro: u64, conf_bps: u16) -> [u8; 28] {
            let mut msg = [0u8; 28];
            msg[0..4].copy_from_slice(&PYTH_LAZER_MAGIC.to_le_bytes());
            msg[4..12].copy_from_slice(&ts_us.to_le_bytes());
            msg[12] = 1;
            msg[13] = 1;
            msg[14..18].copy_from_slice(&feed_id.to_le_bytes());
            msg[18..26].copy_from_slice(&price_micro.to_le_bytes());
            msg[26..28].copy_from_slice(&conf_bps.to_le_bytes());
            msg
        }

        unsafe {
            let mut out_pid = [0u8; 32];
            assert_eq!(meridian_structured_program_id(out_pid.as_mut_ptr()), 0);
            assert_eq!(out_pid, MERIDIAN_STRUCTURED_PROGRAM_ID);

            let arena = meridian_arena_create();
            assert!(!arena.is_null());

            let admin = [0x11u8; 32];
            let user = [0x22u8; 32];
            let maker = [0x33u8; 32];
            let tee_signer = [0x44u8; 32];
            let lazer_signer = [0x77u8; 32];
            let usdc_mint = [0xAAu8; 32];
            let jito_mint = [0xA5u8; 32];
            let jito_pool = [0xA6u8; 32];
            let launch_mint = [0xA8u8; 32];
            let ins_vault = [0xA7u8; 32];
            let admin_usdc = [0xABu8; 32];
            let user_usdc = [0xACu8; 32];
            let admin_launch_ata = [0xADu8; 32];
            let user_launch_ata = [0xAEu8; 32];

            let (global_pk, global_bump) =
                derive_pda(&[SEED_GLOBAL_CONFIG], &MERIDIAN_PROGRAM_ID).unwrap();

            for pk in [admin, user, maker, tee_signer] {
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        SYSTEM_PROGRAM_ID.as_ptr(),
                        10_000_000_000,
                        1,
                        1,
                        core::ptr::null(),
                        0,
                    ),
                    0
                );
            }
            let z_global = vec![0u8; GLOBAL_CONFIG_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    global_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_global.as_ptr(),
                    z_global.len(),
                ),
                0
            );
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    PYTH_LAZER_STORAGE_ID.as_ptr(),
                    SYSTEM_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    0,
                    lazer_signer.as_ptr(),
                    lazer_signer.len(),
                ),
                0
            );
            let jito_data = vec![0u8; 300];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    jito_pool.as_ptr(),
                    SYSTEM_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    0,
                    jito_data.as_ptr(),
                    jito_data.len(),
                ),
                0
            );
            let launch_mint_bytes = make_mint_bytes(10_000_000_000, 6);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    launch_mint.as_ptr(),
                    SPL_TOKEN_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    1,
                    launch_mint_bytes.as_ptr(),
                    launch_mint_bytes.len(),
                ),
                0
            );
            for (pk, mint, owner, amt) in [
                (ins_vault, usdc_mint, global_pk, 0u64),
                (admin_usdc, usdc_mint, admin, 500_000_000_000u64),
                (user_usdc, usdc_mint, user, 500_000_000_000u64),
                (admin_launch_ata, launch_mint, admin, 1_000_000_000u64),
                (user_launch_ata, launch_mint, user, 0u64),
            ] {
                let d = make_spl_bytes(mint, owner, amt);
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        SPL_TOKEN_PROGRAM_ID.as_ptr(),
                        1,
                        0,
                        1,
                        d.as_ptr(),
                        d.len(),
                    ),
                    0
                );
            }

            // 1. InitGlobalConfig (0x00) with TEE signer registered
            let mut ix_buf = [0u8; 1024];
            let init_g = InitGlobalArgs {
                usdc_mint,
                jitosol_mint: jito_mint,
                jito_stake_pool: jito_pool,
                insurance_vault: ins_vault,
                pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
                dcr_council_merkle_root: [0u8; 32],
                group_spot_micro_usdc: [150_000_000, 60_000_000_000, 1_000_000],
                group_maint_radius_bps: [2_000, 1_500, 500],
                group_init_radius_bps: [2_500, 2_000, 750],
                sol_lazer_feed_id: 2,
                sol_maint_weight_bps: 8_000,
                sol_init_weight_bps: 7_500,
                jitosol_maint_weight_bps: 7_500,
                jitosol_init_weight_bps: 7_000,
                bump: global_bump,
                tee_quorum_threshold: 1,
                _pad: [0u8; 6],
            };
            let n0 = encode_instruction_with_opcode(InstructionOpcode::InitGlobalConfig, &init_g, &mut ix_buf).unwrap();
            let tx0 = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![(admin, true, true), (global_pk, false, true), (SYSTEM_PROGRAM_ID, false, false)],
                ix_buf[..n0].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx0.as_ptr(), tx0.len()), 0);

            // Set GlobalConfig.last_oracle_sync_ts_s & tee_enclave_signers for host test
            let mut g_raw = vec![0u8; GLOBAL_CONFIG_SIZE];
            assert_eq!(
                meridian_arena_read_account(arena, global_pk.as_ptr(), g_raw.as_mut_ptr(), g_raw.len()),
                GLOBAL_CONFIG_SIZE as i64
            );
            let mut g_cfg: GlobalConfig = *bytemuck::from_bytes(&g_raw);
            g_cfg.last_oracle_sync_ts_s = 1_700_000_000;
            g_cfg.tee_enclave_signers[0] = tee_signer;
            let g_bytes = bytemuck::bytes_of(&g_cfg);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    global_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    g_bytes.as_ptr(),
                    g_bytes.len(),
                ),
                0
            );

            // 2. Stage 2: Market #1 + 0x0A InitOptionSeries + 0x0B InitTrancheVault (Senior) + 0x35 Deposit/Request/Execute + 0x4B Pledge/Unpledge
            let mkt1_id: u16 = 1;
            let (mkt1_pk, mkt1_b) = derive_pda(&[meridian_core::SEED_MARKET_STATE, &mkt1_id.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let mut mkt1 = MarketState::zeroed();
            mkt1.discriminator = DISC_MARKET_STATE;
            mkt1.market_id = mkt1_id;
            mkt1.bump = mkt1_b;
            mkt1.instrument_kind = 0;
            mkt1.market_status = 1;
            mkt1.usdc_vault = ins_vault;
            mkt1.mark_price_q64 = AlignedI128::from_i128(150_000_000i128 << 64);
            let mkt1_bytes = bytemuck::bytes_of(&mkt1);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    mkt1_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    mkt1_bytes.as_ptr(),
                    mkt1_bytes.len(),
                ),
                0
            );

            let opt_id: u64 = 101;
            let (opt_pk, opt_b) = derive_pda(&[SEED_OPTION_SERIES, &opt_id.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let z_opt = vec![0u8; meridian_core::OPTION_SERIES_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    opt_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_opt.as_ptr(),
                    z_opt.len(),
                ),
                0
            );
            let init_opt = InitOptionSeriesArgs {
                series_id: opt_id,
                underlying_market_id: 1,
                cluster_id: 1,
                expiry_ts_s: 1_702_592_000,
                notional_unit_micro: 1_000_000,
                max_series_oi_micro: 1_000_000_000_000,
                pyth_feed_id: [0u8; 32],
                authorized_cpi_program: MERIDIAN_STRUCTURED_PROGRAM_ID,
                authorized_cpi_authority: admin,
                spot_ref_q64: 150 * ONE_Q64,
                strike_q64: 165 * ONE_Q64,
                barrier_q64: 0,
                r_q64: ONE_Q64 / 20,
                q_q64: 0,
                dt_obs_q64: ONE_Q64 / 365,
                svi_a_q64: ONE_Q64 / 25,
                svi_b_q64: ONE_Q64 / 10,
                svi_rho_q64: -(ONE_Q64 / 4),
                svi_m_q64: 0,
                svi_sigma_q64: ONE_Q64 / 5,
                option_style: OPTION_STYLE_VANILLA,
                is_call: 1,
                flags: 0,
                bump: opt_b,
                _pad: [0u8; 4],
            };
            let n0a = encode_instruction_with_opcode(InstructionOpcode::InitOptionSeries, &init_opt, &mut ix_buf).unwrap();
            let tx0a = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (global_pk, false, false),
                    (admin, true, true),
                    (opt_pk, false, true),
                    (mkt1_pk, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                ix_buf[..n0a].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx0a.as_ptr(), tx0a.len()), 0);

            let kb = [TRANCHE_MUSD_SENIOR];
            let (tv_pk, tv_b) = derive_pda(&[SEED_TRANCHE_VAULT, &kb], &MERIDIAN_PROGRAM_ID).unwrap();
            let (tv_usdc_pk, tv_usdc_b) = derive_pda(&[SEED_TRANCHE_TOKEN_VAULT, &kb], &MERIDIAN_PROGRAM_ID).unwrap();
            let (tv_mint_pk, tv_mint_b) = derive_pda(&[SEED_TRANCHE_RECEIPT_MINT, &kb], &MERIDIAN_PROGRAM_ID).unwrap();
            let (tv_esc_pk, tv_esc_b) = derive_pda(&[SEED_TRANCHE_QUEUE_ESCROW, &kb], &MERIDIAN_PROGRAM_ID).unwrap();
            let user_tv_rec_ata = [0xAFu8; 32];
            let z_tv = vec![0u8; meridian_core::TRANCHE_VAULT_SIZE];
            let z_spl_acct = vec![0u8; 165];
            let z_spl_mint = vec![0u8; 82];
            for (pk, owner, buf) in [
                (tv_pk, MERIDIAN_PROGRAM_ID, z_tv.as_slice()),
                (tv_usdc_pk, SPL_TOKEN_PROGRAM_ID, z_spl_acct.as_slice()),
                (tv_mint_pk, SPL_TOKEN_PROGRAM_ID, z_spl_mint.as_slice()),
                (tv_esc_pk, SPL_TOKEN_PROGRAM_ID, z_spl_acct.as_slice()),
            ] {
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        owner.as_ptr(),
                        10_000_000,
                        0,
                        1,
                        buf.as_ptr(),
                        buf.len(),
                    ),
                    0
                );
            }
            let z_rec_ata = make_spl_bytes(tv_mint_pk, user, 0);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    user_tv_rec_ata.as_ptr(),
                    SPL_TOKEN_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    1,
                    z_rec_ata.as_ptr(),
                    z_rec_ata.len(),
                ),
                0
            );
            let usdc_mint_bytes = make_mint_bytes(1_000_000_000_000, 6);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    usdc_mint.as_ptr(),
                    SPL_TOKEN_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    0,
                    usdc_mint_bytes.as_ptr(),
                    usdc_mint_bytes.len(),
                ),
                0
            );
            let admin_tv_rec_ata = [0xB0u8; 32];
            let z_admin_rec = make_spl_bytes(tv_mint_pk, admin, 0);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    admin_tv_rec_ata.as_ptr(),
                    SPL_TOKEN_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    1,
                    z_admin_rec.as_ptr(),
                    z_admin_rec.len(),
                ),
                0
            );

            let init_tv = InitTrancheVaultArgs {
                tranche_kind: TRANCHE_MUSD_SENIOR,
                bump: tv_b,
                token_vault_bump: tv_usdc_b,
                receipt_mint_bump: tv_mint_b,
                queue_escrow_bump: tv_esc_b,
                allow_deposit: 1,
                _pad: [0u8; 2],
                initial_seed_usdc_micro: 100_000_000, // $100
                authorized_cpi_program: MERIDIAN_STRUCTURED_PROGRAM_ID,
                authorized_cpi_authority: admin,
                override_notice_sec: 0,
                override_epoch_sec: 0,
            };
            let n0b = encode_instruction_with_opcode(InstructionOpcode::InitTrancheVault, &init_tv, &mut ix_buf).unwrap();
            let tx0b = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (global_pk, false, false),
                    (admin, true, true),
                    (tv_pk, false, true),
                    (usdc_mint, false, false),
                    (tv_usdc_pk, false, true),
                    (tv_mint_pk, false, true),
                    (tv_esc_pk, false, true),
                    (admin_usdc, false, true),
                    (admin_tv_rec_ata, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                ix_buf[..n0b].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx0b.as_ptr(), tx0b.len()), 0);

            // 0x35 Deposit $50 as `user`
            let dep_tv = ManageTrancheVaultArgs {
                sub_op: TRANCHE_SUBOP_DEPOSIT,
                tranche_kind: TRANCHE_MUSD_SENIOR,
                bump: tv_b,
                _pad: [0u8; 5],
                amount_or_shares: 50_000_000,
                ticket_id: 0,
                min_shares_or_assets_out: 1,
                extra_u64: 0,
            };
            let ndep = encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &dep_tv, &mut ix_buf).unwrap();
            let tx_dep = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (global_pk, false, false),
                    (user, true, true),
                    (tv_pk, false, true),
                    (user_usdc, false, true),
                    (tv_usdc_pk, false, true),
                    (tv_mint_pk, false, true),
                    (user_tv_rec_ata, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                ix_buf[..ndep].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx_dep.as_ptr(), tx_dep.len()), 0);

            // 0x42 (deposit $1 USDC to auto-initialize MarginAccount) + 0x4B Pledge 20_000_000 Senior receipt shares -> Unpledge 20_000_000
            let (user_margin_pk, _) = derive_pda(&[SEED_MARGIN, &user, &0u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let z_margin = vec![0u8; MARGIN_ACCOUNT_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    user_margin_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_margin.as_ptr(),
                    z_margin.len(),
                ),
                0
            );
            let dep_m_args = meridian_core::payloads::CollateralArgs {
                is_deposit: 1,
                asset_id: meridian_core::payloads::ASSET_USDC,
                amount: 1_000_000,
            };
            let n42 = encode_instruction_with_opcode(InstructionOpcode::DepositOrWithdrawMargin, &dep_m_args, &mut ix_buf).unwrap();
            let tx42 = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (user, true, false),
                    (global_pk, false, true),
                    (user_margin_pk, false, true),
                    (user_usdc, false, true),
                    (ins_vault, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                ix_buf[..n42].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx42.as_ptr(), tx42.len()), 0);

            let (ce_pk, ce_b) = derive_pda(&[SEED_COLLATERAL_EXT, &user_margin_pk], &MERIDIAN_PROGRAM_ID).unwrap();
            let (cv_pk, cv_b) = derive_pda(&[SEED_COLLATERAL_VAULT, &tv_mint_pk], &MERIDIAN_PROGRAM_ID).unwrap();
            let z_ce = [0u8; meridian_core::COLLATERAL_EXT_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    ce_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_ce.as_ptr(),
                    z_ce.len(),
                ),
                0
            );
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    cv_pk.as_ptr(),
                    SPL_TOKEN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_spl_acct.as_ptr(),
                    z_spl_acct.len(),
                ),
                0
            );
            let pledge_args = ManageCollateralExtArgs {
                sub_op: COLL_EXT_SUBOP_PLEDGE,
                source_kind: COLLATERAL_SOURCE_TRANCHE_VAULT_SPL,
                bump: ce_b,
                vault_bump: cv_b,
                haircut_bps_hint: 1_000,
                _pad: [0u8; 2],
                amount: 20_000_000,
                seize_deficit_micro: 0,
                _reserved: 0,
            };
            let n4b_p = encode_instruction_with_opcode(InstructionOpcode::ManageCollateralExt, &pledge_args, &mut ix_buf).unwrap();
            let tx4b_p = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (global_pk, false, false),
                    (user, true, true),
                    (user_margin_pk, false, true),
                    (ce_pk, false, true),
                    (tv_mint_pk, false, false),
                    (tv_pk, false, false),
                    (user_tv_rec_ata, false, true),
                    (cv_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                ix_buf[..n4b_p].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx4b_p.as_ptr(), tx4b_p.len()), 0);

            let mut unpledge_args = pledge_args;
            unpledge_args.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
            let n4b_u = encode_instruction_with_opcode(InstructionOpcode::ManageCollateralExt, &unpledge_args, &mut ix_buf).unwrap();
            let tx4b_u = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (global_pk, false, false),
                    (user, true, true),
                    (user_margin_pk, false, true),
                    (ce_pk, false, true),
                    (tv_mint_pk, false, false),
                    (tv_pk, false, false),
                    (user_tv_rec_ata, false, true),
                    (cv_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                ix_buf[..n4b_u].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx4b_u.as_ptr(), tx4b_u.len()), 0);

            // 0x35 Request withdraw (10_000_000 shares) -> advance GlobalConfig clock +72h -> Execute withdraw
            let ticket_id: u64 = 1;
            let (ticket_pk, ticket_b) = derive_pda(
                &[SEED_WITHDRAW_TICKET, &tv_pk, &user, &ticket_id.to_le_bytes()],
                &MERIDIAN_PROGRAM_ID,
            )
            .unwrap();
            let z_ticket = [0u8; meridian_core::WITHDRAW_TICKET_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    ticket_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_ticket.as_ptr(),
                    z_ticket.len(),
                ),
                0
            );
            let req_wd = ManageTrancheVaultArgs {
                sub_op: TRANCHE_SUBOP_REQUEST_WITHDRAW,
                tranche_kind: TRANCHE_MUSD_SENIOR,
                bump: ticket_b,
                _pad: [0u8; 5],
                amount_or_shares: 10_000_000,
                ticket_id,
                min_shares_or_assets_out: 0,
                extra_u64: 0,
            };
            let nreq = encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &req_wd, &mut ix_buf).unwrap();
            let tx_req = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (global_pk, false, false),
                    (user, true, true),
                    (tv_pk, false, true),
                    (ticket_pk, false, true),
                    (user_tv_rec_ata, false, true),
                    (tv_esc_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                ix_buf[..nreq].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx_req.as_ptr(), tx_req.len()), 0);

            // Advance GlobalConfig ts +73h so 72h withdraw ticket matures cleanly
            g_cfg.last_oracle_sync_ts_s = 1_700_262_800;
            let g_bytes2 = bytemuck::bytes_of(&g_cfg);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    global_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    g_bytes2.as_ptr(),
                    g_bytes2.len(),
                ),
                0
            );
            let exec_wd = ManageTrancheVaultArgs {
                sub_op: TRANCHE_SUBOP_EXECUTE_WITHDRAW,
                tranche_kind: TRANCHE_MUSD_SENIOR,
                bump: tv_b,
                _pad: [0u8; 5],
                amount_or_shares: 0,
                ticket_id,
                min_shares_or_assets_out: 1,
                extra_u64: 0,
            };
            let nexec = encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &exec_wd, &mut ix_buf).unwrap();
            let tx_exec = pack_ixs(&[(
                &MERIDIAN_PROGRAM_ID,
                vec![
                    (global_pk, false, false),
                    (user, true, true),
                    (tv_pk, false, true),
                    (ticket_pk, false, true),
                    (tv_esc_pk, false, true),
                    (tv_mint_pk, false, true),
                    (tv_usdc_pk, false, true),
                    (user_usdc, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                ix_buf[..nexec].to_vec(),
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx_exec.as_ptr(), tx_exec.len()), 0);

            // 3. Structured Notes: 0x80 InitOpAmmPool -> 0x81 CreateSeries -> quote -> 0xFFFF + 0x82 MintStructuredNote -> 0x85 Redeem
            let pool_id: u16 = 0;
            let (pool_pk, pool_b) = derive_pda(&[SEED_OP_AMM_POOL, &pool_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let z_pool = vec![0u8; OP_AMM_POOL_STATE_SIZE];
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    pool_pk.as_ptr(),
                    MERIDIAN_STRUCTURED_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_pool.as_ptr(),
                    z_pool.len(),
                ),
                0
            );
            let init_pool = InitOpAmmPoolArgs {
                pool_id,
                risk_group_id: 0,
                bump: pool_b,
                min_digital_cliff_tau_min: 30,
                _pad: [0u8; 3],
                e_mlp_micro: 1_000_000_000_000,
                svi_a_q64: ONE_Q64 / 25,
                svi_b_q64: ONE_Q64 / 10,
                svi_rho_q64: -(ONE_Q64 / 4),
                svi_m_q64: 0,
                svi_sigma_q64: ONE_Q64 / 5,
                rf_rate_q64: ONE_Q64 / 20,
                q_yield_q64: ONE_Q64 / 16,
            };
            let tx80_data = encode_structured(StructuredOpcode::InitOpAmmPool, &init_pool);
            let tx80 = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (admin, true, true),
                    (pool_pk, false, true),
                    (tv_pk, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                tx80_data,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx80.as_ptr(), tx80.len()), 0);

            let series_id: u64 = 1;
            let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &series_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let (s_auth_pk, s_auth_b) = derive_pda(&[SEED_SERIES_AUTH, &series_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let (s_mint_pk, s_mint_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &series_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let (s_vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &series_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let (s_margin_pk, _) = derive_pda(&[SEED_MARGIN, &s_auth_pk, &0u16.to_le_bytes()], &MERIDIAN_PROGRAM_ID).unwrap();
            let (s_rec_pk, s_rec_b) = derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &user], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let user_s_rec_ata = [0xB1u8; 32];
            let z_series = vec![0u8; STRUCTURED_NOTE_SERIES_SIZE];
            let z_rec = vec![0u8; meridian_structured_core::NOTE_RECEIPT_ACCOUNT_SIZE];
            for (pk, owner, buf) in [
                (s_pk, MERIDIAN_STRUCTURED_PROGRAM_ID, z_series.as_slice()),
                (s_mint_pk, SPL_TOKEN_PROGRAM_ID, z_spl_mint.as_slice()),
                (s_vault_pk, SPL_TOKEN_PROGRAM_ID, z_spl_acct.as_slice()),
                (s_rec_pk, MERIDIAN_STRUCTURED_PROGRAM_ID, z_rec.as_slice()),
            ] {
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        owner.as_ptr(),
                        10_000_000,
                        0,
                        1,
                        buf.as_ptr(),
                        buf.len(),
                    ),
                    0
                );
            }
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    s_auth_pk.as_ptr(),
                    SYSTEM_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    core::ptr::null(),
                    0,
                ),
                0
            );
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    s_margin_pk.as_ptr(),
                    MERIDIAN_PROGRAM_ID.as_ptr(),
                    10_000_000,
                    0,
                    1,
                    z_margin.as_ptr(),
                    z_margin.len(),
                ),
                0
            );
            let z_s_ata = make_spl_bytes(s_mint_pk, user, 0);
            assert_eq!(
                meridian_arena_upsert_account(
                    arena,
                    user_s_rec_ata.as_ptr(),
                    SPL_TOKEN_PROGRAM_ID.as_ptr(),
                    1,
                    0,
                    1,
                    z_s_ata.as_ptr(),
                    z_s_ata.len(),
                ),
                0
            );

            let create_series = CreateSeriesArgs {
                series_id,
                template_kind: TEMPLATE_MBASIS_SOL,
                series_type: SERIES_TYPE_OPEN_ENDED_VAULT,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: s_auth_b,
                mint_bump: s_mint_b,
                obs_count: 0,
                expiry_ts_s: 1_702_854_800,
                cliff_vest_s: 86_400,
                strike_price_micro: 150_000_000,
                barrier_ki_micro: 0,
                coupon_bps: 1_200,
                pyth_lazer_feed_id: 2,
                seed_usdc_micro: 100_000_000,
            };
            let tx81_data = encode_structured(StructuredOpcode::CreateStructuredSeries, &create_series);
            let tx81 = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (admin, true, true),
                    (s_pk, false, true),
                    (s_auth_pk, false, true),
                    (s_mint_pk, false, true),
                    (s_vault_pk, false, true),
                    (admin_usdc, false, true),
                    (global_pk, false, true),
                    (ins_vault, false, true),
                    (s_margin_pk, false, true),
                    (MERIDIAN_PROGRAM_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                tx81_data,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx81.as_ptr(), tx81.len()), 0);

            // Check FFI OP-AMM quote helper
            let mut op_amm_spread: u64 = 0;
            assert_eq!(
                meridian_structured_quote_op_amm(
                    arena,
                    s_pk.as_ptr(),
                    pool_pk.as_ptr(),
                    10_000_000,
                    150_000_000,
                    &mut op_amm_spread,
                ),
                0
            );
            assert!(op_amm_spread > 0);

            // Atomic [0: Lazer Ed25519SigVerify, 1: Maker RFQ Ed25519SigVerify, 2: 0x82 MintStructuredNote]
            let lazer_msg = build_lazer_msg(1_700_262_800_000_000, 2, 150_000_000, 10);
            let mut lazer_ed = [0u8; 256];
            let l_ed_len = write_ed25519_ix_data(&[lazer_signer], &[[0x12u8; 64]], &lazer_msg, SELF_INSTRUCTION_INDEX, &mut lazer_ed).unwrap();

            let rfq_spread = op_amm_spread.saturating_sub(1).max(1_000);
            let rfq_msg = StructuredRfqQuoteMsg {
                domain: *RFQ_DOMAIN_PREFIX,
                program_id: MERIDIAN_STRUCTURED_PROGRAM_ID,
                series_pubkey: s_pk,
                maker_pubkey: maker,
                taker_pubkey: user,
                side: 0,
                _pad: [0u8; 7],
                shares: 10_000_000,
                quote_spread_micro: rfq_spread,
                expiry_ts_s: 1_700_262_900,
                nonce: 1,
            };
            let mut rfq_ed = [0u8; 512];
            let rfq_encoded = rfq_msg.encode();
            let r_ed_len = write_ed25519_ix_data(&[maker], &[[0x34u8; 64]], &rfq_encoded, SELF_INSTRUCTION_INDEX, &mut rfq_ed).unwrap();

            let mint_args = MintNoteArgs {
                shares_to_mint: 10_000_000,
                max_total_debit_micro: 100_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: 1,
                use_rfq: 1,
                receipt_bump: s_rec_b,
                _pad: [0u8; 4],
                rfq_nonce: 1,
                rfq_expiry_ts_s: 1_700_262_900,
                rfq_quote_spread_micro: rfq_spread,
            };
            let tx82_data = encode_structured(StructuredOpcode::MintStructuredNote, &mint_args);
            let tx82 = pack_ixs(&[
                (&ED25519_PROGRAM_ID, vec![], lazer_ed[..l_ed_len].to_vec()),
                (&ED25519_PROGRAM_ID, vec![], rfq_ed[..r_ed_len].to_vec()),
                (
                    &MERIDIAN_STRUCTURED_PROGRAM_ID,
                    vec![
                        (user, true, true),
                        (user_usdc, false, true),
                        (user_s_rec_ata, false, true),
                        (s_rec_pk, false, true),
                        (s_pk, false, true),
                        (s_auth_pk, false, false),
                        (s_mint_pk, false, true),
                        (s_vault_pk, false, true),
                        (pool_pk, false, true),
                        (s_margin_pk, false, true),
                        (global_pk, false, true),
                        (ins_vault, false, true),
                        (PYTH_LAZER_STORAGE_ID, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                        (MERIDIAN_PROGRAM_ID, false, false),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                        (SYSTEM_PROGRAM_ID, false, false),
                    ],
                    tx82_data,
                ),
            ]);
            assert_eq!(meridian_arena_exec_tx(arena, tx82.as_ptr(), tx82.len()), 0);

            // Instant exit redeem (0x85) partial 5_000_000 shares
            let redeem_args = RedeemNoteArgs {
                shares: 5_000_000,
                instant_exit: 1,
                lazer_ed25519_ix: 0xFF,
                _pad: [0u8; 6],
            };
            let tx85_data = encode_structured(StructuredOpcode::RedeemStructuredNote, &redeem_args);
            let tx85 = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (user, true, true),
                    (user_usdc, false, true),
                    (user_s_rec_ata, false, true),
                    (s_rec_pk, false, true),
                    (s_pk, false, true),
                    (s_auth_pk, false, false),
                    (s_mint_pk, false, true),
                    (s_vault_pk, false, true),
                    (s_margin_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault, false, true),
                    (MERIDIAN_PROGRAM_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                tx85_data,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx85.as_ptr(), tx85.len()), 0);

            // 4. Fair-Genesis: 0x88 Init -> 0x89 Commit -> 0x8B VrfClose -> 0x8D Reveal/Clear -> 0x8F Claim -> 0x90 ClaimTeeBond
            let auction_id: u64 = 77;
            let (auct_pk, auct_b) = derive_pda(&[SEED_FAIR_GENESIS, &auction_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let (auct_auth_pk, auct_auth_b) = derive_pda(&[SEED_AUCTION_AUTH, &auction_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let (auct_usdc_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &auction_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let (auct_tok_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &auction_id.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let bid_seq: u32 = 0;
            let (bid_pk, bid_b) = derive_pda(&[SEED_GENESIS_BID, &auct_pk, &user, &bid_seq.to_le_bytes()], &MERIDIAN_STRUCTURED_PROGRAM_ID).unwrap();
            let z_auct = vec![0u8; FAIR_GENESIS_AUCTION_SIZE];
            let z_bid = vec![0u8; GENESIS_BID_RECEIPT_SIZE];
            for (pk, owner, buf) in [
                (auct_pk, MERIDIAN_STRUCTURED_PROGRAM_ID, z_auct.as_slice()),
                (auct_auth_pk, SYSTEM_PROGRAM_ID, &[][..]),
                (auct_usdc_pk, SPL_TOKEN_PROGRAM_ID, z_spl_acct.as_slice()),
                (auct_tok_pk, SPL_TOKEN_PROGRAM_ID, z_spl_acct.as_slice()),
                (bid_pk, MERIDIAN_STRUCTURED_PROGRAM_ID, z_bid.as_slice()),
            ] {
                assert_eq!(
                    meridian_arena_upsert_account(
                        arena,
                        pk.as_ptr(),
                        owner.as_ptr(),
                        10_000_000,
                        0,
                        1,
                        buf.as_ptr(),
                        buf.len(),
                    ),
                    0
                );
            }

            let init_gen = InitGenesisArgs {
                auction_id,
                target_kind: GENESIS_TARGET_SPOT,
                bump: auct_b,
                auth_bump: auct_auth_b,
                _pad: [0u8; 5],
                total_supply_lots: 1_000_000,
                anchor_floor_price_micro: 1_000_000,
                organic_quorum_micro: 100_000_000,
                max_bid_usdc_micro: 500_000_000,
                min_slot_delay: 2,
                vest_slots: 100,
                tee_bond_micro: 50_000_000,
                target_mint_or_market: launch_mint,
            };
            let tx88_data = encode_structured(StructuredOpcode::InitFairGenesisAuction, &init_gen);
            let tx88 = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (admin, true, true),
                    (auct_pk, false, true),
                    (auct_auth_pk, false, false),
                    (auct_usdc_pk, false, true),
                    (auct_tok_pk, false, true),
                    (admin_launch_ata, false, true),
                    (admin_usdc, false, true),
                    (launch_mint, false, false),
                    (usdc_mint, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                tx88_data,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx88.as_ptr(), tx88.len()), 0);

            let max_px: u64 = 2_000_000;
            let escrow_amt: u64 = 200_000_000;
            let salt = [0x99u8; 32];
            let bid_commit = compute_bid_commit_hash(&auct_pk, &user, bid_seq, max_px, escrow_amt, &salt);
            let commit_args = CommitBidArgs {
                bid_seq,
                receipt_bump: bid_b,
                _pad: [0u8; 3],
                escrow_usdc_micro: escrow_amt,
                bid_commit,
            };
            let tx89_data = encode_structured(StructuredOpcode::CommitGenesisBid, &commit_args);
            let tx89 = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (user, true, true),
                    (user_usdc, false, true),
                    (auct_pk, false, true),
                    (bid_pk, false, true),
                    (auct_usdc_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                tx89_data,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx89.as_ptr(), tx89.len()), 0);

            let mut auct_raw = vec![0u8; FairGenesisAuction::EXACT_SIZE];
            assert_eq!(
                meridian_arena_read_account(arena, auct_pk.as_ptr(), auct_raw.as_mut_ptr(), auct_raw.len()),
                FairGenesisAuction::EXACT_SIZE as i64
            );
            let auct_view: &FairGenesisAuction = bytemuck::from_bytes(&auct_raw);
            let vrf_close_slot = auct_view.w_min_slot + 5;
            let sum_root = [0x55u8; 32];
            let mut vrf_msg = [0u8; GENESIS_VRF_MSG_LEN];
            vrf_msg[0..16].copy_from_slice(GENESIS_VRF_DOMAIN_PREFIX);
            vrf_msg[16..48].copy_from_slice(&auct_pk);
            vrf_msg[48..56].copy_from_slice(&vrf_close_slot.to_le_bytes());
            vrf_msg[56..88].copy_from_slice(&sum_root);
            let mut vrf_ed = [0u8; 256];
            let v_ed_len = write_ed25519_ix_data(&[tee_signer], &[[0x56u8; 64]], &vrf_msg, SELF_INSTRUCTION_INDEX, &mut vrf_ed).unwrap();

            let fin_p1 = FinalizeP1Args {
                sum_tree_root: sum_root,
                root_total_escrow_micro: escrow_amt,
                vrf_close_slot,
                root_bid_count: 1,
                ed25519_ix: 0,
                num_nonzero_buckets: 1,
                _pad: [0u8; 10],
            };
            let entry = FinalizeP1BucketEntry {
                bucket_idx: 4,
                _pad: [0u8; 7],
                amount_usdc_micro: escrow_amt,
            };
            let mut p1_buf = encode_structured(StructuredOpcode::FinalizeP1VrfClose, &fin_p1);
            let p1_entry_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
            p1_buf.extend_from_slice(
                core::slice::from_raw_parts(&entry as *const _ as *const u8, p1_entry_sz),
            );
            let tx8b = pack_ixs(&[
                (&ED25519_PROGRAM_ID, vec![], vrf_ed[..v_ed_len].to_vec()),
                (
                    &MERIDIAN_STRUCTURED_PROGRAM_ID,
                    vec![
                        (admin, true, false),
                        (auct_pk, false, true),
                        (global_pk, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                    ],
                    p1_buf,
                ),
            ]);
            assert_eq!(meridian_arena_exec_tx(arena, tx8b.as_ptr(), tx8b.len()), 0);

            // 0x8D Reveal & Clear: Step 1 (finalize_epoch = 1 clears P1 -> P2_CCA), Step 2 (finalize_epoch = 2 settles auction)
            let rev_hdr = RevealClearArgs {
                item_count: 1,
                finalize_epoch: 1,
                _pad: [0u8; 5],
            };
            let rev_item = RevealBidItem {
                bid_seq,
                _pad: [0u8; 4],
                max_price_micro: max_px,
                salt,
            };
            let mut rev_buf = encode_structured(StructuredOpcode::RevealAndClearGenesisBatch, &rev_hdr);
            let rev_item_sz = core::mem::size_of::<RevealBidItem>();
            rev_buf.extend_from_slice(
                core::slice::from_raw_parts(&rev_item as *const _ as *const u8, rev_item_sz),
            );
            let tx8d = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (admin, true, false),
                    (auct_pk, false, true),
                    (auct_auth_pk, false, false),
                    (auct_usdc_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (bid_pk, false, true),
                    (user_usdc, false, true),
                ],
                rev_buf,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx8d.as_ptr(), tx8d.len()), 0);

            let rev_hdr2 = RevealClearArgs {
                item_count: 0,
                finalize_epoch: 2,
                _pad: [0u8; 5],
            };
            let rev_buf2 = encode_structured(StructuredOpcode::RevealAndClearGenesisBatch, &rev_hdr2);
            let tx8d2 = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (admin, true, false),
                    (auct_pk, false, true),
                    (auct_auth_pk, false, false),
                    (auct_usdc_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                rev_buf2,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx8d2.as_ptr(), tx8d2.len()), 0);

            // 0x8F ClaimVestedGenesisTokens
            let claim_args = ClaimGenesisArgs { bid_seq };
            let tx8f_data = encode_structured(StructuredOpcode::ClaimVestedGenesisTokens, &claim_args);
            let tx8f = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (user, true, true),
                    (user_launch_ata, false, true),
                    (auct_pk, false, true),
                    (auct_auth_pk, false, false),
                    (bid_pk, false, true),
                    (auct_tok_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                tx8f_data,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx8f.as_ptr(), tx8f.len()), 0);

            // 0x90 ClaimTeeBond
            let tx90_data = vec![StructuredOpcode::ClaimTeeBond as u8];
            let tx90 = pack_ixs(&[(
                &MERIDIAN_STRUCTURED_PROGRAM_ID,
                vec![
                    (admin, true, true),
                    (admin_usdc, false, true),
                    (auct_pk, false, true),
                    (auct_auth_pk, false, false),
                    (auct_usdc_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                tx90_data,
            )]);
            assert_eq!(meridian_arena_exec_tx(arena, tx90.as_ptr(), tx90.len()), 0);

            let mut bid_raw = vec![0u8; GENESIS_BID_RECEIPT_SIZE];
            let _ = meridian_arena_read_account(arena, bid_pk.as_ptr(), bid_raw.as_mut_ptr(), GENESIS_BID_RECEIPT_SIZE);

            // Verify exact 0 drift conservation across ALL Stage 1-3 subsystems!
            let mut rep: ConservationReport = core::mem::zeroed();
            assert_eq!(meridian_arena_verify_conservation(arena, &mut rep), 0);
            assert_eq!(
                rep.drift_micro_usdc, 0,
                "Stage 3 dual-program conservation drift MUST be 0! got {}",
                rep.drift_micro_usdc
            );
            assert_eq!(rep.pm_amm_solvency_ok, 1);
            assert_eq!(rep.slab_integrity_ok, 1);
            assert_eq!(rep.conservation_ok, 1);

            meridian_arena_destroy(arena);
        }
    }
}
