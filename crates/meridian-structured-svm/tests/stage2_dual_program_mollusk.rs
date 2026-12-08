#![cfg(feature = "mollusk-bench")]
#![deny(clippy::float_arithmetic)]

//! Dual-Program Compiled-SBF Mollusk Verification Suite for Stage 2:
//! Loads BOTH `meridian_program.so` (`meridian-clearing`) and `meridian_structured.so`
//! (`meridian-structured`) alongside Classic SPL `Tokenkeg` + `SystemProgram` in a single
//! Mollusk SBF runtime and measures real SBF Compute Units across:
//! 1. Stage 2 clearinghouse opcodes (`0x0A, 0x0B, 0x0C, 0x15, 0x25, 0x35, 0x4B, 0x4C, 0x09 6..=8`)
//! 2. Dual-program CPI from `meridian_structured.so` (`0x80..=0x86`) into `meridian_program.so`
//!    (`0x42` via zero-data `series_auth_pda`) + `Tokenkeg`
//! 3. Fair-Genesis (`0x88..=0x8F`) SBF CUs (`0x88` 8,192 B CreateAccount & `0x8D` < 200,000 CUs)

use std::collections::BTreeMap;
use std::path::PathBuf;

use meridian_core::{
    encode_instruction_with_opcode,
    payloads::{
        CloseAccountArgs, CollateralArgs, HybridTradeArgs, InitGlobalArgs, InitMarketArgs,
        InitOrFundVaultArgs, LiquidateArgs, PlaceMakerArgs, SyncLazerArgs, ASSET_USDC,
        CLOSE_TARGET_COLLATERAL_EXT, CLOSE_TARGET_OPTION_SERIES, CLOSE_TARGET_WITHDRAW_TICKET,
        TIF_IMMEDIATE_OR_CANCEL,
    },
    stage2_payloads::{
        ExecuteSafetyWaterfallArgs, InitOptionSeriesArgs, InitRiskLedgerOrClusterArgs,
        InitTrancheVaultArgs, ManageCollateralExtArgs, ManageTrancheVaultArgs,
        MarkOrExpireOptionSeriesArgs, TradeOrSettleOptionSeriesArgs, COLL_EXT_SUBOP_PLEDGE,
        COLL_EXT_SUBOP_REFRESH_VALUATION, COLL_EXT_SUBOP_UNPLEDGE, OPTION_MARK_EXPIRE_AND_FREEZE,
        OPTION_MARK_SURFACE, OPTION_TRADE_SUBOP_CLOSE_CPI, OPTION_TRADE_SUBOP_OPEN_CPI,
        OPTION_TRADE_SUBOP_SETTLE_SERIES, RISK_SUBOP_INIT_CLUSTER, RISK_SUBOP_INIT_LEDGER,
        RISK_SUBOP_SYNC_GRADUATION, TRANCHE_SUBOP_DEPOSIT, TRANCHE_SUBOP_EXECUTE_WITHDRAW,
        TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI, TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
        TRANCHE_SUBOP_REQUEST_WITHDRAW, TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
        TRANCHE_SUBOP_UPDATE_GATE_AND_IV, WATERFALL_SUBOP_ABSORB_BAD_DEBT,
        WATERFALL_SUBOP_ROUTE_YIELD, WATERFALL_SUBOP_SETTLE_SENIOR_BASIS,
    },
    stage2_state::{
        CollateralExt, MarketRiskLedger, OptionSeriesState, TrancheVaultState,
        WithdrawNoticeTicket, COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
        COLLATERAL_SOURCE_TRANCHE_VAULT_SPL, MARKET_TIER_BLUE_CHIP, MARKET_TIER_GRADUATED_CAP,
        MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, OPTION_STATUS_SETTLED, OPTION_STYLE_BARRIER_DI_PUT,
        TICKET_STATUS_PENDING, TICKET_STATUS_SETTLED, TICKET_STATUS_SWEPT_STALE_OR_DUST,
        TRANCHE_MLP, TRANCHE_MTAIL, TRANCHE_MUSD_SENIOR, TRANCHE_SITG,
    },
    state::{
        GlobalConfig, MarginAccount, OrderbookSlab, INSTRUMENT_LINEAR_PERP, ORDER_FLAG_POST_ONLY,
        RESOLUTION_PERPETUAL, VAULT_KIND_BACKSTOP_MLP,
    },
    GLOBAL_CONFIG_SIZE, LIQUIDITY_VAULT_SIZE, MARKET_STATE_SIZE, ORDERBOOK_SLAB_SIZE,
    SEED_COLLATERAL_EXT, SEED_COLLATERAL_VAULT, SEED_CORRELATION_CLUSTER, SEED_GLOBAL_CONFIG,
    SEED_MARGIN, SEED_MARKET_RISK_LEDGER, SEED_MARKET_STATE, SEED_MARKET_VAULT, SEED_OPTION_SERIES,
    SEED_SLAB, SEED_TRANCHE_QUEUE_ESCROW, SEED_TRANCHE_RECEIPT_MINT, SEED_TRANCHE_TOKEN_VAULT,
    SEED_TRANCHE_VAULT, SEED_VAULT_POOL, SEED_WITHDRAW_TICKET,
};
use meridian_math::{bps_to_q64, ONE_Q64};
use meridian_structured_core::{
    compute_bid_commit_hash, compute_structured_bookbuild_allocation,
    derive_prediction_opening_prob_bps, find_bucket_idx, hash_price_histogram_usdc,
    sum_tree_leaf_hash, sum_tree_node_hash, CancelBidArgs, ChallengeMisbucketReveal,
    ChallengeTeeArgs, ClaimGenesisArgs, CommitBidArgs, CreateSeriesArgs, EarlySellArgs,
    ExitNoticeArgs, FairGenesisAuction, FinalizeP1Args, FinalizeP1BucketEntry, GenesisBidReceipt,
    InitGenesisArgs, InitOpAmmPoolArgs, MintNoteArgs, NoteReceiptAccount, ObserveArgs,
    OpAmmPoolState, RedeemNoteArgs, RevealBidItem, RevealClearArgs, SeriesPoolBinding,
    StructuredError, StructuredLegDesc, StructuredNoteSeries, StructuredOpcode,
    StructuredRfqQuoteMsg, SumTreeSibling, UpdateOpAmmArgs, BID_PHASE_1, BID_PHASE_2,
    BID_STATUS_CANCELLED, BID_STATUS_CLAIMED, BID_STATUS_COMMITTED, BID_STATUS_CUSTODY_LOCKED,
    BID_STATUS_EARLY_EXITED_POL, BID_STATUS_REFUNDED, BID_STATUS_REVEALED, BUCKET_IDX_BELOW_FLOOR,
    DEFAULT_SURVIVAL_WEIGHT_BPS, DISC_OP_AMM_POOL_STATE, EXEC_SOURCE_MAKER_RFQ,
    GENESIS_HISTOGRAM_BUCKETS, GENESIS_PHASE_ABORTED, GENESIS_PHASE_P1_CHALLENGE,
    GENESIS_PHASE_P2_CCA, GENESIS_PHASE_SETTLED, GENESIS_PHASE_TEE_FALLBACK_REVEAL,
    GENESIS_TARGET_PREDICTION, GENESIS_TARGET_SPOT, LEG_FLAG_EXTINGUISHED, LEG_FLAG_IS_ABOVE_DIG,
    LEG_FLAG_IS_PUT, LEG_KIND_DIGITAL_SIMPLEX, LEG_KIND_FIXED_YIELD, LEG_KIND_OPTION,
    NO_ED25519_IX, OP_AMM_POOL_STATE_SIZE, PREDICTION_PROB_SCALE_MICRO, RECEIPT_POOL_FLAG_BOUND,
    RECEIPT_POOL_FLAG_CAP_TRACKED, RFQ_DOMAIN_PREFIX, SEED_AUCTION_AUTH, SEED_FAIR_GENESIS,
    SEED_GENESIS_BID, SEED_GENESIS_TOKEN_VAULT, SEED_GENESIS_USDC_VAULT, SEED_NOTE_RECEIPT,
    SEED_NOTE_SERIES, SEED_OP_AMM_POOL, SEED_SERIES_AUTH, SEED_SERIES_POOL,
    SEED_SERIES_RECEIPT_MINT, SEED_SERIES_USDC_VAULT, SERIES_FEE_FLAG_CAP_TRACKED,
    SERIES_FEE_FLAG_POOL_BOUND, SERIES_POOL_BINDING_SIZE, SERIES_STATUS_AUTOCALLED_EARLY,
    SERIES_STATUS_BREAKER_UNWOUND, SERIES_STATUS_CREDIT_DEFAULT, SERIES_STATUS_KNOCKED_OUT,
    SERIES_STATUS_MATURED_PAR, SERIES_STATUS_SETTLED, TEMPLATE_BASIS_TRADE, TEMPLATE_CLN,
    TEMPLATE_DELTA_NEUTRAL_YIELD, TEMPLATE_ETN, TEMPLATE_LEVERAGED_BOOSTER, TEMPLATE_MBASIS_SOL,
    TEMPLATE_PPN, TEMPLATE_RANGE_ACCRUAL, TEMPLATE_REVERSE_CONVERTIBLE, TEMPLATE_SHARK_FIN,
    TEMPLATE_SOL_AUTOCALLABLE, TEMPLATE_SOL_COVERED_CALL,
};
use meridian_structured_svm::{
    build_genesis_vrf_close_msg, CLN_DCR_DOMAIN_PREFIX, CLN_DCR_MSG_LEN, ID as STRUCTURED_ID,
    OBSERVE_ACTION_AUTOCALL, OBSERVE_ACTION_CLN_DCR, OBSERVE_ACTION_MATURITY_SETTLE,
    OBSERVE_ACTION_SHARK_FIN_KO,
};
use meridian_svm::{
    cpi::{SPL_MINT_LEN, SPL_TOKEN_ACCOUNT_LEN, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID},
    ed25519::{
        write_ed25519_ix_data, write_single_sysvar_instructions, ED25519_PROGRAM_ID,
        LAZER_PROP_CONFIDENCE, LAZER_PROP_EMA_PRICE, LAZER_PROP_EXPONENT, LAZER_PROP_PRICE,
        PYTH_LAZER_OFFICIAL_MAGIC, PYTH_LAZER_PROGRAM_ID, PYTH_LAZER_STORAGE_ID,
        PYTH_LAZER_STORAGE_SIGNERS_OFFSET, SELF_INSTRUCTION_INDEX, SYSVAR_INSTRUCTIONS_ID,
    },
    loader::derive_pda,
    ID as CLEARING_ID,
};
use mollusk_svm::Mollusk;
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey_v4::Pubkey as SbfPubkey;

fn zeroed_pod_struct<T>() -> T {
    // SAFETY: All packed wire arg structs are pure POD byte layouts initialized before field writes.
    unsafe { core::mem::zeroed() }
}

fn to_pk(raw: [u8; 32]) -> SbfPubkey {
    SbfPubkey::new_from_array(raw)
}

fn resolve_sbf_elf(filename: &str) -> Vec<u8> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidates = [
        std::env::var("SBF_OUT_DIR")
            .ok()
            .map(|d| PathBuf::from(d).join(filename)),
        Some(manifest_dir.join("../../target/deploy").join(filename)),
        Some(PathBuf::from(format!("target/deploy/{filename}"))),
    ];
    let path = candidates
        .into_iter()
        .flatten()
        .find(|p| p.exists())
        .unwrap_or_else(|| panic!("missing compiled SBF binary {filename}; set SBF_OUT_DIR"));
    let bytes = std::fs::read(&path).expect("read .so");
    assert!(
        bytes.starts_with(b"\x7fELF"),
        "invalid ELF header in {}",
        path.display()
    );
    bytes
}

fn encode_structured_ix<T: Copy>(op: StructuredOpcode, args: &T, out: &mut [u8]) -> usize {
    let sz = core::mem::size_of::<T>();
    assert!(out.len() > sz);
    out[0] = op as u8;
    // SAFETY: `T` is `#[repr(C, packed)] Copy` and `out` has capacity `>= 1 + sz`.
    unsafe {
        core::ptr::copy_nonoverlapping(args as *const T as *const u8, out.as_mut_ptr().add(1), sz);
    }
    1 + sz
}

fn build_lazer_message_with_ema(
    ts_us: u64,
    feed_id: u32,
    price_micro: u64,
    conf_bps: u16,
    ema_micro: u64,
) -> [u8; 49] {
    let mut msg = [0u8; 49];
    let raw_price = (price_micro as i64) * 100;
    let raw_conf = if conf_bps == 0 {
        0i64
    } else {
        ((price_micro as u128 * conf_bps as u128) / 100).max(1) as i64
    };
    let raw_ema = (ema_micro as i64) * 100;
    msg[0..4].copy_from_slice(&PYTH_LAZER_OFFICIAL_MAGIC.to_le_bytes());
    msg[4..12].copy_from_slice(&ts_us.to_le_bytes());
    msg[12] = 1;
    msg[13] = 1;
    msg[14..18].copy_from_slice(&feed_id.to_le_bytes());
    msg[18] = 4;
    msg[19] = LAZER_PROP_PRICE;
    msg[20..28].copy_from_slice(&raw_price.to_le_bytes());
    msg[28] = LAZER_PROP_EXPONENT;
    msg[29..31].copy_from_slice(&(-8i16).to_le_bytes());
    msg[31] = LAZER_PROP_CONFIDENCE;
    msg[32..40].copy_from_slice(&raw_conf.to_le_bytes());
    msg[40] = LAZER_PROP_EMA_PRICE;
    msg[41..49].copy_from_slice(&raw_ema.to_le_bytes());
    msg
}

fn build_lazer_message(ts_us: u64, feed_id: u32, price_micro: u64, conf_bps: u16) -> [u8; 49] {
    build_lazer_message_with_ema(ts_us, feed_id, price_micro, conf_bps, price_micro)
}

fn write_two_sysvar_instructions(
    prog0: &[u8; 32],
    data0: &[u8],
    prog1: &[u8; 32],
    data1: &[u8],
    out: &mut [u8],
) -> usize {
    let off0 = 6usize;
    let ix0_len = 2 + 32 + 2 + data0.len();
    let off1 = off0 + ix0_len;
    let ix1_len = 2 + 32 + 2 + data1.len();
    let total = off1 + ix1_len + 2;
    assert!(out.len() >= total);
    out[0..2].copy_from_slice(&2u16.to_le_bytes());
    out[2..4].copy_from_slice(&(off0 as u16).to_le_bytes());
    out[4..6].copy_from_slice(&(off1 as u16).to_le_bytes());
    out[off0..off0 + 2].copy_from_slice(&0u16.to_le_bytes());
    out[off0 + 2..off0 + 34].copy_from_slice(prog0);
    out[off0 + 34..off0 + 36].copy_from_slice(&(data0.len() as u16).to_le_bytes());
    out[off0 + 36..off0 + 36 + data0.len()].copy_from_slice(data0);
    out[off1..off1 + 2].copy_from_slice(&0u16.to_le_bytes());
    out[off1 + 2..off1 + 34].copy_from_slice(prog1);
    out[off1 + 34..off1 + 36].copy_from_slice(&(data1.len() as u16).to_le_bytes());
    out[off1 + 36..off1 + 36 + data1.len()].copy_from_slice(data1);
    out[off1 + ix1_len..total].copy_from_slice(&2u16.to_le_bytes());
    total
}

#[allow(clippy::too_many_arguments)]
fn write_genesis_vrf_sysvar_with_below_floor(
    store: &mut BTreeMap<SbfPubkey, Account>,
    auc_pk: &[u8; 32],
    vrf_slot: u64,
    sum_tree_root: &[u8; 32],
    buckets: &[(u8, u64)],
    root_bid_count: u64,
    root_total_escrow_micro: u64,
    below_floor_escrow_micro: u64,
    signers: &[[u8; 32]],
) {
    let commit_chain_hash =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(*auc_pk)].data).commit_chain_hash;
    let mut hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
    for &(idx, amt) in buckets {
        hist[idx as usize] = hist[idx as usize].checked_add(amt).unwrap();
    }
    let hist_hash = hash_price_histogram_usdc(&hist);
    let vrf_msg = build_genesis_vrf_close_msg(
        auc_pk,
        vrf_slot,
        sum_tree_root,
        &hist_hash,
        &commit_chain_hash,
        root_bid_count,
        root_total_escrow_micro,
        below_floor_escrow_micro,
    );
    let sigs: Vec<[u8; 64]> = (0..signers.len())
        .map(|i| [(0x11u8).wrapping_mul((i as u8) + 1); 64])
        .collect();
    let mut ed_vrf = [0u8; 1024];
    let ed_vrf_len =
        write_ed25519_ix_data(signers, &sigs, &vrf_msg, SELF_INSTRUCTION_INDEX, &mut ed_vrf)
            .unwrap();
    let mut sys_vrf = make_prog_acct(solana_sdk_ids::sysvar::id(), 1536, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_vrf[..ed_vrf_len],
        &mut sys_vrf.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_vrf);
}

#[allow(clippy::too_many_arguments)]
fn write_genesis_vrf_sysvar(
    store: &mut BTreeMap<SbfPubkey, Account>,
    auc_pk: &[u8; 32],
    vrf_slot: u64,
    sum_tree_root: &[u8; 32],
    buckets: &[(u8, u64)],
    root_bid_count: u64,
    root_total_escrow_micro: u64,
    signers: &[[u8; 32]],
) {
    write_genesis_vrf_sysvar_with_below_floor(
        store,
        auc_pk,
        vrf_slot,
        sum_tree_root,
        buckets,
        root_bid_count,
        root_total_escrow_micro,
        0,
        signers,
    );
}

fn make_sys_acct(lamports: u64) -> Account {
    Account {
        lamports,
        data: vec![],
        owner: solana_sdk_ids::system_program::id(),
        executable: false,
        rent_epoch: 0,
    }
}

fn make_prog_acct(owner: SbfPubkey, space: usize, lamports: u64) -> Account {
    Account {
        lamports,
        data: vec![0u8; space],
        owner,
        executable: false,
        rent_epoch: 0,
    }
}

fn make_spl_mint(mint_auth: [u8; 32], decimals: u8, supply: u64) -> Account {
    let mut data = vec![0u8; SPL_MINT_LEN];
    data[0..4].copy_from_slice(&1u32.to_le_bytes());
    data[4..36].copy_from_slice(&mint_auth);
    data[36..44].copy_from_slice(&supply.to_le_bytes());
    data[44] = decimals;
    data[45] = 1;
    Account {
        lamports: 2_000_000,
        data,
        owner: mollusk_svm_programs_token::token::ID,
        executable: false,
        rent_epoch: 0,
    }
}

fn make_spl_token(mint: [u8; 32], owner: [u8; 32], amount: u64) -> Account {
    let mut data = vec![0u8; SPL_TOKEN_ACCOUNT_LEN];
    data[0..32].copy_from_slice(&mint);
    data[32..64].copy_from_slice(&owner);
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1;
    Account {
        lamports: 2_039_280,
        data,
        owner: mollusk_svm_programs_token::token::ID,
        executable: false,
        rent_epoch: 0,
    }
}

fn read_spl_amount(store: &BTreeMap<SbfPubkey, Account>, pk: [u8; 32]) -> u64 {
    let acc = &store[&to_pk(pk)];
    u64::from_le_bytes(acc.data[64..72].try_into().unwrap())
}

fn setup_dual_mollusk() -> (Mollusk, BTreeMap<SbfPubkey, Account>) {
    let clearing_elf = resolve_sbf_elf("meridian_program.so");
    let structured_elf = resolve_sbf_elf("meridian_structured.so");

    let mut mollusk = Mollusk::default();
    mollusk.add_program_with_loader_and_elf(
        &to_pk(CLEARING_ID),
        &mollusk_svm::program::loader_keys::LOADER_V3,
        &clearing_elf,
    );
    mollusk.add_program_with_loader_and_elf(
        &to_pk(STRUCTURED_ID),
        &mollusk_svm::program::loader_keys::LOADER_V3,
        &structured_elf,
    );
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk.sysvars.clock.unix_timestamp = 1_760_000_000;
    mollusk.sysvars.clock.slot = 1_000;

    let mut store: BTreeMap<SbfPubkey, Account> = BTreeMap::new();
    let (sys_pk, sys_acct) = mollusk_svm::program::keyed_account_for_system_program();
    let (tok_pk, tok_acct) = mollusk_svm_programs_token::token::keyed_account();
    store.insert(sys_pk, sys_acct);
    store.insert(tok_pk, tok_acct);

    // Register executable loader-v3 program accounts for CPI target inspection
    store.insert(
        to_pk(CLEARING_ID),
        Account {
            lamports: 1,
            data: vec![],
            owner: mollusk_svm::program::loader_keys::LOADER_V3,
            executable: true,
            rent_epoch: 0,
        },
    );
    store.insert(
        to_pk(STRUCTURED_ID),
        Account {
            lamports: 1,
            data: vec![],
            owner: mollusk_svm::program::loader_keys::LOADER_V3,
            executable: true,
            rent_epoch: 0,
        },
    );
    (mollusk, store)
}

fn try_exec_sbf(
    mollusk: &Mollusk,
    store: &mut BTreeMap<SbfPubkey, Account>,
    program_id: [u8; 32],
    label: &str,
    metas: Vec<([u8; 32], bool, bool)>,
    ix_bytes: &[u8],
) -> Result<u64, String> {
    let mut ix_metas = Vec::with_capacity(metas.len());
    let mut keyed = Vec::with_capacity(metas.len());
    for (raw, is_s, is_w) in metas {
        let pk = to_pk(raw);
        ix_metas.push(if is_w {
            AccountMeta::new(pk, is_s)
        } else {
            AccountMeta::new_readonly(pk, is_s)
        });
        let acc = store
            .get(&pk)
            .unwrap_or_else(|| panic!("missing account {pk} for {label}"))
            .clone();
        keyed.push((pk, acc));
    }
    let ix = Instruction::new_with_bytes(to_pk(program_id), ix_bytes, ix_metas);
    let res = mollusk.process_instruction(&ix, &keyed);
    match res.program_result {
        mollusk_svm::result::ProgramResult::Success => {
            for (pk, acc) in res.resulting_accounts {
                store.insert(pk, acc);
            }
            Ok(res.compute_units_consumed)
        }
        mollusk_svm::result::ProgramResult::Failure(err) => Err(format!("{err:?}")),
        mollusk_svm::result::ProgramResult::UnknownError(err) => panic!(
            "SBF Mollusk unknown error on {label}: {err:?} (CUs={})",
            res.compute_units_consumed
        ),
    }
}

fn exec_sbf(
    mollusk: &Mollusk,
    store: &mut BTreeMap<SbfPubkey, Account>,
    program_id: [u8; 32],
    label: &str,
    metas: Vec<([u8; 32], bool, bool)>,
    ix_bytes: &[u8],
) -> u64 {
    try_exec_sbf(mollusk, store, program_id, label, metas, ix_bytes)
        .unwrap_or_else(|err| panic!("SBF Mollusk execution failed on {label}: {err:?}"))
}

#[test]
fn mollusk_stage2_clearinghouse_opcodes_and_0x09_close() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let now_ts = mollusk.sysvars.clock.unix_timestamp;
    let admin_pk = [1u8; 32];
    let user_pk = [2u8; 32];
    let cpi_auth_pk = [12u8; 32];
    let recip_pk = [0xEEu8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    let market_id = 1u16;
    let (mkt_pk, mkt_bump) =
        derive_pda(&[SEED_MARKET_STATE, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (slab_pk, slab_bump) =
        derive_pda(&[SEED_SLAB, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (mkt_vault_pk, mkt_vault_bump) =
        derive_pda(&[SEED_MARKET_VAULT, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();

    store.insert(to_pk(admin_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(user_pk), make_sys_acct(50_000_000_000));
    store.insert(to_pk(cpi_auth_pk), make_sys_acct(50_000_000_000));
    store.insert(to_pk(recip_pk), make_sys_acct(1_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let admin_usdc_pk = [0x21u8; 32];
    let user_usdc_pk = [0x22u8; 32];
    store.insert(
        to_pk(admin_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(user_usdc_pk),
        make_spl_token(usdc_mint_pk, user_pk, 500_000_000_000),
    );

    // Pyth Lazer storage + SysvarInstructions
    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(now_ts + 86_400).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let lazer_msg = build_lazer_message((now_ts as u64) * 1_000_000, 6, 82_000_000, 10);
    let mut ed_lazer = [0u8; 256];
    let ed_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let mut sysvar_acct = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_len],
        &mut sysvar_acct.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sysvar_acct);

    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(mkt_pk),
        make_prog_acct(to_pk(CLEARING_ID), MARKET_STATE_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(slab_pk),
        make_prog_acct(to_pk(CLEARING_ID), ORDERBOOK_SLAB_SIZE, 20_000_000),
    );
    store.insert(to_pk(mkt_vault_pk), make_sys_acct(0));

    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [100_000_000, 90_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );

    let n1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: mkt_bump,
            vault_bump: mkt_vault_bump,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: -2,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 10_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 10_000_000_000,
            resolution_spec_hash: [0u8; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x01 InitMarketAndSlab",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (mkt_pk, false, true),
            (slab_pk, false, true),
            (mkt_vault_pk, false, true),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n1],
    );

    let mut cu_rows: Vec<(&'static str, u64)> = Vec::new();

    // 0x0C InitCluster + InitLedger + SyncGraduation (fresh unallocated PDAs on SBF!)
    let cluster_id = 10u64;
    let (cluster_pk, cluster_bump) = derive_pda(
        &[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    let (ledger_pk, ledger_bump) = derive_pda(
        &[SEED_MARKET_RISK_LEDGER, &(market_id as u64).to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(cluster_pk), make_sys_acct(0));
    store.insert(to_pk(ledger_pk), make_sys_acct(0));

    let mut c_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    c_args.sub_op = RISK_SUBOP_INIT_CLUSTER;
    c_args.cluster_id = cluster_id;
    c_args.max_cluster_oi_micro = 250_000_000_000;
    c_args.bump = cluster_bump;
    c_args.endogenous_group_iv_bps = 6_500;
    let nc = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitRiskLedgerOrCluster,
        &c_args,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x0C InitCluster",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x0C InitCluster",
            vec![
                (global_pk, false, false),
                (admin_pk, true, true),
                (cluster_pk, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nc],
        ),
    ));

    let mut l_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    l_args.sub_op = RISK_SUBOP_INIT_LEDGER;
    l_args.market_id = market_id as u64;
    l_args.cluster_id = cluster_id;
    l_args.d_eff_micro = 25_000_000_000_000;
    l_args.market_tier = MARKET_TIER_BLUE_CHIP;
    l_args.bump = ledger_bump;
    let nl = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitRiskLedgerOrCluster,
        &l_args,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x0C InitLedger",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x0C InitLedger",
            vec![
                (global_pk, false, false),
                (admin_pk, true, true),
                (mkt_pk, false, false),
                (ledger_pk, false, true),
                (cluster_pk, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nl],
        ),
    ));

    // 0x0A InitOptionSeries (Barrier DI Put, fresh PDA)
    let series_id = 42u64;
    let expiry_ts = now_ts + 7_200;
    let (series_pk, series_bump) = derive_pda(
        &[SEED_OPTION_SERIES, &series_id.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(series_pk), make_sys_acct(0));
    let mut os = zeroed_pod_struct::<InitOptionSeriesArgs>();
    os.series_id = series_id;
    os.underlying_market_id = market_id as u64;
    os.cluster_id = cluster_id;
    os.expiry_ts_s = expiry_ts;
    os.notional_unit_micro = 1_000_000;
    os.max_series_oi_micro = 300_000_000_000;
    os.authorized_cpi_program = MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES;
    os.authorized_cpi_authority = cpi_auth_pk;
    os.spot_ref_q64 = 100 * ONE_Q64;
    os.strike_q64 = 100 * ONE_Q64;
    os.barrier_q64 = 85 * ONE_Q64;
    os.r_q64 = ONE_Q64 / 20;
    os.dt_obs_q64 = ONE_Q64 / 8760;
    os.svi_a_q64 = ONE_Q64 / 25;
    os.svi_b_q64 = ONE_Q64 / 20;
    os.svi_rho_q64 = -ONE_Q64 / 4;
    os.svi_sigma_q64 = ONE_Q64 / 5;
    os.option_style = OPTION_STYLE_BARRIER_DI_PUT;
    os.bump = series_bump;
    let nos = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitOptionSeries,
        &os,
        &mut ix_buf,
    )
    .unwrap();
    // [Test 4 / P1] Non-admin signer attempting to register itself as authorized_cpi_authority MUST FAIL (UnauthorizedCaller = 6013).
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x0A non-admin rejected",
            vec![
                (global_pk, false, false),
                (cpi_auth_pk, true, true),
                (series_pk, false, true),
                (mkt_pk, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nos],
        ),
        Err("Custom(6013)".to_string())
    );
    cu_rows.push((
        "0x0A InitOptionSeries(DI Put)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x0A InitOptionSeries",
            vec![
                (global_pk, false, false),
                (admin_pk, true, true),
                (series_pk, false, true),
                (mkt_pk, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nos],
        ),
    ));

    // 0x15 MarkOrExpireOptionSeries (Lazer Ed25519 SysvarInstructions -> barrier breach @ $82 < $85)
    let mut mk_args = zeroed_pod_struct::<MarkOrExpireOptionSeriesArgs>();
    mk_args.action = OPTION_MARK_SURFACE;
    mk_args.feed_index = 0;
    let nmk = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::MarkOrExpireOptionSeries,
        &mk_args,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x15 MarkOptionSeries(Lazer)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x15 MarkOptionSeries",
            vec![
                (global_pk, false, false),
                (cpi_auth_pk, true, false),
                (series_pk, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
            ],
            &ix_buf[..nmk],
        ),
    ));
    let os_pod: &OptionSeriesState = bytemuck::from_bytes(&store[&to_pk(series_pk)].data);
    assert_eq!(os_pod.barrier_breached, 1);

    // 0x4C TradeOrSettleOptionSeries Open + Close + Expire + Settle + 0x09 target 6
    let mut op_args = zeroed_pod_struct::<TradeOrSettleOptionSeriesArgs>();
    op_args.sub_op = OPTION_TRADE_SUBOP_OPEN_CPI;
    op_args.is_long = 1;
    op_args.notional_delta_micro = 150_000_000_000;
    let nop = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::TradeOrSettleOptionSeries,
        &op_args,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x4C TradeOptionSeries(Open)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x4C Open",
            vec![
                (global_pk, false, false),
                (cpi_auth_pk, true, false),
                (series_pk, false, true),
                (ledger_pk, false, false),
                (cluster_pk, false, true),
            ],
            &ix_buf[..nop],
        ),
    ));

    op_args.sub_op = OPTION_TRADE_SUBOP_CLOSE_CPI;
    op_args.notional_delta_micro = 50_000_000_000;
    let ncl_oi = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::TradeOrSettleOptionSeries,
        &op_args,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x4C TradeOptionSeries(Close)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x4C Close",
            vec![
                (global_pk, false, false),
                (cpi_auth_pk, true, false),
                (series_pk, false, true),
                (ledger_pk, false, false),
                (cluster_pk, false, true),
            ],
            &ix_buf[..ncl_oi],
        ),
    ));

    // Expire at $75 -> Freeze -> Settle -> 0x09 Close target 6
    mollusk.sysvars.clock.unix_timestamp = expiry_ts + 10;
    let exp_msg = build_lazer_message(((expiry_ts + 10) as u64) * 1_000_000, 6, 75_000_000, 10);
    let ed_exp_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &exp_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let mut sys_exp = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_exp_len],
        &mut sys_exp.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_exp);

    mk_args.action = OPTION_MARK_EXPIRE_AND_FREEZE;
    let n_ex = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::MarkOrExpireOptionSeries,
        &mk_args,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x15 ExpireAndFreeze",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x15 Expire",
            vec![
                (global_pk, false, false),
                (cpi_auth_pk, true, false),
                (series_pk, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
            ],
            &ix_buf[..n_ex],
        ),
    ));

    let mut st_args = zeroed_pod_struct::<TradeOrSettleOptionSeriesArgs>();
    st_args.sub_op = OPTION_TRADE_SUBOP_SETTLE_SERIES;
    let nst = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::TradeOrSettleOptionSeries,
        &st_args,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x4C SettleSeries",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x4C Settle",
            vec![
                (global_pk, false, false),
                (cpi_auth_pk, true, false),
                (series_pk, false, true),
                (ledger_pk, false, false),
                (cluster_pk, false, true),
            ],
            &ix_buf[..nst],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<OptionSeriesState>(&store[&to_pk(series_pk)].data).status,
        OPTION_STATUS_SETTLED
    );

    let n_c6 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_OPTION_SERIES,
            outcome_idx: 0,
            market_id: 0,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x09 Close(OptionSeries)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x09 Close OptionSeries",
            vec![
                (cpi_auth_pk, true, false),
                (recip_pk, false, true),
                (series_pk, false, true),
                (global_pk, false, false),
            ],
            &ix_buf[..n_c6],
        ),
    ));

    // 0x0B InitTrancheVault (all 4 canonical tranches using real fresh SystemProgram PDAs!)
    let mut tv_pks = [[0u8; 32]; 4];
    let mut uv_pks = [[0u8; 32]; 4];
    let mut rm_pks = [[0u8; 32]; 4];
    let mut qe_pks = [[0u8; 32]; 4];
    for kind in [
        TRANCHE_SITG,
        TRANCHE_MTAIL,
        TRANCHE_MLP,
        TRANCHE_MUSD_SENIOR,
    ] {
        let (tv_pk, tv_bump) = derive_pda(&[SEED_TRANCHE_VAULT, &[kind]], &CLEARING_ID).unwrap();
        let (uv_pk, uv_bump) =
            derive_pda(&[SEED_TRANCHE_TOKEN_VAULT, &[kind]], &CLEARING_ID).unwrap();
        tv_pks[kind as usize] = tv_pk;
        uv_pks[kind as usize] = uv_pk;
        store.insert(to_pk(tv_pk), make_sys_acct(0));
        store.insert(to_pk(uv_pk), make_sys_acct(0));

        let mut tv_args = zeroed_pod_struct::<InitTrancheVaultArgs>();
        tv_args.tranche_kind = kind;
        tv_args.allow_deposit = if kind == TRANCHE_SITG { 0 } else { 1 };
        tv_args.bump = tv_bump;
        tv_args.token_vault_bump = uv_bump;
        tv_args.override_notice_sec = if kind == TRANCHE_MLP { 3_600 } else { 0 };
        tv_args.override_epoch_sec = if kind == TRANCHE_MLP { 3_600 } else { 0 };
        tv_args.initial_seed_usdc_micro = 10_000_000_000;

        let mut accts = vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (tv_pk, false, true),
            (usdc_mint_pk, false, false),
            (uv_pk, false, true),
        ];
        if kind != TRANCHE_SITG {
            let (rm_pk, rm_bump) =
                derive_pda(&[SEED_TRANCHE_RECEIPT_MINT, &[kind]], &CLEARING_ID).unwrap();
            let (qe_pk, qe_bump) =
                derive_pda(&[SEED_TRANCHE_QUEUE_ESCROW, &[kind]], &CLEARING_ID).unwrap();
            rm_pks[kind as usize] = rm_pk;
            qe_pks[kind as usize] = qe_pk;
            store.insert(to_pk(rm_pk), make_sys_acct(0));
            store.insert(to_pk(qe_pk), make_sys_acct(0));
            tv_args.receipt_mint_bump = rm_bump;
            tv_args.queue_escrow_bump = qe_bump;
            accts.push((rm_pk, false, true));
            accts.push((qe_pk, false, true));
        }
        accts.push((SPL_TOKEN_PROGRAM_ID, false, false));
        accts.push((SYSTEM_PROGRAM_ID, false, false));
        accts.push((admin_usdc_pk, false, true));
        if kind != TRANCHE_SITG {
            let mut admin_rec_pk = [0xD4u8; 32];
            admin_rec_pk[31] = kind;
            store.insert(
                to_pk(admin_rec_pk),
                make_spl_token(rm_pks[kind as usize], admin_pk, 0),
            );
            accts.push((admin_rec_pk, false, true));
        }

        let n_tv = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitTrancheVault,
            &tv_args,
            &mut ix_buf,
        )
        .unwrap();
        let cu = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            &format!("0x0B InitTrancheVault({kind})"),
            accts,
            &ix_buf[..n_tv],
        );
        if kind == TRANCHE_SITG {
            cu_rows.push(("0x0B InitTrancheVault(SITG)", cu));
        } else if kind == TRANCHE_MUSD_SENIOR {
            cu_rows.push(("0x0B InitTrancheVault(Senior+Mint)", cu));
        }
    }

    // 0x25 ExecuteSafetyWaterfall (AbsorbBadDebt + RouteYield + SettleSeniorBasis)
    let mut sg = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    sg.sub_op = RISK_SUBOP_SYNC_GRADUATION;
    sg.market_id = market_id as u64;
    sg.market_tier = MARKET_TIER_GRADUATED_CAP;
    sg.grad_burned_fees_delta_micro = 5_000_000_000;
    sg.grad_active_bond_micro = 5_000_000_000;
    let nsg = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitRiskLedgerOrCluster,
        &sg,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x0C SyncGraduation",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x0C SyncGraduation",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (ledger_pk, false, true),
            ],
            &ix_buf[..nsg],
        ),
    ));

    let mut bd = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd.market_id = market_id as u64;
    bd.cluster_id = cluster_id;
    bd.amount_micro = 6_000_000_000;
    let nbd = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &bd,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x25 Waterfall(AbsorbBadDebt)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x25 AbsorbBadDebt",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (ledger_pk, false, true),
                (cluster_pk, false, true),
                (tv_pks[TRANCHE_SITG as usize], false, true),
                (tv_pks[TRANCHE_MTAIL as usize], false, true),
                (tv_pks[TRANCHE_MLP as usize], false, true),
                (mkt_pk, false, false),
                (uv_pks[TRANCHE_SITG as usize], false, true),
                (uv_pks[TRANCHE_MTAIL as usize], false, true),
                (uv_pks[TRANCHE_MLP as usize], false, true),
                (ins_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nbd],
        ),
    ));

    let mut ry = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    ry.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
    ry.amount_micro = 2_000_000_000;
    let nry = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &ry,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x25 Waterfall(RouteYield)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x25 RouteYield",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[TRANCHE_SITG as usize], false, true),
                (admin_usdc_pk, false, true),
                (uv_pks[TRANCHE_SITG as usize], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nry],
        ),
    ));

    let mut sb = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb.basis_pnl_micro = -500_000_000;
    let nsb = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &sb,
        &mut ix_buf,
    )
    .unwrap();
    let sitg_uv_pre_sb = read_spl_amount(&store, uv_pks[TRANCHE_SITG as usize]);
    let sen_uv_pre_sb = read_spl_amount(&store, uv_pks[TRANCHE_MUSD_SENIOR as usize]);
    let ins_pre_sb = read_spl_amount(&store, ins_vault_pk);
    cu_rows.push((
        "0x25 Waterfall(SeniorBasis)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x25 SeniorBasis",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[TRANCHE_SITG as usize], false, true),
                (tv_pks[TRANCHE_MUSD_SENIOR as usize], false, true),
                (uv_pks[TRANCHE_SITG as usize], false, true),
                (uv_pks[TRANCHE_MUSD_SENIOR as usize], false, true),
                (ins_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nsb],
        ),
    ));
    assert_eq!(
        sitg_uv_pre_sb - read_spl_amount(&store, uv_pks[TRANCHE_SITG as usize]),
        500_000_000
    );
    assert_eq!(
        read_spl_amount(&store, uv_pks[TRANCHE_MUSD_SENIOR as usize]),
        sen_uv_pre_sb
    );
    assert_eq!(read_spl_amount(&store, ins_vault_pk) - ins_pre_sb, 500_000_000);

    // 0x35 ManageTrancheVault (Deposit, RequestWithdraw, ExecuteWithdraw, UpdateGate, LockCpi, Prune, 0x09 target 7)
    let user_mlp_rec_pk = [0x31u8; 32];
    let user_sen_rec_pk = [0x32u8; 32];
    store.insert(
        to_pk(user_mlp_rec_pk),
        make_spl_token(rm_pks[TRANCHE_MLP as usize], user_pk, 0),
    );
    store.insert(
        to_pk(user_sen_rec_pk),
        make_spl_token(rm_pks[TRANCHE_MUSD_SENIOR as usize], user_pk, 0),
    );

    for (kind, rec_pk, amt, label) in [
        (
            TRANCHE_MLP,
            user_mlp_rec_pk,
            1_500_000_000u64,
            "0x35 TrancheDeposit(mLP)",
        ),
        (
            TRANCHE_MUSD_SENIOR,
            user_sen_rec_pk,
            1_000_000_000u64,
            "0x35 TrancheDeposit(Senior)",
        ),
    ] {
        let mut dep = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        dep.sub_op = TRANCHE_SUBOP_DEPOSIT;
        dep.tranche_kind = kind;
        dep.amount_or_shares = amt;
        let nd = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &dep,
            &mut ix_buf,
        )
        .unwrap();
        let cu = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            label,
            vec![
                (global_pk, false, false),
                (user_pk, true, true),
                (tv_pks[kind as usize], false, true),
                (user_usdc_pk, false, true),
                (uv_pks[kind as usize], false, true),
                (rm_pks[kind as usize], false, true),
                (rec_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nd],
        );
        if kind == TRANCHE_MLP {
            cu_rows.push((label, cu));
        }
    }

    let mlp_shares = read_spl_amount(&store, user_mlp_rec_pk);
    let (t1_pk, t1_bump) = derive_pda(
        &[
            SEED_WITHDRAW_TICKET,
            &tv_pks[TRANCHE_MLP as usize],
            &user_pk,
            &1u64.to_le_bytes(),
        ],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(t1_pk), make_sys_acct(0));
    let mut rw = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw.tranche_kind = TRANCHE_MLP;
    rw.ticket_id = 1;
    rw.amount_or_shares = mlp_shares / 2;
    rw.bump = t1_bump;
    let nrw = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x35 RequestWithdraw",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 RequestWithdraw",
            vec![
                (global_pk, false, false),
                (user_pk, true, true),
                (tv_pks[TRANCHE_MLP as usize], false, true),
                (t1_pk, false, true),
                (user_mlp_rec_pk, false, true),
                (qe_pks[TRANCHE_MLP as usize], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nrw],
        ),
    ));

    // UpdateGateAndIv + LockCpi + Advance clock -> ExecuteWithdraw
    let mut iv = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    iv.sub_op = TRANCHE_SUBOP_UPDATE_GATE_AND_IV;
    iv.tranche_kind = TRANCHE_MLP;
    iv.extra_u64 = 12_500;
    let niv = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &iv,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x35 UpdateGateAndIv",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 UpdateGateAndIv",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[TRANCHE_MLP as usize], false, true),
            ],
            &ix_buf[..niv],
        ),
    ));

    let mut lock = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    lock.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    lock.tranche_kind = TRANCHE_MLP;
    lock.ticket_id = 2;
    lock.amount_or_shares = 500_000_000;
    let nlk = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &lock,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x35 LockOrReleaseCpi",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 LockOrReleaseCpi",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[TRANCHE_MLP as usize], false, true),
            ],
            &ix_buf[..nlk],
        ),
    ));

    mollusk.sysvars.clock.unix_timestamp = expiry_ts + 4_000;
    let mut ew = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    ew.sub_op = TRANCHE_SUBOP_EXECUTE_WITHDRAW;
    ew.tranche_kind = TRANCHE_MLP;
    let new_ix = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &ew,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x35 ExecuteWithdraw",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 ExecuteWithdraw",
            vec![
                (global_pk, false, false),
                (user_pk, true, false),
                (tv_pks[TRANCHE_MLP as usize], false, true),
                (t1_pk, false, true),
                (qe_pks[TRANCHE_MLP as usize], false, true),
                (rm_pks[TRANCHE_MLP as usize], false, true),
                (uv_pks[TRANCHE_MLP as usize], false, true),
                (user_usdc_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..new_ix],
        ),
    ));

    // Settle remaining shares across next epoch if partial
    if bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t1_pk)].data).status
        == TICKET_STATUS_PENDING
    {
        mollusk.sysvars.clock.unix_timestamp += 4_000;
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 ExecuteWithdraw(2)",
            vec![
                (global_pk, false, false),
                (user_pk, true, false),
                (tv_pks[TRANCHE_MLP as usize], false, true),
                (t1_pk, false, true),
                (qe_pks[TRANCHE_MLP as usize], false, true),
                (rm_pks[TRANCHE_MLP as usize], false, true),
                (uv_pks[TRANCHE_MLP as usize], false, true),
                (user_usdc_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..new_ix],
        );
    }
    assert_eq!(
        bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t1_pk)].data).status,
        TICKET_STATUS_SETTLED
    );

    // 0x09 Close(WithdrawNoticeTicket target 7)
    let nc7 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_WITHDRAW_TICKET,
            outcome_idx: 0,
            market_id: 0,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x09 Close(WithdrawTicket)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x09 Close Ticket #1",
            vec![
                (user_pk, true, false),
                (recip_pk, false, true),
                (t1_pk, false, true),
            ],
            &ix_buf[..nc7],
        ),
    ));

    // [P1-3]: RequestWithdraw <= DUST_SWEEP_SHARES (500_000) MUST fail InvalidLeverageParameters (6029).
    let (t2_pk, t2_bump) = derive_pda(
        &[
            SEED_WITHDRAW_TICKET,
            &tv_pks[TRANCHE_MLP as usize],
            &user_pk,
            &2u64.to_le_bytes(),
        ],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(t2_pk), make_sys_acct(0));
    rw.ticket_id = 2;
    rw.amount_or_shares = 500_000;
    rw.bump = t2_bump;
    let nrw2 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 RequestWithdraw(dust rejected)",
            vec![
                (global_pk, false, false),
                (user_pk, true, true),
                (tv_pks[TRANCHE_MLP as usize], false, true),
                (t2_pk, false, true),
                (user_mlp_rec_pk, false, true),
                (qe_pks[TRANCHE_MLP as usize], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nrw2],
        ),
        Err("Custom(6029)".to_string())
    );
    // Request valid Ticket #2 (2_000_000 shares), simulate post-partial-fill dust remainder (500_000),
    // verify immature dust prune fails (6038), then mature `earliest_settle_ts_s` and sweep!
    rw.amount_or_shares = 2_000_000;
    let nrw2_ok = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x35 RequestWithdraw(valid ticket #2)",
        vec![
            (global_pk, false, false),
            (user_pk, true, true),
            (tv_pks[TRANCHE_MLP as usize], false, true),
            (t2_pk, false, true),
            (user_mlp_rec_pk, false, true),
            (qe_pks[TRANCHE_MLP as usize], false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..nrw2_ok],
    );
    {
        let t2_ref = bytemuck::from_bytes_mut::<WithdrawNoticeTicket>(
            &mut store.get_mut(&to_pk(t2_pk)).unwrap().data,
        );
        t2_ref.shares = meridian_core::stage2_state::AlignedU128::from_u128(500_000);
        t2_ref.earliest_settle_ts_s = mollusk.sysvars.clock.unix_timestamp - 1;
    }
    let mut pr = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    pr.sub_op = TRANCHE_SUBOP_PRUNE_STALE_OR_DUST;
    pr.tranche_kind = TRANCHE_MLP;
    let npr = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &pr,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x35 PruneStaleOrDust",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 PruneDust",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[TRANCHE_MLP as usize], false, true),
                (t2_pk, false, true),
                (qe_pks[TRANCHE_MLP as usize], false, true),
                (rm_pks[TRANCHE_MLP as usize], false, true),
                (uv_pks[TRANCHE_MLP as usize], false, true),
                (user_usdc_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..npr],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t2_pk)].data).status,
        TICKET_STATUS_SWEPT_STALE_OR_DUST
    );

    // 0x42 Deposit Margin for user -> 0x4B Pledge, Refresh, Unpledge, 0x09 target 8
    let (user_m_pk, _) =
        derive_pda(&[SEED_MARGIN, &user_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    store.insert(to_pk(user_m_pk), make_sys_acct(0));
    let n42 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 100_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x42 DepositMargin",
        vec![
            (user_pk, true, true),
            (global_pk, false, true),
            (user_m_pk, false, true),
            (user_usdc_pk, false, true),
            (ins_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n42],
    );

    let sen_shares = read_spl_amount(&store, user_sen_rec_pk);
    let sen_rm_pk = rm_pks[TRANCHE_MUSD_SENIOR as usize];
    let sen_tv_pk = tv_pks[TRANCHE_MUSD_SENIOR as usize];
    let (ce_pk, ce_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &user_m_pk], &CLEARING_ID).unwrap();
    let (cv_pk, cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &sen_rm_pk], &CLEARING_ID).unwrap();
    store.insert(to_pk(ce_pk), make_sys_acct(0));
    store.insert(to_pk(cv_pk), make_sys_acct(0));

    let mut pl = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
    pl.bump = ce_bump;
    pl.vault_bump = cv_bump;
    pl.haircut_bps_hint = 100;
    pl.amount = sen_shares;
    let npl = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &pl,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x4B CollateralExt(Pledge)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x4B Pledge",
            vec![
                (global_pk, false, false),
                (user_pk, true, true),
                (user_m_pk, false, true),
                (ce_pk, false, true),
                (sen_rm_pk, false, false),
                (sen_tv_pk, false, false),
                (user_sen_rec_pk, false, true),
                (cv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..npl],
        ),
    ));

    let mut rf = zeroed_pod_struct::<ManageCollateralExtArgs>();
    rf.sub_op = COLL_EXT_SUBOP_REFRESH_VALUATION;
    let nrf = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &rf,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x4B CollateralExt(Refresh)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x4B Refresh",
            vec![
                (global_pk, false, false),
                (user_pk, true, false),
                (user_m_pk, false, true),
                (ce_pk, false, true),
                (sen_rm_pk, false, false),
                (sen_tv_pk, false, false),
            ],
            &ix_buf[..nrf],
        ),
    ));

    let mut unpl = zeroed_pod_struct::<ManageCollateralExtArgs>();
    unpl.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
    unpl.amount = sen_shares;
    let nun = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &unpl,
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x4B CollateralExt(Unpledge)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x4B Unpledge",
            vec![
                (global_pk, false, false),
                (user_pk, true, false),
                (user_m_pk, false, true),
                (ce_pk, false, true),
                (sen_rm_pk, false, false),
                (sen_tv_pk, false, false),
                (user_sen_rec_pk, false, true),
                (cv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nun],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<CollateralExt>(&store[&to_pk(ce_pk)].data).pledged_amount,
        0
    );

    let nc8 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_COLLATERAL_EXT,
            outcome_idx: 0,
            market_id: 0,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    cu_rows.push((
        "0x09 Close(CollateralExt)",
        exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x09 Close CollateralExt",
            vec![
                (user_pk, true, false),
                (recip_pk, false, true),
                (ce_pk, false, true),
                (user_m_pk, false, false),
            ],
            &ix_buf[..nc8],
        ),
    ));

    println!("\n========================================================================");
    println!("  STAGE 2 CLEARINGHOUSE (`meridian_program.so`) — REAL SBF MOLLUSK CUs");
    println!("========================================================================");
    for (label, cu) in &cu_rows {
        println!("  {label:<34} : {cu:>7} CUs");
        assert!(*cu > 0 && *cu < 200_000, "{label} exceeded 200k CUs: {cu}");
    }
    println!("========================================================================\n");
}

#[test]
fn mollusk_dual_program_cpi_structured_notes_and_fair_genesis() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = mollusk.sysvars.clock.unix_timestamp;
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let maker_pk = admin_pk; // Authorized maker (matches pool.authority / global_admin)
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x35u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 200_000_000_000),
    );

    let mut global_acct = make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000);
    // Init GlobalConfig via 0x00 and set tee_enclave_signers
    store.insert(to_pk(global_pk), global_acct.clone());
    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    global_acct = store[&to_pk(global_pk)].clone();
    {
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut global_acct.data);
        g.tee_enclave_signers = tee_signers;
    }
    store.insert(to_pk(global_pk), global_acct);

    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 10_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let mut cu_rows: Vec<(&'static str, u64)> = Vec::new();

    // 0x80 InitOpAmmPool + 0x86 UpdateOpAmmPool
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0x21u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));

    let init_pool = InitOpAmmPoolArgs {
        pool_id: 1,
        risk_group_id: 0,
        bump: pool_bump,
        min_digital_cliff_tau_min: 30,
        _pad: [0; 3],
        e_mlp_micro: 10_000_000_000_000,
        svi_a_q64: bps_to_q64(462),
        svi_b_q64: bps_to_q64(200),
        svi_rho_q64: -bps_to_q64(2_000),
        svi_m_q64: 0,
        svi_sigma_q64: bps_to_q64(1_000),
        rf_rate_q64: bps_to_q64(500),
        q_yield_q64: 0,
    };
    let n80 = encode_structured_ix(StructuredOpcode::InitOpAmmPool, &init_pool, &mut ix_buf);
    cu_rows.push((
        "0x80 InitOpAmmPool",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x80 InitOpAmmPool",
            vec![
                (admin_pk, true, true),
                (pool_pk, false, true),
                (mlp_dummy_pk, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (global_pk, false, false),
            ],
            &ix_buf[..n80],
        ),
    ));

    let upd_pool = UpdateOpAmmArgs {
        svi_a_q64: bps_to_q64(462),
        svi_b_q64: bps_to_q64(200),
        svi_rho_q64: -bps_to_q64(2_000),
        svi_m_q64: 0,
        svi_sigma_q64: bps_to_q64(1_000),
        rf_rate_q64: bps_to_q64(500),
        q_yield_q64: 0,
        e_mlp_micro: 12_000_000_000_000,
        is_paused: 0,
        min_digital_cliff_tau_min: 30,
        _pad: [0; 6],
    };
    let n86 = encode_structured_ix(StructuredOpcode::UpdateOpAmmPool, &upd_pool, &mut ix_buf);
    cu_rows.push((
        "0x86 UpdateOpAmmPool",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x86 UpdateOpAmmPool",
            vec![(admin_pk, true, false), (pool_pk, false, true)],
            &ix_buf[..n86],
        ),
    ));

    // 0x81 CreateStructuredSeries (SOL Covered Call, CPIs into meridian_program.so::0x42 + Tokenkeg!)
    let series_id = 1u64;
    let id_le = series_id.to_le_bytes();
    let (series_pk, series_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
    let (auth_pk, auth_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
    let (mint_pk, mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
    let (vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
    let (margin_pk, _) =
        derive_pda(&[SEED_MARGIN, &auth_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();

    store.insert(to_pk(series_pk), make_sys_acct(0));
    store.insert(to_pk(auth_pk), make_sys_acct(0));
    store.insert(to_pk(mint_pk), make_sys_acct(0));
    store.insert(to_pk(vault_pk), make_sys_acct(0));
    store.insert(to_pk(margin_pk), make_sys_acct(0));

    let create_cc = CreateSeriesArgs {
        series_id,
        template_kind: TEMPLATE_SOL_COVERED_CALL,
        series_type: 0,
        leg_count: 0,
        risk_group_id: 0,
        bump: series_bump,
        auth_bump,
        mint_bump,
        obs_count: 1,
        expiry_ts_s: t0 + 30 * 86_400,
        cliff_vest_s: 7 * 86_400,
        strike_price_micro: 170_000_000,
        barrier_ki_micro: 0,
        coupon_bps: 0,
        pyth_lazer_feed_id: 6,
        seed_usdc_micro: 1_000,
    };
    let n81 = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create_cc,
        &mut ix_buf,
    );
    cu_rows.push((
        "0x81 CreateSeries (Dual-CPI)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 CreateStructuredSeries",
            vec![
                (admin_pk, true, true),
                (series_pk, false, true),
                (auth_pk, false, true),
                (mint_pk, false, true),
                (vault_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (margin_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        ),
    ));

    // 0x82 MintStructuredNote via min(MakerRFQ, OP-AMM) -> OP-AMM DP + Ed25519 + 0x42 CPI + MintTo
    let alice_rec_ata_pk = [0x33u8; 32];
    store.insert(
        to_pk(alice_rec_ata_pk),
        make_spl_token(mint_pk, alice_pk, 0),
    );
    let (alice_nr_pk, alice_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &series_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(alice_nr_pk), make_sys_acct(0));

    let lazer_msg = build_lazer_message((t0 as u64) * 1_000_000, 6, 150_000_000, 10);
    let mut ed_lazer = [0u8; 256];
    let ed_lazer_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    // [P0-2] Throwaway self-signed RFQ maker key MUST be rejected with UnauthorizedCaller (7005)
    let bad_maker_pk = [0x99u8; 32];
    let bad_rfq_msg = StructuredRfqQuoteMsg {
        domain: *RFQ_DOMAIN_PREFIX,
        program_id: STRUCTURED_ID,
        series_pubkey: series_pk,
        maker_pubkey: bad_maker_pk,
        taker_pubkey: alice_pk,
        side: 0,
        _pad: [0; 7],
        shares: 100_000_000_000,
        quote_spread_micro: 60_000_000,
        expiry_ts_s: t0 + 600,
        nonce: 1,
    };
    let bad_rfq_bytes = bad_rfq_msg.encode();
    let mut ed_rfq_bad = [0u8; 512];
    let ed_rfq_bad_len = write_ed25519_ix_data(
        &[bad_maker_pk],
        &[[0xDDu8; 64]],
        &bad_rfq_bytes,
        SELF_INSTRUCTION_INDEX,
        &mut ed_rfq_bad,
    )
    .unwrap();
    let mut sys_two_bad = make_prog_acct(solana_sdk_ids::sysvar::id(), 2048, 1);
    let _ = write_two_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        &ED25519_PROGRAM_ID,
        &ed_rfq_bad[..ed_rfq_bad_len],
        &mut sys_two_bad.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_two_bad);

    let mint_rfq = MintNoteArgs {
        shares_to_mint: 100_000_000_000,
        max_total_debit_micro: 150_000_000_000,
        lazer_ed25519_ix: 0,
        rfq_ed25519_ix: 1,
        use_rfq: 1,
        receipt_bump: alice_nr_bump,
        _pad: [0; 4],
        rfq_nonce: 1,
        rfq_expiry_ts_s: t0 + 600,
        rfq_quote_spread_micro: 60_000_000,
    };
    let n82 = encode_structured_ix(StructuredOpcode::MintStructuredNote, &mint_rfq, &mut ix_buf);
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 MintStructuredNote(unauth RFQ maker)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_rec_ata_pk, false, true),
                (alice_nr_pk, false, true),
                (series_pk, false, true),
                (auth_pk, false, true),
                (mint_pk, false, true),
                (vault_pk, false, true),
                (pool_pk, false, true),
                (margin_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        ),
        Err("Custom(7005)".to_string())
    );

    let rfq_msg = StructuredRfqQuoteMsg {
        domain: *RFQ_DOMAIN_PREFIX,
        program_id: STRUCTURED_ID,
        series_pubkey: series_pk,
        maker_pubkey: maker_pk,
        taker_pubkey: alice_pk,
        side: 0,
        _pad: [0; 7],
        shares: 100_000_000_000,
        quote_spread_micro: 60_000_000,
        expiry_ts_s: t0 + 600,
        nonce: 1,
    };
    let rfq_bytes = rfq_msg.encode();
    let mut ed_rfq = [0u8; 512];
    let ed_rfq_len = write_ed25519_ix_data(
        &[maker_pk],
        &[[0xDDu8; 64]],
        &rfq_bytes,
        SELF_INSTRUCTION_INDEX,
        &mut ed_rfq,
    )
    .unwrap();
    let mut sys_two = make_prog_acct(solana_sdk_ids::sysvar::id(), 2048, 1);
    let _ = write_two_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        &ED25519_PROGRAM_ID,
        &ed_rfq[..ed_rfq_len],
        &mut sys_two.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_two);
    cu_rows.push((
        "0x82 MintNote(RFQ+DP+0x42 CPI)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 MintStructuredNote(RFQ)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_rec_ata_pk, false, true),
                (alice_nr_pk, false, true),
                (series_pk, false, true),
                (auth_pk, false, true),
                (mint_pk, false, true),
                (vault_pk, false, true),
                (pool_pk, false, true),
                (margin_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        ),
    ));
    assert_eq!(read_spl_amount(&store, alice_rec_ata_pk), 100_000_000_000);
    assert_eq!(
        bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(alice_nr_pk)].data).exec_source,
        EXEC_SOURCE_MAKER_RFQ
    );

    // 0x85 RedeemStructuredNote (Burn + [T1-E] recapture + 0x42 withdraw CPI + Transfer)
    // `[R2-P0-2]`: Active downside-exposed fixed series (`TEMPLATE_SOL_COVERED_CALL`) MUST reject
    // `NO_ED25519_IX` with `InvalidOracleAttestation` (7016) and succeed with fresh Lazer MTM!
    let red_no_lazer = RedeemNoteArgs {
        shares: 100_000_000_000,
        instant_exit: 0,
        lazer_ed25519_ix: NO_ED25519_IX,
        _pad: [0; 6],
    };
    let n85_no_lazer = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &red_no_lazer,
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 RedeemStructuredNote(active fixed no-Lazer rejected)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_ata_pk, false, true),
                (alice_nr_pk, false, true),
                (series_pk, false, true),
                (auth_pk, false, true),
                (mint_pk, false, true),
                (vault_pk, false, true),
                (margin_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85_no_lazer],
        ),
        Err("Custom(7016)".to_string())
    );
    let red_args = RedeemNoteArgs {
        shares: 100_000_000_000,
        instant_exit: 0,
        lazer_ed25519_ix: 0,
        _pad: [0; 6],
    };
    let n85 = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &red_args,
        &mut ix_buf,
    );
    cu_rows.push((
        "0x85 RedeemNote(Burn+0x42 CPI)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 RedeemStructuredNote",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_ata_pk, false, true),
                (alice_nr_pk, false, true),
                (series_pk, false, true),
                (auth_pk, false, true),
                (mint_pk, false, true),
                (vault_pk, false, true),
                (margin_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n85],
        ),
    ));
    assert_eq!(read_spl_amount(&store, alice_rec_ata_pk), 0);

    // Series #2: mBASIS-SOL (0x81 -> 0x82 OP-AMM -> 0x84 ExitNotice -> 0x83 Breaker Unwind CPI)
    let mb_id = 2u64;
    let mb_le = mb_id.to_le_bytes();
    let (mb_pk, mb_bump) = derive_pda(&[SEED_NOTE_SERIES, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_auth_pk, mb_auth_bump) =
        derive_pda(&[SEED_SERIES_AUTH, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_mint_pk, mb_mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_margin_pk, _) = derive_pda(
        &[SEED_MARGIN, &mb_auth_pk, &0u16.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(mb_pk), make_sys_acct(0));
    store.insert(to_pk(mb_auth_pk), make_sys_acct(0));
    store.insert(to_pk(mb_mint_pk), make_sys_acct(0));
    store.insert(to_pk(mb_vault_pk), make_sys_acct(0));
    store.insert(to_pk(mb_margin_pk), make_sys_acct(0));

    let create_mb = CreateSeriesArgs {
        series_id: mb_id,
        template_kind: TEMPLATE_MBASIS_SOL,
        series_type: 1,
        leg_count: 0,
        risk_group_id: 0,
        bump: mb_bump,
        auth_bump: mb_auth_bump,
        mint_bump: mb_mint_bump,
        obs_count: 0,
        expiry_ts_s: 0,
        cliff_vest_s: 0,
        strike_price_micro: 0,
        barrier_ki_micro: 0,
        coupon_bps: 0,
        pyth_lazer_feed_id: 6,
        seed_usdc_micro: 1_000,
    };
    let n81_mb = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create_mb,
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x81 Create(mBASIS)",
        vec![
            (admin_pk, true, true),
            (mb_pk, false, true),
            (mb_auth_pk, false, true),
            (mb_mint_pk, false, true),
            (mb_vault_pk, false, true),
            (creator_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mb_margin_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81_mb],
    );

    let alice_mb_ata_pk = [0x36u8; 32];
    store.insert(
        to_pk(alice_mb_ata_pk),
        make_spl_token(mb_mint_pk, alice_pk, 0),
    );
    let (alice_mb_nr_pk, alice_mb_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &mb_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(alice_mb_nr_pk), make_sys_acct(0));

    let mint_mb = MintNoteArgs {
        shares_to_mint: 50_000_000_000,
        max_total_debit_micro: 60_000_000_000,
        lazer_ed25519_ix: 0,
        rfq_ed25519_ix: NO_ED25519_IX,
        use_rfq: 0,
        receipt_bump: alice_mb_nr_bump,
        _pad: [0; 4],
        rfq_nonce: 0,
        rfq_expiry_ts_s: 0,
        rfq_quote_spread_micro: 0,
    };
    let n82_opamm =
        encode_structured_ix(StructuredOpcode::MintStructuredNote, &mint_mb, &mut ix_buf);
    cu_rows.push((
        "0x82 MintNote(OP-AMM DP+0x42)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 MintNote(OP-AMM)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_mb_ata_pk, false, true),
                (alice_mb_nr_pk, false, true),
                (mb_pk, false, true),
                (mb_auth_pk, false, true),
                (mb_mint_pk, false, true),
                (mb_vault_pk, false, true),
                (pool_pk, false, true),
                (mb_margin_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82_opamm],
        ),
    ));

    let n84 = encode_structured_ix(
        StructuredOpcode::RequestNoteExitNotice,
        &ExitNoticeArgs {
            shares: 25_000_000_000,
        },
        &mut ix_buf,
    );
    cu_rows.push((
        "0x84 RequestNoteExitNotice",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x84 RequestNoteExitNotice",
            vec![
                (alice_pk, true, false),
                (mb_pk, false, false),
                (alice_mb_nr_pk, false, true),
                (alice_mb_ata_pk, false, false),
            ],
            &ix_buf[..n84],
        ),
    ));

    let n83_mb = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &ObserveArgs {
            lazer_ed25519_ix: NO_ED25519_IX,
            action: 1,
            _pad: [0; 6],
            funding_apr_bps: -6_000,
        },
        &mut ix_buf,
    );
    // Reject non-admin crank on 0x83 action == 1
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x83 ObserveBreaker(non-admin)",
            vec![
                (alice_pk, true, false),
                (mb_pk, false, true),
                (mb_auth_pk, false, true),
                (global_pk, false, false),
            ],
            &ix_buf[..n83_mb],
        ),
        Err("Custom(7005)".to_string())
    );
    // Reject < 8h rapid check on 0x83 action == 1
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x83 ObserveBreaker(<8h)",
            vec![
                (admin_pk, true, false),
                (mb_pk, false, true),
                (mb_auth_pk, false, true),
                (global_pk, false, false),
            ],
            &ix_buf[..n83_mb],
        ),
        Err("Custom(7020)".to_string())
    );
    mollusk.sysvars.clock.unix_timestamp = t0 + 28_800;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x83 ObserveBreaker(1)",
        vec![
            (admin_pk, true, false),
            (mb_pk, false, true),
            (mb_auth_pk, false, true),
            (global_pk, false, false),
        ],
        &ix_buf[..n83_mb],
    );
    mollusk.sysvars.clock.unix_timestamp = t0 + 2 * 28_800;
    cu_rows.push((
        "0x83 ObserveBreaker(Unwind+0x42)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x83 ObserveBreaker(2+Unwind)",
            vec![
                (admin_pk, true, false),
                (mb_pk, false, true),
                (mb_auth_pk, false, true),
                (global_pk, false, true),
                (mb_margin_pk, false, true),
                (mb_vault_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n83_mb],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb_pk)].data).status,
        SERIES_STATUS_BREAKER_UNWOUND
    );

    // Series #3: SOL Autocallable (0x81 + 0x83 ObserveAutocall with Lazer 1,800s deferral cap)
    // Reset clock back to t0 before creating Series #3 so obs_dates align with q1_ts.
    mollusk.sysvars.clock.unix_timestamp = t0;
    let ac_id = 3u64;
    let ac_le = ac_id.to_le_bytes();
    let (ac_pk, ac_bump) = derive_pda(&[SEED_NOTE_SERIES, &ac_le], &STRUCTURED_ID).unwrap();
    let (ac_auth_pk, ac_auth_bump) =
        derive_pda(&[SEED_SERIES_AUTH, &ac_le], &STRUCTURED_ID).unwrap();
    let (ac_mint_pk, ac_mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &ac_le], &STRUCTURED_ID).unwrap();
    let (ac_vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &ac_le], &STRUCTURED_ID).unwrap();
    let (ac_margin_pk, _) = derive_pda(
        &[SEED_MARGIN, &ac_auth_pk, &0u16.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(ac_pk), make_sys_acct(0));
    store.insert(to_pk(ac_auth_pk), make_sys_acct(0));
    store.insert(to_pk(ac_mint_pk), make_sys_acct(0));
    store.insert(to_pk(ac_vault_pk), make_sys_acct(0));
    store.insert(to_pk(ac_margin_pk), make_sys_acct(0));

    let create_ac = CreateSeriesArgs {
        series_id: ac_id,
        template_kind: TEMPLATE_SOL_AUTOCALLABLE,
        series_type: 0,
        leg_count: 0,
        risk_group_id: 0,
        bump: ac_bump,
        auth_bump: ac_auth_bump,
        mint_bump: ac_mint_bump,
        obs_count: 2,
        expiry_ts_s: t0 + 90 * 86_400,
        cliff_vest_s: 14 * 86_400,
        strike_price_micro: 160_000_000,
        barrier_ki_micro: 115_000_000,
        coupon_bps: 750,
        pyth_lazer_feed_id: 6,
        seed_usdc_micro: 1_000,
    };
    let n81_ac = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create_ac,
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x81 Create(Autocall)",
        vec![
            (admin_pk, true, true),
            (ac_pk, false, true),
            (ac_auth_pk, false, true),
            (ac_mint_pk, false, true),
            (ac_vault_pk, false, true),
            (creator_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (ac_margin_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81_ac],
    );

    let q1_ts = t0 + 45 * 86_400;
    mollusk.sysvars.clock.unix_timestamp = q1_ts;
    let ac_lazer_msg = build_lazer_message((q1_ts as u64) * 1_000_000, 6, 170_000_000, 500);
    let ed_ac_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &ac_lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let mut sys_ac = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_ac_len],
        &mut sys_ac.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_ac);

    let n83_ac = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &ObserveArgs {
            lazer_ed25519_ix: 0,
            action: 0,
            _pad: [0; 6],
            funding_apr_bps: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x83 Autocall(Defer)",
        vec![
            (admin_pk, true, false),
            (ac_pk, false, true),
            (ac_auth_pk, false, true),
            (global_pk, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n83_ac],
    );
    mollusk.sysvars.clock.unix_timestamp = q1_ts + 1_800;
    let ac_lazer_msg2 =
        build_lazer_message(((q1_ts + 1_800) as u64) * 1_000_000, 6, 170_000_000, 500);
    let ed_ac_len2 = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &ac_lazer_msg2,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let mut sys_ac2 = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_ac_len2],
        &mut sys_ac2.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_ac2);
    cu_rows.push((
        "0x83 ObserveAutocall(Exting)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x83 Autocall(Extinguish)",
            vec![
                (admin_pk, true, false),
                (ac_pk, false, true),
                (ac_auth_pk, false, true),
                (global_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (ac_margin_pk, false, true),
                (ac_vault_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n83_ac],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(ac_pk)].data).status,
        SERIES_STATUS_AUTOCALLED_EARLY
    );

    // Fair-Genesis (`0x88..=0x8F`) on real SBF (fresh 8,192 B FairGenesisAuction + vaults!)
    mollusk.sysvars.clock.slot = 1_000;
    let launch_mint_pk = [0x41u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 5_000_000),
    );

    let auction_id = 10u64;
    let a_le = auction_id.to_le_bytes();
    let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a_le], &STRUCTURED_ID).unwrap();
    let (auc_auth_pk, auc_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a_le], &STRUCTURED_ID).unwrap();
    let (u_vault_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    let (t_vault_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a_le], &STRUCTURED_ID).unwrap();

    store.insert(to_pk(auc_pk), make_sys_acct(0));
    store.insert(to_pk(auc_auth_pk), make_sys_acct(1));
    store.insert(to_pk(u_vault_pk), make_sys_acct(0));
    store.insert(to_pk(t_vault_pk), make_sys_acct(0));

    let init_gen = InitGenesisArgs {
        auction_id,
        target_kind: GENESIS_TARGET_SPOT,
        bump: auc_bump,
        auth_bump: auc_auth_bump,
        _pad: [0; 5],
        total_supply_lots: 1_000_000,
        anchor_floor_price_micro: 20_000,
        organic_quorum_micro: 22_000_000_000,
        max_bid_usdc_micro: 150_000_000_000,
        min_slot_delay: 10,
        vest_slots: 1_000,
        tee_bond_micro: 10_000_000_000,
        target_mint_or_market: launch_mint_pk,
    };
    let n88 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &init_gen,
        &mut ix_buf,
    );
    let cu_88 = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 InitFairGenesisAuction",
        vec![
            (admin_pk, true, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (u_vault_pk, false, true),
            (t_vault_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88],
    );
    cu_rows.push(("0x88 InitFairGenesis(8192B)", cu_88));
    assert!(cu_88 < 200_000, "0x88 exceeded 200k CUs: {cu_88}");

    let bidder_a_pk = [0x51u8; 32];
    let bidder_b_pk = [0x52u8; 32];
    let bidder_c_pk = [0x53u8; 32];
    store.insert(to_pk(bidder_a_pk), make_sys_acct(20_000_000));
    store.insert(to_pk(bidder_b_pk), make_sys_acct(20_000_000));
    store.insert(to_pk(bidder_c_pk), make_sys_acct(20_000_000));

    let bidder_a_usdc = [0x61u8; 32];
    let bidder_b_usdc = [0x62u8; 32];
    let bidder_c_usdc = [0x63u8; 32];
    let bidder_a_tok = [0x64u8; 32];
    let chal_usdc = [0x65u8; 32];
    store.insert(
        to_pk(bidder_a_usdc),
        make_spl_token(usdc_mint_pk, bidder_a_pk, 200_000_000_000),
    );
    store.insert(
        to_pk(bidder_b_usdc),
        make_spl_token(usdc_mint_pk, bidder_b_pk, 200_000_000_000),
    );
    store.insert(
        to_pk(bidder_c_usdc),
        make_spl_token(usdc_mint_pk, bidder_c_pk, 50_000_000_000),
    );
    store.insert(
        to_pk(bidder_a_tok),
        make_spl_token(launch_mint_pk, bidder_a_pk, 0),
    );
    store.insert(
        to_pk(chal_usdc),
        make_spl_token(usdc_mint_pk, bidder_b_pk, 0),
    );

    let salt_a = [0x11u8; 32];
    let salt_b = [0x22u8; 32];
    let salt_c = [0x33u8; 32];
    let commit_a =
        compute_bid_commit_hash(&auc_pk, &bidder_a_pk, 0, 200_000, 40_000_000_000, &salt_a);
    let commit_b =
        compute_bid_commit_hash(&auc_pk, &bidder_b_pk, 1, 100_000, 20_000_000_000, &salt_b);
    let commit_c =
        compute_bid_commit_hash(&auc_pk, &bidder_c_pk, 2, 50_000, 10_000_000_000, &salt_c);

    let (br_a_pk, br_a_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &bidder_a_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br_b_pk, br_b_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &bidder_b_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br_c_pk, br_c_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &bidder_c_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));
    store.insert(to_pk(br_b_pk), make_sys_acct(0));
    store.insert(to_pk(br_c_pk), make_sys_acct(0));

    for (signer, usdc_ata, br_pk, seq, bump, escrow, commit) in [
        (
            bidder_a_pk,
            bidder_a_usdc,
            br_a_pk,
            0u32,
            br_a_bump,
            40_000_000_000u64,
            commit_a,
        ),
        (
            bidder_b_pk,
            bidder_b_usdc,
            br_b_pk,
            1u32,
            br_b_bump,
            20_000_000_000u64,
            commit_b,
        ),
        (
            bidder_c_pk,
            bidder_c_usdc,
            br_c_pk,
            2u32,
            br_c_bump,
            10_000_000_000u64,
            commit_c,
        ),
    ] {
        let c_args = CommitBidArgs {
            bid_seq: seq,
            receipt_bump: bump,
            _pad: [0; 3],
            escrow_usdc_micro: escrow,
            bid_commit: commit,
        };
        let n89 = encode_structured_ix(StructuredOpcode::CommitGenesisBid, &c_args, &mut ix_buf);
        let cu = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("0x89 CommitBid({seq})"),
            vec![
                (signer, true, true),
                (usdc_ata, false, true),
                (auc_pk, false, true),
                (br_pk, false, true),
                (u_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
        if seq == 0 {
            cu_rows.push(("0x89 CommitGenesisBid", cu));
        }
    }

    let n8a = encode_structured_ix(
        StructuredOpcode::CancelGenesisBid,
        &CancelBidArgs { bid_seq: 2 },
        &mut ix_buf,
    );
    cu_rows.push((
        "0x8A CancelGenesisBid",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8A CancelGenesisBid",
            vec![
                (bidder_c_pk, true, false),
                (bidder_c_usdc, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_c_pk, false, true),
                (u_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8a],
        ),
    ));

    // 0x8B FinalizeP1VrfClose (fraudulent canonical depth-2 Sum-Tree for p1_end_bid_seq = 3
    // shifts bid 0's $40k onto leaf 1 so root sum == $60k, passing 0x8B root/bucket sum
    // invariants and caught immediately by 0x8C(mode=1)!)
    let dummy_leaf = [0u8; 32];
    let leaf0_omitted = sum_tree_leaf_hash(&[0u8; 32], 0, 10, 0, &[0u8; 32]);
    let leaf1_inflated = sum_tree_leaf_hash(&bidder_b_pk, 1, 5, 60_000_000_000, &commit_b);
    let n01_fake = sum_tree_node_hash(&leaf0_omitted, 1, 0, &leaf1_inflated, 1, 60_000_000_000);
    let n23_empty = sum_tree_node_hash(&dummy_leaf, 0, 0, &dummy_leaf, 0, 0);
    let fake_root = sum_tree_node_hash(&n01_fake, 2, 60_000_000_000, &n23_empty, 0, 0);
    let vrf_slot = 1_200u64;
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_pk,
        vrf_slot,
        &fake_root,
        &[(90, 40_000_000_000), (65, 20_000_000_000)],
        2,
        60_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    let fin_args = FinalizeP1Args {
        sum_tree_root: fake_root,
        root_total_escrow_micro: 60_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 2,
        ed25519_ix: 0,
        num_nonzero_buckets: 2,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let b0 = FinalizeP1BucketEntry {
        bucket_idx: 90,
        _pad: [0; 7],
        amount_usdc_micro: 40_000_000_000,
    };
    let b1 = FinalizeP1BucketEntry {
        bucket_idx: 65,
        _pad: [0; 7],
        amount_usdc_micro: 20_000_000_000,
    };
    let n8b_hdr =
        encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_args, &mut ix_buf);
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    // SAFETY: `ix_buf` has size 1024 >> `n8b_hdr + 2 * e_sz`.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_hdr),
            e_sz,
        );
        core::ptr::copy_nonoverlapping(
            &b1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_hdr + e_sz),
            e_sz,
        );
    }
    cu_rows.push((
        "0x8B FinalizeP1VrfClose",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B FinalizeP1VrfClose",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b_hdr + 2 * e_sz],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data).phase,
        GENESIS_PHASE_P1_CHALLENGE
    );

    // 0x8C ChallengeTeeSettlement
    let chal_args = ChallengeTeeArgs {
        bid_seq: 0,
        claimed_bucket_idx: 10,
        proof_depth: 2,
        mode: 1,
        claimed_leaf_count: 1,
        claimed_escrow_micro: 0,
        leaf_index: 0,
        _pad2: 0,
    };
    let sib0 = SumTreeSibling {
        hash: leaf1_inflated,
        count: 1,
        _pad: 0,
        sum_usdc_micro: 60_000_000_000,
    };
    let sib1 = SumTreeSibling {
        hash: n23_empty,
        count: 0,
        _pad: 0,
        sum_usdc_micro: 0,
    };
    let n8c_hdr = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &chal_args,
        &mut ix_buf,
    );
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    // SAFETY: `ix_buf` has capacity 1024 >> `n8c_hdr + 2 * sib_sz`.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_hdr),
            sib_sz,
        );
        core::ptr::copy_nonoverlapping(
            &sib1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_hdr + sib_sz),
            sib_sz,
        );
    }
    cu_rows.push((
        "0x8C ChallengeTeeSettlement",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C ChallengeTeeSettlement",
            vec![
                (bidder_b_pk, true, false),
                (chal_usdc, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, false),
                (u_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_hdr + 2 * sib_sz],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data).phase,
        GENESIS_PHASE_TEE_FALLBACK_REVEAL
    );

    // 0x8D RevealAndClearGenesisBatch (early finalize < p2_end_slot rejected, then >= p2_end_slot succeeds)
    mollusk.sysvars.clock.slot = 1_020;
    let rev_hdr = RevealClearArgs {
        item_count: 2,
        finalize_epoch: 2,
        _pad: [0; 5],
    };
    let item_a = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 200_000,
        salt: salt_a,
    };
    let item_b = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 100_000,
        salt: salt_b,
    };
    let n8d_hdr = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &rev_hdr,
        &mut ix_buf,
    );
    let it_sz = core::mem::size_of::<RevealBidItem>();
    // SAFETY: `ix_buf` has capacity 1024 >> `n8d_hdr + 2 * it_sz`.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_hdr),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_hdr + it_sz),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D RevealAndClearGenesisBatch(early)",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (u_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (bidder_a_usdc, false, true),
                (br_b_pk, false, true),
                (bidder_b_usdc, false, true),
            ],
            &ix_buf[..n8d_hdr + 2 * it_sz],
        ),
        Err("Custom(7025)".to_string())
    );
    mollusk.sysvars.clock.slot = 1_700; // >= p2_end_slot (1_670)
    let cu_8d = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D RevealAndClearGenesisBatch",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (u_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (bidder_a_usdc, false, true),
            (br_b_pk, false, true),
            (bidder_b_usdc, false, true),
        ],
        &ix_buf[..n8d_hdr + 2 * it_sz],
    );
    cu_rows.push(("0x8D RevealAndClearGenesis", cu_8d));
    assert!(cu_8d < 200_000, "0x8D exceeded 200k CUs: {cu_8d}");
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data).phase,
        GENESIS_PHASE_SETTLED
    );

    // 0x8E EarlySellGenesisAllocation (20% POL reserve seeded natively at exact 1.00x parity!)
    let auc_pol = bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert!(auc_pol.pol_token_lots >= 200_000 && auc_pol.pol_usdc_micro > 0);
    let lots_b =
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_b_pk)].data).allocated_lots;
    let n8e = encode_structured_ix(
        StructuredOpcode::EarlySellGenesisAllocation,
        &EarlySellArgs {
            bid_seq: 1,
            _pad: [0; 4],
            lots_to_sell: lots_b,
            min_usdc_out_micro: 1,
        },
        &mut ix_buf,
    );
    cu_rows.push((
        "0x8E EarlySellGenesis",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8E EarlySellGenesis",
            vec![
                (bidder_b_pk, true, false),
                (bidder_b_usdc, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_b_pk, false, true),
                (u_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8e],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_b_pk)].data).status,
        BID_STATUS_EARLY_EXITED_POL
    );

    // 0x8F ClaimVestedGenesisTokens
    mollusk.sysvars.clock.slot = 10_000;
    let lots_a =
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_a_pk)].data).allocated_lots;
    let n8f = encode_structured_ix(
        StructuredOpcode::ClaimVestedGenesisTokens,
        &ClaimGenesisArgs { bid_seq: 0 },
        &mut ix_buf,
    );
    cu_rows.push((
        "0x8F ClaimVestedGenesis",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8F ClaimVestedGenesis",
            vec![
                (bidder_a_pk, true, false),
                (bidder_a_tok, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, true),
                (t_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8f],
        ),
    ));
    assert_eq!(read_spl_amount(&store, bidder_a_tok), lots_a);
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_a_pk)].data).status,
        BID_STATUS_CLAIMED
    );

    // 0x8D AbortUnmetGenesis (finalize_epoch == 0xFF)
    let ab_id = 99u64;
    let ab_le = ab_id.to_le_bytes();
    let (ab_pk, ab_bump) = derive_pda(&[SEED_FAIR_GENESIS, &ab_le], &STRUCTURED_ID).unwrap();
    let (ab_auth_pk, ab_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &ab_le], &STRUCTURED_ID).unwrap();
    let (ab_uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &ab_le], &STRUCTURED_ID).unwrap();
    let (ab_tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &ab_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(ab_pk), make_sys_acct(0));
    store.insert(to_pk(ab_auth_pk), make_sys_acct(1));
    store.insert(to_pk(ab_uv_pk), make_sys_acct(0));
    store.insert(to_pk(ab_tv_pk), make_sys_acct(0));

    let ab_init = InitGenesisArgs {
        auction_id: ab_id,
        target_kind: GENESIS_TARGET_SPOT,
        bump: ab_bump,
        auth_bump: ab_auth_bump,
        _pad: [0; 5],
        total_supply_lots: 1_000_000,
        anchor_floor_price_micro: 20_000,
        organic_quorum_micro: 50_000_000_000,
        max_bid_usdc_micro: 150_000_000_000,
        min_slot_delay: 10,
        vest_slots: 1_000,
        tee_bond_micro: 0,
        target_mint_or_market: launch_mint_pk,
    };
    let n88_ab = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &ab_init,
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(AbortAuction)",
        vec![
            (admin_pk, true, true),
            (ab_pk, false, true),
            (ab_auth_pk, false, false),
            (ab_uv_pk, false, true),
            (ab_tv_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_ab],
    );
    let (ab_br_pk, ab_br_bump) = derive_pda(
        &[SEED_GENESIS_BID, &ab_pk, &bidder_c_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(ab_br_pk), make_sys_acct(0));
    let n89_ab = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: ab_br_bump,
            _pad: [0; 3],
            escrow_usdc_micro: 5_000_000_000,
            bid_commit: commit_c,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit(AbortAuction)",
        vec![
            (bidder_c_pk, true, true),
            (bidder_c_usdc, false, true),
            (ab_pk, false, true),
            (ab_br_pk, false, true),
            (ab_uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_ab],
    );
    // Early abort BEFORE p2_end_slot (1670) MUST fail InvalidGenesisPhase (7025)
    mollusk.sysvars.clock.slot = 1_669;
    let ab_hdr = RevealClearArgs {
        item_count: 1,
        finalize_epoch: 0xFF,
        _pad: [0; 5],
    };
    let ab_item = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 0,
        salt: [0; 32],
    };
    let n8d_ab = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &ab_hdr,
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 1024 >> `n8d_ab + it_sz`.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &ab_item as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ab),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D AbortUnmetGenesis(early)",
            vec![
                (admin_pk, true, false),
                (ab_pk, false, true),
                (ab_auth_pk, false, false),
                (ab_uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (ab_br_pk, false, true),
                (bidder_c_usdc, false, true),
            ],
            &ix_buf[..n8d_ab + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );
    // Move past p2_end_slot: `[P1-2]` blocks direct `0x8D(0xFF)` in `P1_OPEN`, so trigger
    // permissionless TEE offline timeout `0x8D(5)` -> `TEE_FALLBACK_REVEAL` first, then abort cleanly.
    mollusk.sysvars.clock.slot = 15_000;
    let mut to_buf = [0u8; 64];
    let n8d_to = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 5,
            _pad: [0; 5],
        },
        &mut to_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D TeeOfflineTimeout(AbortAuction)",
        vec![
            (admin_pk, true, false),
            (ab_pk, false, true),
            (ab_auth_pk, false, false),
            (ab_uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &to_buf[..n8d_to],
    );
    // Advance past re-anchored fallback `p2_end_slot` (`15_000 + 400`) so abort triggers cleanly
    mollusk.sysvars.clock.slot = 16_000;
    cu_rows.push((
        "0x8D AbortUnmetGenesis",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D AbortUnmetGenesis",
            vec![
                (admin_pk, true, false),
                (ab_pk, false, true),
                (ab_auth_pk, false, false),
                (ab_uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (ab_br_pk, false, true),
                (bidder_c_usdc, false, true),
            ],
            &ix_buf[..n8d_ab + it_sz],
        ),
    ));
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(ab_pk)].data).phase,
        GENESIS_PHASE_ABORTED
    );

    println!("\n========================================================================");
    println!("  DUAL-PROGRAM SBF MOLLUSK (`meridian_structured.so` <-> `meridian_program.so`)");
    println!("========================================================================");
    for (label, cu) in &cu_rows {
        println!("  {label:<34} : {cu:>7} CUs");
        let limit = if label.contains("OP-AMM DP") {
            500_000
        } else {
            250_000
        };
        assert!(
            *cu > 0 && *cu < limit,
            "{label} exceeded CU budget ({limit}): {cu}"
        );
    }
    println!("========================================================================\n");
}

#[test]
fn mollusk_stage2_it2_6leg_opamm_cu_and_genesis_regressions() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = mollusk.sysvars.clock.unix_timestamp;
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x35u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acc);
    }

    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 10_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let lazer_msg = build_lazer_message((t0 as u64) * 1_000_000, 6, 150_000_000, 10);
    let mut ed_lazer = [0u8; 256];
    let ed_lazer_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let mut sys_lazer = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        &mut sys_lazer.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_lazer);

    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0x21u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    let n80 = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 1,
            risk_group_id: 0,
            bump: pool_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 10_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x80 InitOpAmmPool",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80],
    );

    // 1. 6-leg MAX shock (`MAX_STRUCTURED_LEGS = 6`, 6 distinct strikes/tenors) 0x81 + 0x82(OP-AMM)
    let sid6 = 66u64;
    let sid6_le = sid6.to_le_bytes();
    let (s6_pk, s6_bump) = derive_pda(&[SEED_NOTE_SERIES, &sid6_le], &STRUCTURED_ID).unwrap();
    let (a6_pk, a6_bump) = derive_pda(&[SEED_SERIES_AUTH, &sid6_le], &STRUCTURED_ID).unwrap();
    let (m6_pk, m6_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &sid6_le], &STRUCTURED_ID).unwrap();
    let (v6_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &sid6_le], &STRUCTURED_ID).unwrap();
    let (mg6_pk, _) =
        derive_pda(&[SEED_MARGIN, &a6_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    store.insert(to_pk(s6_pk), make_sys_acct(0));
    store.insert(to_pk(a6_pk), make_sys_acct(0));
    store.insert(to_pk(m6_pk), make_sys_acct(0));
    store.insert(to_pk(v6_pk), make_sys_acct(0));
    store.insert(to_pk(mg6_pk), make_sys_acct(0));

    let create6 = CreateSeriesArgs {
        series_id: sid6,
        template_kind: TEMPLATE_SOL_AUTOCALLABLE,
        series_type: 0,
        leg_count: 6,
        risk_group_id: 0,
        bump: s6_bump,
        auth_bump: a6_bump,
        mint_bump: m6_bump,
        obs_count: 2,
        expiry_ts_s: t0 + 90 * 86_400,
        cliff_vest_s: 14 * 86_400,
        strike_price_micro: 160_000_000,
        barrier_ki_micro: 115_000_000,
        coupon_bps: 750,
        pyth_lazer_feed_id: 6,
        seed_usdc_micro: 1_000,
    };
    let custom_legs = [
        StructuredLegDesc {
            market_id: 0,
            leg_kind: LEG_KIND_FIXED_YIELD,
            flags: 0,
            base_spread_bps: 2,
            adv_sel_bps: 2,
            qty_per_share_e6: 1_000_000,
            strike_micro: 0,
            tau_days_e4: 900_000,
            ext_hedge_floor_bps: 1,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: LEG_FLAG_IS_PUT,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: -6_666,
            strike_micro: 120_000_000,
            tau_days_e4: 300_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: 0,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: 6_666,
            strike_micro: 155_000_000,
            tau_days_e4: 450_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: 0,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: -4_000,
            strike_micro: 175_000_000,
            tau_days_e4: 600_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: 8_000,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
            flags: LEG_FLAG_IS_ABOVE_DIG,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: 75_000,
            strike_micro: 160_000_000,
            tau_days_e4: 750_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
            flags: LEG_FLAG_IS_ABOVE_DIG,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: 75_000,
            strike_micro: 185_000_000,
            tau_days_e4: 900_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: 7_500,
        },
    ];
    let n81_hdr = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create6,
        &mut ix_buf,
    );
    let leg_sz = core::mem::size_of::<StructuredLegDesc>();
    for (idx, leg) in custom_legs.iter().enumerate() {
        // SAFETY: `ix_buf` is 1024 B >> `n81_hdr + 6 * 32`.
        unsafe {
            core::ptr::copy_nonoverlapping(
                leg as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n81_hdr + idx * leg_sz),
                leg_sz,
            );
        }
    }
    let cu_81_6 = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x81 CreateSeries(6-leg MAX shock)",
        vec![
            (admin_pk, true, true),
            (s6_pk, false, true),
            (a6_pk, false, true),
            (m6_pk, false, true),
            (v6_pk, false, true),
            (creator_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mg6_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81_hdr + 6 * leg_sz],
    );

    let alice_rec6_pk = [0x39u8; 32];
    store.insert(to_pk(alice_rec6_pk), make_spl_token(m6_pk, alice_pk, 0));
    let (alice_nr6_pk, alice_nr6_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &s6_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(alice_nr6_pk), make_sys_acct(0));

    let mint6 = MintNoteArgs {
        shares_to_mint: 50_000_000_000,
        max_total_debit_micro: 75_000_000_000,
        lazer_ed25519_ix: 0,
        rfq_ed25519_ix: NO_ED25519_IX,
        use_rfq: 0,
        receipt_bump: alice_nr6_bump,
        _pad: [0; 4],
        rfq_nonce: 0,
        rfq_expiry_ts_s: 0,
        rfq_quote_spread_micro: 0,
    };
    let n82_6 = encode_structured_ix(StructuredOpcode::MintStructuredNote, &mint6, &mut ix_buf);
    let cu_82_6 = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x82 MintNote(6-leg MAX shock OP-AMM)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_rec6_pk, false, true),
            (alice_nr6_pk, false, true),
            (s6_pk, false, true),
            (a6_pk, false, true),
            (m6_pk, false, true),
            (v6_pk, false, true),
            (pool_pk, false, true),
            (mg6_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n82_6],
    );
    println!("[SBF 6-LEG MAX SHOCK] 0x81={cu_81_6} CUs | 0x82(OP-AMM DP)={cu_82_6} CUs");
    assert!(
        cu_82_6 < 1_000_000,
        "6-leg MAX shock 0x82(OP-AMM) exceeded 1,000,000 CUs: {cu_82_6}"
    );
    assert_eq!(read_spl_amount(&store, alice_rec6_pk), 50_000_000_000);

    // 2. Fair-Genesis 50-slot challenge window enforcement & multi-batch P1 supply cap on SBF
    mollusk.sysvars.clock.slot = 1_000;
    let launch_mint_pk = [0x41u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 5_000_000),
    );

    let auc_id = 77u64;
    let a_le = auc_id.to_le_bytes();
    let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a_le], &STRUCTURED_ID).unwrap();
    let (auc_auth_pk, auc_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a_le], &STRUCTURED_ID).unwrap();
    let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_pk), make_sys_acct(0));
    store.insert(to_pk(auc_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv_pk), make_sys_acct(0));
    store.insert(to_pk(tv_pk), make_sys_acct(0));

    let n88 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_bump,
            auth_bump: auc_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 22_000_000_000,
            max_bid_usdc_micro: 150_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 10_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(MultiBatchP1)",
        vec![
            (admin_pk, true, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (tv_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88],
    );

    let salt0 = [0x11u8; 32];
    let salt1 = [0x22u8; 32];
    let c0 = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 200_000, 100_000_000_000, &salt0);
    let c1 = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 200_000, 100_000_000_000, &salt1);
    let (br0_pk, br0_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br1_pk, br1_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br0_pk), make_sys_acct(0));
    store.insert(to_pk(br1_pk), make_sys_acct(0));

    for (signer, ata, br_pk, seq, bump, commit) in [
        (alice_pk, alice_usdc_pk, br0_pk, 0u32, br0_bump, c0),
        (bob_pk, bob_usdc_pk, br1_pk, 1u32, br1_bump, c1),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: bump,
                _pad: [0; 3],
                escrow_usdc_micro: 100_000_000_000,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit",
            vec![
                (signer, true, true),
                (ata, false, true),
                (auc_pk, false, true),
                (br_pk, false, true),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }

    let ticks_it2 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data).bucket_tick_prices_micro;
    let b_200k = find_bucket_idx(&ticks_it2, 200_000).unwrap();
    let l0 = sum_tree_leaf_hash(&alice_pk, 0, b_200k, 100_000_000_000, &c0);
    let l1 = sum_tree_leaf_hash(&bob_pk, 1, b_200k, 100_000_000_000, &c1);
    let root = sum_tree_node_hash(&l0, 1, 100_000_000_000, &l1, 1, 100_000_000_000);
    let vrf_slot = 1_200u64;
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_pk,
        vrf_slot,
        &root,
        &[(b_200k, 200_000_000_000)],
        2,
        200_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    let fin = FinalizeP1Args {
        sum_tree_root: root,
        root_total_escrow_micro: 200_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 2,
        ed25519_ix: 0,
        num_nonzero_buckets: 1,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let b_entry = FinalizeP1BucketEntry {
        bucket_idx: b_200k,
        _pad: [0; 7],
        amount_usdc_micro: 200_000_000_000,
    };
    let n8b_hdr = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    // SAFETY: `ix_buf` has capacity 1024 >> `n8b_hdr + e_sz`.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b_entry as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_hdr),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1VrfClose",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_hdr + e_sz],
    );
    let auc_p1 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_p1.phase, GENESIS_PHASE_P1_CHALLENGE);
    assert_eq!(auc_p1.challenge_end_slot, 1_250);
    assert_eq!(auc_p1.p2_end_slot, 1_650);
    assert!(auc_p1.p1_supply_lots > 0 && auc_p1.p1_supply_lots <= 360_000);

    // Advance past min_slot_delay (1010) but STILL < challenge_end_slot (1250):
    mollusk.sysvars.clock.slot = 1_249;
    let it_sz = core::mem::size_of::<RevealBidItem>();
    let item0 = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 200_000,
        salt: salt0,
    };
    let item1 = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 200_000,
        salt: salt1,
    };

    // Early finalize_epoch == 1 AND finalize_epoch == 0 (< challenge_end_slot) MUST fail InvalidGenesisPhase (7025)
    let n8d_hdr = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 1024.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_hdr),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D early finalize_epoch=1",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br0_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_hdr + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // Batch 1 (finalize_epoch = 0) BEFORE challenge_end_slot MUST also fail InvalidGenesisPhase (7025)!
    let n8d_b1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 1024.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_b1),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D P1 batch 1 early",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br0_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_b1 + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // Advance to challenge_end_slot (1250): Batch 1 clears bid 0 at LOCKED global pro-rata ratio!
    mollusk.sysvars.clock.slot = 1_250;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D P1 batch 1",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br0_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_b1 + it_sz],
    );
    let auc_after_b1 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    let alice_lots =
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br0_pk)].data).allocated_lots;
    assert!(alice_lots > 0 && alice_lots <= auc_after_b1.p1_supply_lots / 2);
    assert_eq!(auc_after_b1.p1_cleared_lots, alice_lots);

    // Batch 2 (finalize_epoch = 1): Bob receives EQUAL pro-rata fill (cannot over-allocate P1 supply!)
    // and transitions cleanly to P2_CCA with dust rolled into p2_supply_lots.
    let n8d_b2 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 1024.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_b2),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D P1 batch 2 -> P2_CCA",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br1_pk, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_b2 + it_sz],
    );
    let auc_after_b2 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    let bob_lots =
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br1_pk)].data).allocated_lots;
    assert_eq!(bob_lots, alice_lots);
    assert_eq!(auc_after_b2.p1_cleared_lots, alice_lots + bob_lots);
    assert_eq!(auc_after_b2.p1_supply_lots, auc_after_b2.p1_cleared_lots);
    assert_eq!(auc_after_b2.phase, GENESIS_PHASE_P2_CCA);

    // Early finalize_epoch == 2 while in P2_CCA (< p2_end_slot = 1_650) MUST fail InvalidGenesisPhase (7025)!
    mollusk.sysvars.clock.slot = 1_649;
    let n8d_p2_early = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 1024.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p2_early),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D P2_CCA early finalize_epoch=2",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br1_pk, false, true),
                (bob_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_p2_early + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );
}

#[test]
fn mollusk_stage2_it3_fair_genesis_and_mbasis_regressions() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = mollusk.sysvars.clock.unix_timestamp;
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 2048];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acc);
    }

    // ------------------------------------------------------------------------
    // 1. 0x8B rejects attacker-supplied dummy clearing_program & fake GlobalConfig
    //    AND 0x8D(finalize_epoch = 2) during P1_CHALLENGE fails < p2_end_slot!
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let launch_mint_pk = [0x41u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 10_000_000),
    );

    let auc1_id = 101u64;
    let a1_le = auc1_id.to_le_bytes();
    let (auc1_pk, auc1_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a1_le], &STRUCTURED_ID).unwrap();
    let (auc1_auth_pk, auc1_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a1_le], &STRUCTURED_ID).unwrap();
    let (uv1_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a1_le], &STRUCTURED_ID).unwrap();
    let (tv1_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a1_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc1_pk), make_sys_acct(0));
    store.insert(to_pk(auc1_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv1_pk), make_sys_acct(0));
    store.insert(to_pk(tv1_pk), make_sys_acct(0));

    let n88_1 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc1_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc1_bump,
            auth_bump: auc1_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 22_000_000_000,
            max_bid_usdc_micro: 150_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 1_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it3 auc1)",
        vec![
            (admin_pk, true, true),
            (auc1_pk, false, true),
            (auc1_auth_pk, false, false),
            (uv1_pk, false, true),
            (tv1_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_1],
    );

    let salt_a = [0x55u8; 32];
    let commit_a =
        compute_bid_commit_hash(&auc1_pk, &alice_pk, 0, 200_000, 40_000_000_000, &salt_a);
    let (br_a_pk, br_a_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));
    let n89_a = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: br_a_bump,
            _pad: [0; 3],
            escrow_usdc_micro: 40_000_000_000,
            bid_commit: commit_a,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit(it3 auc1)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc1_pk, false, true),
            (br_a_pk, false, true),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_a],
    );

    // Build attacker-controlled fake clearing program & fake GlobalConfig PDA
    let fake_prog_pk = [0x99u8; 32];
    let attacker_pk = [0x88u8; 32];
    let attacker_tee = [0x89u8; 32];
    let (fake_global_pk, fake_global_bump) =
        derive_pda(&[SEED_GLOBAL_CONFIG], &fake_prog_pk).unwrap();
    let mut fake_global_acct = make_prog_acct(to_pk(fake_prog_pk), GLOBAL_CONFIG_SIZE, 10_000_000);
    {
        let fg: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut fake_global_acct.data);
        fg.discriminator = meridian_core::DISC_GLOBAL_CONFIG;
        fg.bump = fake_global_bump;
        fg.tee_enclave_signers = [attacker_tee; 5];
        fg.tee_quorum_threshold = 1;
    }
    store.insert(to_pk(attacker_pk), make_sys_acct(10_000_000));
    store.insert(to_pk(fake_prog_pk), make_sys_acct(1));
    store.insert(to_pk(fake_global_pk), fake_global_acct);

    let ticks_it3 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).bucket_tick_prices_micro;
    let b_it3 = find_bucket_idx(&ticks_it3, 200_000).unwrap();
    let fake_leaf = sum_tree_leaf_hash(&alice_pk, 0, b_it3, 40_000_000_000, &commit_a);
    let vrf_slot = 1_200u64;
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc1_pk,
        vrf_slot,
        &fake_leaf,
        &[(b_it3, 40_000_000_000)],
        1,
        40_000_000_000,
        &[attacker_tee],
    );

    let fin_spoof = FinalizeP1Args {
        sum_tree_root: fake_leaf,
        root_total_escrow_micro: 40_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 1,
        ed25519_ix: 0,
        num_nonzero_buckets: 1,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let b_spoof = FinalizeP1BucketEntry {
        bucket_idx: b_it3,
        _pad: [0; 7],
        amount_usdc_micro: 40_000_000_000,
    };
    let n8b_spoof = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &fin_spoof,
        &mut ix_buf,
    );
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b_spoof as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_spoof),
            e_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B spoofed clearing_program",
            vec![
                (attacker_pk, true, false),
                (auc1_pk, false, true),
                (fake_global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (fake_prog_pk, false, false),
            ],
            &ix_buf[..n8b_spoof + e_sz],
        ),
        Err("IncorrectProgramId".to_string())
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B fake_global without rest[0]",
            vec![
                (attacker_pk, true, false),
                (auc1_pk, false, true),
                (fake_global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b_spoof + e_sz],
        ),
        Err("IncorrectProgramId".to_string())
    );

    // Legitimate 0x8B -> enters GENESIS_PHASE_P1_CHALLENGE (challenge_end_slot = 1_250, p2_end_slot = 1_650)
    write_genesis_vrf_sysvar(
        &mut store,
        &auc1_pk,
        vrf_slot,
        &fake_leaf,
        &[(b_it3, 40_000_000_000)],
        1,
        40_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B legit(it3 auc1)",
        vec![
            (admin_pk, true, false),
            (auc1_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b_spoof + e_sz],
    );

    // At slot == challenge_end_slot (1_250 < p2_end_slot = 1_670), 0x8D(finalize_epoch=2) MUST FAIL!
    mollusk.sysvars.clock.slot = 1_250;
    let it_sz = core::mem::size_of::<RevealBidItem>();
    let item_a = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 200_000,
        salt: salt_a,
    };
    let n8d_skip = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_skip),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D P2-skip during P1_CHALLENGE @ challenge_end_slot",
            vec![
                (attacker_pk, true, false),
                (auc1_pk, false, true),
                (auc1_auth_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_skip + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).phase,
        GENESIS_PHASE_P1_CHALLENGE
    );
    // Even at slot >= p2_end_slot while STILL in P1_CHALLENGE, finalize_epoch=2 MUST NOT skip P2_CCA!
    mollusk.sysvars.clock.slot = 1_700;
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D P2-skip during P1_CHALLENGE @ p2_end_slot",
            vec![
                (attacker_pk, true, false),
                (auc1_pk, false, true),
                (auc1_auth_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_skip + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // ------------------------------------------------------------------------
    // 2. 0x8D(finalize_epoch = 0xFF) multi-batch abort for 18 bids (> MAX_REVEAL_BATCH = 16)
    //    refunds ALL 18 bidders across 2 batches and blocks double-refunds!
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let auc2_id = 102u64;
    let a2_le = auc2_id.to_le_bytes();
    let (auc2_pk, auc2_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a2_le], &STRUCTURED_ID).unwrap();
    let (auc2_auth_pk, auc2_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a2_le], &STRUCTURED_ID).unwrap();
    let (uv2_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    let (tv2_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc2_pk), make_sys_acct(0));
    store.insert(to_pk(auc2_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv2_pk), make_sys_acct(0));
    store.insert(to_pk(tv2_pk), make_sys_acct(0));

    let n88_2 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc2_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc2_bump,
            auth_bump: auc2_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 500_000_000_000,
            max_bid_usdc_micro: 150_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 0,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(multi-batch abort 18 bids)",
        vec![
            (admin_pk, true, true),
            (auc2_pk, false, true),
            (auc2_auth_pk, false, false),
            (uv2_pk, false, true),
            (tv2_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_2],
    );

    const N_BIDS: usize = 18;
    let bid_escrow = 1_000_000_000u64; // $1,000 each
    let initial_ata_bal = 10_000_000_000u64;
    let mut bidder_pks = [[0u8; 32]; N_BIDS];
    let mut bidder_atas = [[0u8; 32]; N_BIDS];
    let mut receipt_pks = [[0u8; 32]; N_BIDS];

    for seq in 0..N_BIDS {
        let mut b_pk = [0u8; 32];
        b_pk[0] = 0xB0;
        b_pk[1] = seq as u8;
        let mut ata_pk = [0u8; 32];
        ata_pk[0] = 0xC0;
        ata_pk[1] = seq as u8;
        let (br_pk, br_bump) = derive_pda(
            &[
                SEED_GENESIS_BID,
                &auc2_pk,
                &b_pk,
                &(seq as u32).to_le_bytes(),
            ],
            &STRUCTURED_ID,
        )
        .unwrap();
        store.insert(to_pk(b_pk), make_sys_acct(50_000_000));
        store.insert(
            to_pk(ata_pk),
            make_spl_token(usdc_mint_pk, b_pk, initial_ata_bal),
        );
        store.insert(to_pk(br_pk), make_sys_acct(0));

        let salt = [seq as u8 + 1; 32];
        let commit =
            compute_bid_commit_hash(&auc2_pk, &b_pk, seq as u32, 50_000, bid_escrow, &salt);
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq as u32,
                receipt_bump: br_bump,
                _pad: [0; 3],
                escrow_usdc_micro: bid_escrow,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit(18-bid abort)",
            vec![
                (b_pk, true, true),
                (ata_pk, false, true),
                (auc2_pk, false, true),
                (br_pk, false, true),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
        bidder_pks[seq] = b_pk;
        bidder_atas[seq] = ata_pk;
        receipt_pks[seq] = br_pk;
    }

    mollusk.sysvars.clock.slot = 2_000; // >= p2_end_slot (1_670)
    // `[P1-2]`: transition offline-TEE `P1_OPEN` -> `TEE_FALLBACK_REVEAL` before `0x8D(0xFF)` abort.
    let mut to2_buf = [0u8; 64];
    let n8d_to2 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 5,
            _pad: [0; 5],
        },
        &mut to2_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D TeeOfflineTimeout(18-bid)",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (auc2_auth_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &to2_buf[..n8d_to2],
    );
    // Advance past re-anchored fallback `p2_end_slot` (`2_000 + 400`) so abort triggers cleanly
    mollusk.sysvars.clock.slot = 3_000;
    let n8d_b1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 16,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    let mut b1_metas = vec![
        (admin_pk, true, false),
        (auc2_pk, false, true),
        (auc2_auth_pk, false, false),
        (uv2_pk, false, true),
        (SPL_TOKEN_PROGRAM_ID, false, false),
    ];
    for seq in 0..16 {
        let item = RevealBidItem {
            bid_seq: seq as u32,
            _pad: [0; 4],
            max_price_micro: 0,
            salt: [0; 32],
        };
        // SAFETY: `ix_buf` is 2048 B >> `n8d_b1 + 16 * 48`.
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_b1 + seq * it_sz),
                it_sz,
            );
        }
        b1_metas.push((receipt_pks[seq], false, true));
        b1_metas.push((bidder_atas[seq], false, true));
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D Abort Batch 1 (bids 0..16)",
        b1_metas,
        &ix_buf[..n8d_b1 + 16 * it_sz],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data).phase,
        GENESIS_PHASE_ABORTED
    );

    // Batch 2 (bids 16..18) MUST SUCCEED even though auction.phase == GENESIS_PHASE_ABORTED!
    let n8d_b2 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 2,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    let mut b2_metas = vec![
        (admin_pk, true, false),
        (auc2_pk, false, true),
        (auc2_auth_pk, false, false),
        (uv2_pk, false, true),
        (SPL_TOKEN_PROGRAM_ID, false, false),
    ];
    for (idx, seq) in (16..18).enumerate() {
        let item = RevealBidItem {
            bid_seq: seq as u32,
            _pad: [0; 4],
            max_price_micro: 0,
            salt: [0; 32],
        };
        // SAFETY: `ix_buf` is 2048 B >> `n8d_b2 + 2 * 48`.
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_b2 + idx * it_sz),
                it_sz,
            );
        }
        b2_metas.push((receipt_pks[seq], false, true));
        b2_metas.push((bidder_atas[seq], false, true));
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D Abort Batch 2 (bids 16..18)",
        b2_metas.clone(),
        &ix_buf[..n8d_b2 + 2 * it_sz],
    );

    // All 18 bidders received 100% escrow refund (minus $0.05 anti-spam fee)!
    for seq in 0..N_BIDS {
        assert_eq!(
            bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(receipt_pks[seq])].data).status,
            BID_STATUS_REFUNDED
        );
        assert_eq!(
            read_spl_amount(&store, bidder_atas[seq]),
            initial_ata_bal - 50_000
        );
    }

    // Re-running Batch 2 on already-refunded receipts MUST fail InvalidGenesisPhase (7025)!
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D Abort double-refund rejection",
            b2_metas,
            &ix_buf[..n8d_b2 + 2 * it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // ------------------------------------------------------------------------
    // 3. 0x83 mBASIS-SOL spread segregation: unsegregated exec_spread_micro in
    //    series_usdc_vault CANNOT be absorbed into reserve_buffer without payer_ata!
    // ------------------------------------------------------------------------
    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 10_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let lazer_msg = build_lazer_message((t0 as u64) * 1_000_000, 6, 150_000_000, 10);
    let mut ed_lazer = [0u8; 256];
    let ed_lazer_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let mut sys_lazer = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        &mut sys_lazer.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_lazer);

    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0x21u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    let n80 = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 1,
            risk_group_id: 0,
            bump: pool_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 10_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x80 InitOpAmmPool(it3)",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80],
    );

    let mb_id = 103u64;
    let mb_le = mb_id.to_le_bytes();
    let (mb_pk, mb_bump) = derive_pda(&[SEED_NOTE_SERIES, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_auth_pk, mb_auth_bump) =
        derive_pda(&[SEED_SERIES_AUTH, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_mint_pk, mb_mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_margin_pk, _) = derive_pda(
        &[SEED_MARGIN, &mb_auth_pk, &0u16.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(mb_pk), make_sys_acct(0));
    store.insert(to_pk(mb_auth_pk), make_sys_acct(0));
    store.insert(to_pk(mb_mint_pk), make_sys_acct(0));
    store.insert(to_pk(mb_vault_pk), make_sys_acct(0));
    store.insert(to_pk(mb_margin_pk), make_sys_acct(0));

    let n81_mb = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &CreateSeriesArgs {
            series_id: mb_id,
            template_kind: TEMPLATE_MBASIS_SOL,
            series_type: 1,
            leg_count: 0,
            risk_group_id: 0,
            bump: mb_bump,
            auth_bump: mb_auth_bump,
            mint_bump: mb_mint_bump,
            obs_count: 0,
            expiry_ts_s: 0,
            cliff_vest_s: 0,
            strike_price_micro: 0,
            barrier_ki_micro: 0,
            coupon_bps: 0,
            pyth_lazer_feed_id: 6,
            seed_usdc_micro: 1_000,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x81 Create(mBASIS it3)",
        vec![
            (admin_pk, true, true),
            (mb_pk, false, true),
            (mb_auth_pk, false, true),
            (mb_mint_pk, false, true),
            (mb_vault_pk, false, true),
            (creator_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mb_margin_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81_mb],
    );

    let alice_mb_ata_pk = [0x36u8; 32];
    store.insert(
        to_pk(alice_mb_ata_pk),
        make_spl_token(mb_mint_pk, alice_pk, 0),
    );
    let (alice_mb_nr_pk, alice_mb_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &mb_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(alice_mb_nr_pk), make_sys_acct(0));
    let n82_mb = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 10_000_000_000,
            max_total_debit_micro: 15_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: alice_mb_nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x82 Mint(mBASIS it3)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_mb_ata_pk, false, true),
            (alice_mb_nr_pk, false, true),
            (mb_pk, false, true),
            (mb_auth_pk, false, true),
            (mb_mint_pk, false, true),
            (mb_vault_pk, false, true),
            (pool_pk, false, true),
            (mb_margin_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n82_mb],
    );
    let mb_after_mint = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb_pk)].data);
    assert!(mb_after_mint.accrued_spread_usdc_micro > 0);
    assert_eq!(
        read_spl_amount(&store, mb_vault_pk),
        mb_after_mint.reserve_buffer_usdc_micro + mb_after_mint.accrued_spread_usdc_micro
    );

    // Calling 0x83(action=1) with small positive APR and rest=[mb_vault_pk] (no payer_ata)
    // MUST FAIL with InsufficientPolLiquidity (7035), proving spread cash cannot be repurposed!
    mollusk.sysvars.clock.unix_timestamp = t0 + 28_800;
    let n83_pos = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &ObserveArgs {
            lazer_ed25519_ix: NO_ED25519_IX,
            action: 1,
            _pad: [0; 6],
            funding_apr_bps: 1_000,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x83 spread repurpose without payer_ata rejected",
            vec![
                (admin_pk, true, false),
                (mb_pk, false, true),
                (mb_auth_pk, false, false),
                (global_pk, false, false),
                (mb_vault_pk, false, false),
            ],
            &ix_buf[..n83_pos],
        ),
        Err("Custom(7035)".to_string())
    );
}

#[test]
fn mollusk_stage2_it4_mbasis_partial_redeem_and_genesis_security_regressions() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = mollusk.sysvars.clock.unix_timestamp;
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x35u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 2048];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(it4)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acc);
    }

    // ------------------------------------------------------------------------
    // 1. mBASIS-SOL multi-depositor partial redemption + 0x83 carry + full exit + unwind
    // ------------------------------------------------------------------------
    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 10_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let lazer_msg = build_lazer_message((t0 as u64) * 1_000_000, 6, 150_000_000, 10);
    let mut ed_lazer = [0u8; 256];
    let ed_lazer_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let mut sys_lazer = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        &mut sys_lazer.data,
    );
    store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_lazer);

    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0x21u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    let n80 = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 1,
            risk_group_id: 0,
            bump: pool_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 10_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x80 InitOpAmmPool(it4)",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80],
    );

    let mb_id = 104u64;
    let mb_le = mb_id.to_le_bytes();
    let (mb_pk, mb_bump) = derive_pda(&[SEED_NOTE_SERIES, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_auth_pk, mb_auth_bump) =
        derive_pda(&[SEED_SERIES_AUTH, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_mint_pk, mb_mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &mb_le], &STRUCTURED_ID).unwrap();
    let (mb_margin_pk, _) = derive_pda(
        &[SEED_MARGIN, &mb_auth_pk, &0u16.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(mb_pk), make_sys_acct(0));
    store.insert(to_pk(mb_auth_pk), make_sys_acct(0));
    store.insert(to_pk(mb_mint_pk), make_sys_acct(0));
    store.insert(to_pk(mb_vault_pk), make_sys_acct(0));
    store.insert(to_pk(mb_margin_pk), make_sys_acct(0));

    let n81_mb = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &CreateSeriesArgs {
            series_id: mb_id,
            template_kind: TEMPLATE_MBASIS_SOL,
            series_type: 1,
            leg_count: 0,
            risk_group_id: 0,
            bump: mb_bump,
            auth_bump: mb_auth_bump,
            mint_bump: mb_mint_bump,
            obs_count: 0,
            expiry_ts_s: 0,
            cliff_vest_s: 0,
            strike_price_micro: 0,
            barrier_ki_micro: 0,
            coupon_bps: 0,
            pyth_lazer_feed_id: 6,
            seed_usdc_micro: 1_000,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x81 Create(mBASIS it4)",
        vec![
            (admin_pk, true, true),
            (mb_pk, false, true),
            (mb_auth_pk, false, true),
            (mb_mint_pk, false, true),
            (mb_vault_pk, false, true),
            (creator_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mb_margin_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81_mb],
    );

    let alice_mb_ata_pk = [0x36u8; 32];
    let bob_mb_ata_pk = [0x37u8; 32];
    store.insert(
        to_pk(alice_mb_ata_pk),
        make_spl_token(mb_mint_pk, alice_pk, 0),
    );
    store.insert(to_pk(bob_mb_ata_pk), make_spl_token(mb_mint_pk, bob_pk, 0));
    let (alice_mb_nr_pk, alice_mb_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &mb_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let (bob_mb_nr_pk, bob_mb_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &mb_pk, &bob_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(alice_mb_nr_pk), make_sys_acct(0));
    store.insert(to_pk(bob_mb_nr_pk), make_sys_acct(0));

    for (user_pk, user_usdc_pk, user_ata_pk, nr_pk, nr_bump) in [
        (
            alice_pk,
            alice_usdc_pk,
            alice_mb_ata_pk,
            alice_mb_nr_pk,
            alice_mb_nr_bump,
        ),
        (
            bob_pk,
            bob_usdc_pk,
            bob_mb_ata_pk,
            bob_mb_nr_pk,
            bob_mb_nr_bump,
        ),
    ] {
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: 5_000_000_000,
                max_total_debit_micro: 10_000_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 Mint(mBASIS it4)",
            vec![
                (user_pk, true, true),
                (user_usdc_pk, false, true),
                (user_ata_pk, false, true),
                (nr_pk, false, true),
                (mb_pk, false, true),
                (mb_auth_pk, false, true),
                (mb_mint_pk, false, true),
                (mb_vault_pk, false, true),
                (pool_pk, false, true),
                (mb_margin_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        );
    }

    // Alice redeems 50% (5B shares, instant exit)
    let alice_usdc_pre = read_spl_amount(&store, alice_usdc_pk);
    let n85_a = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 5_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x85 Alice Partial Redeem(mBASIS it4)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_mb_ata_pk, false, true),
            (alice_mb_nr_pk, false, true),
            (mb_pk, false, true),
            (mb_auth_pk, false, true),
            (mb_mint_pk, false, true),
            (mb_vault_pk, false, true),
            (mb_margin_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n85_a],
    );
    assert_eq!(
        read_spl_amount(&store, alice_usdc_pk) - alice_usdc_pre,
        4_995_000_000
    );
    let mb_post_alice = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb_pk)].data);
    assert_eq!(mb_post_alice.total_shares_minted, 5_000_000_000);
    assert_eq!(mb_post_alice.total_principal_usdc_micro, 5_000_000_000);
    assert_eq!(mb_post_alice.reserve_buffer_usdc_micro, 250_000_000);
    assert_eq!(
        read_spl_amount(&store, mb_vault_pk),
        mb_post_alice.reserve_buffer_usdc_micro + mb_post_alice.accrued_spread_usdc_micro
    );

    // Zero-carry 0x83 -> NAV remains exact $1.00 (1_000_000)
    mollusk.sysvars.clock.unix_timestamp = t0 + 28_800;
    let n83_zero = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &ObserveArgs {
            lazer_ed25519_ix: NO_ED25519_IX,
            action: 1,
            _pad: [0; 6],
            funding_apr_bps: -375,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x83 Zero Carry(it4)",
        vec![
            (admin_pk, true, false),
            (mb_pk, false, true),
            (mb_auth_pk, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n83_zero],
    );
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb_pk)].data)
            .nav_per_share_micro,
        1_000_000
    );

    // Positive-carry 0x83 with payer_ata MUST SUCCEED
    mollusk.sysvars.clock.unix_timestamp = t0 + 2 * 28_800;
    let n83_pos = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &ObserveArgs {
            lazer_ed25519_ix: NO_ED25519_IX,
            action: 1,
            _pad: [0; 6],
            funding_apr_bps: 1_000,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x83 Positive Carry w/ payer_ata(it4)",
        vec![
            (admin_pk, true, false),
            (mb_pk, false, true),
            (mb_auth_pk, false, false),
            (global_pk, false, false),
            (mb_vault_pk, false, true),
            (creator_usdc_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n83_pos],
    );
    let mb_post_pos = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb_pk)].data);
    assert!(mb_post_pos.reserve_buffer_usdc_micro > 250_000_000);
    assert!(mb_post_pos.nav_per_share_micro > 1_000_000);

    // Positive-carry 0x83 WITHOUT payer_ata MUST STILL FAIL (accrued_spread segregated)
    mollusk.sysvars.clock.unix_timestamp = t0 + 3 * 28_800;
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x83 Positive Carry w/o payer_ata rejected(it4)",
            vec![
                (admin_pk, true, false),
                (mb_pk, false, true),
                (mb_auth_pk, false, false),
                (global_pk, false, false),
                (mb_vault_pk, false, false),
            ],
            &ix_buf[..n83_pos],
        ),
        Err("Custom(7035)".to_string())
    );

    // Negative-carry 0x83 -> reduces reserve buffer cleanly
    let n83_neg = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &ObserveArgs {
            lazer_ed25519_ix: NO_ED25519_IX,
            action: 1,
            _pad: [0; 6],
            funding_apr_bps: -1_000,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x83 Negative Carry(it4)",
        vec![
            (admin_pk, true, false),
            (mb_pk, false, true),
            (mb_auth_pk, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n83_neg],
    );

    // Bob redeems remaining 5B shares -> MUST SUCCEED and leave exact accrued_spread in vault!
    let bob_usdc_pre = read_spl_amount(&store, bob_usdc_pk);
    let n85_b = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 5_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x85 Bob Full Redeem(mBASIS it4)",
        vec![
            (bob_pk, true, true),
            (bob_usdc_pk, false, true),
            (bob_mb_ata_pk, false, true),
            (bob_mb_nr_pk, false, true),
            (mb_pk, false, true),
            (mb_auth_pk, false, true),
            (mb_mint_pk, false, true),
            (mb_vault_pk, false, true),
            (mb_margin_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n85_b],
    );
    let bob_recv = read_spl_amount(&store, bob_usdc_pk) - bob_usdc_pre;
    assert!(bob_recv > 4_990_000_000);
    let mb_final = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb_pk)].data);
    assert_eq!(mb_final.total_shares_minted, 0);
    assert_eq!(mb_final.total_principal_usdc_micro, 0);
    assert_eq!(mb_final.reserve_buffer_usdc_micro, 0);
    assert_eq!(
        read_spl_amount(&store, mb_vault_pk),
        mb_final.accrued_spread_usdc_micro
    );

    // 1b. mBASIS-SOL partial redeem -> 0x83 16h breaker unwind -> remaining depositor full redeem
    mollusk.sysvars.clock.unix_timestamp = t0;
    let mb2_id = 106u64;
    let mb2_le = mb2_id.to_le_bytes();
    let (mb2_pk, mb2_bump) = derive_pda(&[SEED_NOTE_SERIES, &mb2_le], &STRUCTURED_ID).unwrap();
    let (mb2_auth_pk, mb2_auth_bump) =
        derive_pda(&[SEED_SERIES_AUTH, &mb2_le], &STRUCTURED_ID).unwrap();
    let (mb2_mint_pk, mb2_mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &mb2_le], &STRUCTURED_ID).unwrap();
    let (mb2_vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &mb2_le], &STRUCTURED_ID).unwrap();
    let (mb2_margin_pk, _) = derive_pda(
        &[SEED_MARGIN, &mb2_auth_pk, &0u16.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(mb2_pk), make_sys_acct(0));
    store.insert(to_pk(mb2_auth_pk), make_sys_acct(0));
    store.insert(to_pk(mb2_mint_pk), make_sys_acct(0));
    store.insert(to_pk(mb2_vault_pk), make_sys_acct(0));
    store.insert(to_pk(mb2_margin_pk), make_sys_acct(0));

    let n81_mb2 = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &CreateSeriesArgs {
            series_id: mb2_id,
            template_kind: TEMPLATE_MBASIS_SOL,
            series_type: 1,
            leg_count: 0,
            risk_group_id: 0,
            bump: mb2_bump,
            auth_bump: mb2_auth_bump,
            mint_bump: mb2_mint_bump,
            obs_count: 0,
            expiry_ts_s: 0,
            cliff_vest_s: 0,
            strike_price_micro: 0,
            barrier_ki_micro: 0,
            coupon_bps: 0,
            pyth_lazer_feed_id: 6,
            seed_usdc_micro: 1_000,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x81 Create(mBASIS unwind it4)",
        vec![
            (admin_pk, true, true),
            (mb2_pk, false, true),
            (mb2_auth_pk, false, true),
            (mb2_mint_pk, false, true),
            (mb2_vault_pk, false, true),
            (creator_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mb2_margin_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81_mb2],
    );

    let alice_mb2_ata = [0x38u8; 32];
    let bob_mb2_ata = [0x39u8; 32];
    store.insert(
        to_pk(alice_mb2_ata),
        make_spl_token(mb2_mint_pk, alice_pk, 0),
    );
    store.insert(to_pk(bob_mb2_ata), make_spl_token(mb2_mint_pk, bob_pk, 0));
    let (alice_mb2_nr, alice_mb2_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &mb2_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let (bob_mb2_nr, bob_mb2_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &mb2_pk, &bob_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(alice_mb2_nr), make_sys_acct(0));
    store.insert(to_pk(bob_mb2_nr), make_sys_acct(0));

    for (user_pk, user_usdc_pk, user_ata_pk, nr_pk, nr_bump) in [
        (
            alice_pk,
            alice_usdc_pk,
            alice_mb2_ata,
            alice_mb2_nr,
            alice_mb2_nr_bump,
        ),
        (
            bob_pk,
            bob_usdc_pk,
            bob_mb2_ata,
            bob_mb2_nr,
            bob_mb2_nr_bump,
        ),
    ] {
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: 5_000_000_000,
                max_total_debit_micro: 10_000_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 Mint(mBASIS unwind it4)",
            vec![
                (user_pk, true, true),
                (user_usdc_pk, false, true),
                (user_ata_pk, false, true),
                (nr_pk, false, true),
                (mb2_pk, false, true),
                (mb2_auth_pk, false, true),
                (mb2_mint_pk, false, true),
                (mb2_vault_pk, false, true),
                (pool_pk, false, true),
                (mb2_margin_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        );
    }

    // Alice redeems 50%, then 2x -60% APR triggers 0x83 breaker unwind -> Bob redeems cleanly from vault
    let n85_a2 = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 5_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x85 Alice Partial(unwind it4)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_mb2_ata, false, true),
            (alice_mb2_nr, false, true),
            (mb2_pk, false, true),
            (mb2_auth_pk, false, true),
            (mb2_mint_pk, false, true),
            (mb2_vault_pk, false, true),
            (mb2_margin_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n85_a2],
    );
    let n83_brk = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &ObserveArgs {
            lazer_ed25519_ix: NO_ED25519_IX,
            action: 1,
            _pad: [0; 6],
            funding_apr_bps: -6_000,
        },
        &mut ix_buf,
    );
    mollusk.sysvars.clock.unix_timestamp = t0 + 28_800;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x83 Breaker1(unwind it4)",
        vec![
            (admin_pk, true, false),
            (mb2_pk, false, true),
            (mb2_auth_pk, false, true),
            (global_pk, false, false),
        ],
        &ix_buf[..n83_brk],
    );
    mollusk.sysvars.clock.unix_timestamp = t0 + 2 * 28_800;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x83 Breaker2+Unwind(it4)",
        vec![
            (admin_pk, true, false),
            (mb2_pk, false, true),
            (mb2_auth_pk, false, true),
            (global_pk, false, true),
            (mb2_margin_pk, false, true),
            (mb2_vault_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n83_brk],
    );
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb2_pk)].data).status,
        SERIES_STATUS_BREAKER_UNWOUND
    );

    let bob_mb2_pre = read_spl_amount(&store, bob_usdc_pk);
    let n85_b2 = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 5_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x85 Bob Post-Unwind Redeem(it4)",
        vec![
            (bob_pk, true, true),
            (bob_usdc_pk, false, true),
            (bob_mb2_ata, false, true),
            (bob_mb2_nr, false, true),
            (mb2_pk, false, true),
            (mb2_auth_pk, false, true),
            (mb2_mint_pk, false, true),
            (mb2_vault_pk, false, true),
            (mb2_margin_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n85_b2],
    );
    let bob_mb2_recv = read_spl_amount(&store, bob_usdc_pk) - bob_mb2_pre;
    assert!(bob_mb2_recv > 4_750_000_000);
    let mb2_final = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(mb2_pk)].data);
    assert_eq!(mb2_final.total_shares_minted, 0);
    assert_eq!(mb2_final.reserve_buffer_usdc_micro, 0);
    assert!(read_spl_amount(&store, mb2_vault_pk) >= mb2_final.accrued_spread_usdc_micro);

    // ------------------------------------------------------------------------
    // 2. Fair-Genesis SBF regressions:
    //    - 0x8D(finalize_epoch=0) blocked during P1_CHALLENGE (p1_quorum_met==0) & P2 < p2_end_slot
    //    - 0x8D(finalize_epoch=0xFF) refunds 100% spent USDC of BID_STATUS_CUSTODY_LOCKED receipts
    //    - 0x8E & 0x8F rejected whenever auction.phase != GENESIS_PHASE_SETTLED
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let launch_mint_pk = [0x41u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 10_000_000),
    );

    let auc_id = 105u64;
    let a_le = auc_id.to_le_bytes();
    let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a_le], &STRUCTURED_ID).unwrap();
    let (auc_auth_pk, auc_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a_le], &STRUCTURED_ID).unwrap();
    let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_pk), make_sys_acct(0));
    store.insert(to_pk(auc_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv_pk), make_sys_acct(0));
    store.insert(to_pk(tv_pk), make_sys_acct(0));

    let n88 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_bump,
            auth_bump: auc_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 50_000_000_000, // $50k quorum
            max_bid_usdc_micro: 150_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 0,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it4 auc)",
        vec![
            (admin_pk, true, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (tv_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88],
    );

    let salt_a = [0x61u8; 32];
    let salt_b = [0x62u8; 32];
    let bid_escrow = 10_000_000_000u64;
    let c_a = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 20_000, bid_escrow, &salt_a);
    let c_b = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 20_000, bid_escrow, &salt_b);
    let (br_a_pk, br_a_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br_b_pk, br_b_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));
    store.insert(to_pk(br_b_pk), make_sys_acct(0));

    let alice_bal_start = read_spl_amount(&store, alice_usdc_pk);
    let bob_bal_start = read_spl_amount(&store, bob_usdc_pk);
    for (signer, ata, br_pk, seq, bump, commit) in [
        (alice_pk, alice_usdc_pk, br_a_pk, 0u32, br_a_bump, c_a),
        (bob_pk, bob_usdc_pk, br_b_pk, 1u32, br_b_bump, c_b),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: bump,
                _pad: [0; 3],
                escrow_usdc_micro: bid_escrow,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit(it4 auc)",
            vec![
                (signer, true, true),
                (ata, false, true),
                (auc_pk, false, true),
                (br_pk, false, true),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }

    // 0x8B with $20k < $50k quorum -> p1_quorum_met == 0, phase == GENESIS_PHASE_P1_CHALLENGE
    let l0 = sum_tree_leaf_hash(&alice_pk, 0, 0, bid_escrow, &c_a);
    let l1 = sum_tree_leaf_hash(&bob_pk, 1, 0, bid_escrow, &c_b);
    let root = sum_tree_node_hash(&l0, 1, bid_escrow, &l1, 1, bid_escrow);
    let vrf_slot = 1_200u64;
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_pk,
        vrf_slot,
        &root,
        &[(0, 20_000_000_000)],
        2,
        20_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    let fin = FinalizeP1Args {
        sum_tree_root: root,
        root_total_escrow_micro: 20_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 2,
        ed25519_ix: 0,
        num_nonzero_buckets: 1,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let b_ent = FinalizeP1BucketEntry {
        bucket_idx: 0,
        _pad: [0; 7],
        amount_usdc_micro: 20_000_000_000,
    };
    let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b_ent as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(it4 stealth-starved)",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b + e_sz],
    );
    let auc_p1 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_p1.p1_quorum_met, 0);
    assert_eq!(auc_p1.phase, GENESIS_PHASE_P1_CHALLENGE);

    // At slot == challenge_end_slot (1_250):
    // 0x8D(finalize_epoch=0) MUST FAIL InvalidGenesisPhase (7025) when p1_quorum_met == 0!
    mollusk.sysvars.clock.slot = 1_250;
    let it_sz = core::mem::size_of::<RevealBidItem>();
    let item_a = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 20_000,
        salt: salt_a,
    };
    let item_b = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 20_000,
        salt: salt_b,
    };
    let n8d_ep0 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ep0),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(epoch=0) blocked during P1_CHALLENGE w/ p1_quorum_met=0",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_ep0 + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // 0x8D(finalize_epoch=1) transitions P1_CHALLENGE -> P2_CCA with ZERO P2 lots allocated!
    let n8d_ep1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ep1),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(epoch=1) P1_CHALLENGE -> P2_CCA (0 lots sniped)",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_ep1 + it_sz],
    );
    let auc_p2 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_p2.phase, GENESIS_PHASE_P2_CCA);
    assert_eq!(auc_p2.allocated_supply_lots, 0);

    // During P2_CCA BEFORE p2_end_slot (slot = 1_300 < 1_670), 0x8D(epoch=0) MUST FAIL!
    mollusk.sysvars.clock.slot = 1_300;
    let n8d_ep0_p2 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ep0_p2),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(epoch=0) blocked in P2_CCA < p2_end_slot",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_ep0_p2 + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // At slot == 1_760 (>= p2_reveal_end_slot = 1_760), 0x8D(epoch=0) reveals, locks global P2 clearing,
    // and settles Alice's bid -> CUSTODY_LOCKED (with 50 bps P2 fee deducted)
    mollusk.sysvars.clock.slot = 1_760;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(epoch=0) P2 batch clear >= p2_reveal_end_slot",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_ep0_p2 + it_sz],
    );
    let br_a_cleared = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_a_pk)].data);
    assert_eq!(br_a_cleared.status, BID_STATUS_CUSTODY_LOCKED);
    assert_eq!(br_a_cleared.allocated_lots, 497_512);
    assert_eq!(br_a_cleared.escrow_usdc_micro, 0);

    // Even past vest_end_slot (slot = 3_000), 0x8E and 0x8F MUST FAIL while phase != SETTLED (P2_CCA)!
    mollusk.sysvars.clock.slot = 3_000;
    let alice_tok_pk = [0x44u8; 32];
    store.insert(
        to_pk(alice_tok_pk),
        make_spl_token(launch_mint_pk, alice_pk, 0),
    );
    let n8e_bad = encode_structured_ix(
        StructuredOpcode::EarlySellGenesisAllocation,
        &EarlySellArgs {
            bid_seq: 0,
            _pad: [0; 4],
            lots_to_sell: 100_000,
            min_usdc_out_micro: 0,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8E rejected when phase != SETTLED",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, true),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8e_bad],
        ),
        Err("Custom(7025)".to_string())
    );
    let n8f_bad = encode_structured_ix(
        StructuredOpcode::ClaimVestedGenesisTokens,
        &ClaimGenesisArgs { bid_seq: 0 },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8F rejected when phase == P2_CCA",
            vec![
                (alice_pk, true, false),
                (alice_tok_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, true),
                (tv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8f_bad],
        ),
        Err("Custom(7025)".to_string())
    );

    // Abort unmet auction in 2 batches via 0x8D(finalize_epoch=0xFF):
    // Batch 1 refunds Alice's CUSTODY_LOCKED spent USDC (10B), transitions phase -> ABORTED!
    let n8d_ab = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ab),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFF) Abort Batch 1 (CUSTODY_LOCKED refund)",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_ab + it_sz],
    );
    let auc_ab = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_ab.phase, GENESIS_PHASE_ABORTED);
    assert_eq!(auc_ab.total_cleared_usdc_micro, 0);
    assert_eq!(auc_ab.allocated_supply_lots, 0);
    assert_eq!(
        read_spl_amount(&store, alice_usdc_pk),
        alice_bal_start - 50_000
    );

    // 0x8F & 0x8E MUST FAIL in GENESIS_PHASE_ABORTED as well!
    let n8f_ab = encode_structured_ix(
        StructuredOpcode::ClaimVestedGenesisTokens,
        &ClaimGenesisArgs { bid_seq: 0 },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8F rejected when phase == ABORTED",
            vec![
                (alice_pk, true, false),
                (alice_tok_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, true),
                (tv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8f_ab],
        ),
        Err("Custom(7025)".to_string())
    );
    assert_eq!(read_spl_amount(&store, alice_tok_pk), 0);

    // Batch 2 refunds Bob's unrevealed COMMITTED bid (10B)
    let n8d_ab2 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ab2),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFF) Abort Batch 2 (COMMITTED refund)",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_b_pk, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_ab2 + it_sz],
    );
    assert_eq!(read_spl_amount(&store, bob_usdc_pk), bob_bal_start - 50_000);
    assert_eq!(read_spl_amount(&store, uv_pk), 100_000); // only 2 * $0.05 anti-spam fees remain!
}

#[test]
fn mollusk_stage2_it5_p1_partial_rollover_no_trap_and_p2_unfilled_refunded() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let charlie_pk = [7u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(charlie_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 10_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x35u8; 32];
    let charlie_usdc_pk = [0x38u8; 32];
    let alice_start_bal = 500_000_000_000u64;
    let bob_start_bal = 500_000_000_000u64;
    let charlie_start_bal = 500_000_000_000u64;
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, alice_start_bal),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, bob_start_bal),
    );
    store.insert(
        to_pk(charlie_usdc_pk),
        make_spl_token(usdc_mint_pk, charlie_pk, charlie_start_bal),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 2048];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(it5)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acc);
    }

    mollusk.sysvars.clock.slot = 1_000;
    let launch_mint_pk = [0x41u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 10_000_000),
    );

    let auc_id = 999u64;
    let a_le = auc_id.to_le_bytes();
    let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a_le], &STRUCTURED_ID).unwrap();
    let (auc_auth_pk, auc_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a_le], &STRUCTURED_ID).unwrap();
    let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_pk), make_sys_acct(0));
    store.insert(to_pk(auc_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv_pk), make_sys_acct(0));
    store.insert(to_pk(tv_pk), make_sys_acct(0));

    let n88 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_bump,
            auth_bump: auc_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 6_250_000,
            anchor_floor_price_micro: 10_000,    // $0.01
            organic_quorum_micro: 9_000_000_000, // $9,000
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 0,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it5 probe 2B)",
        vec![
            (admin_pk, true, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (tv_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88],
    );

    // Alice commits $15,000 in P1 (bid_seq=0, max_price_micro=10_000)
    let salt_a = [0x51u8; 32];
    let alice_escrow = 15_000_000_000u64;
    let c_a = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 10_000, alice_escrow, &salt_a);
    let (br_a_pk, br_a_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));
    let n89_a = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: br_a_bump,
            _pad: [0; 3],
            escrow_usdc_micro: alice_escrow,
            bid_commit: c_a,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Alice Commit(it5)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc_pk, false, true),
            (br_a_pk, false, true),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_a],
    );

    // 0x8B Finalize P1: p1_quorum_met == 1, p1_supply_lots == 1_000_000
    let root = sum_tree_leaf_hash(&alice_pk, 0, 0, alice_escrow, &c_a);
    let vrf_slot = 1_200u64;
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_pk,
        vrf_slot,
        &root,
        &[(0, alice_escrow)],
        1,
        alice_escrow,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    let fin = FinalizeP1Args {
        sum_tree_root: root,
        root_total_escrow_micro: alice_escrow,
        vrf_close_slot: vrf_slot,
        root_bid_count: 1,
        ed25519_ix: 0,
        num_nonzero_buckets: 1,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let b_ent = FinalizeP1BucketEntry {
        bucket_idx: 0,
        _pad: [0; 7],
        amount_usdc_micro: alice_escrow,
    };
    let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b_ent as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(it5)",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b + e_sz],
    );
    let auc_p1 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_p1.p1_quorum_met, 1);
    assert_eq!(auc_p1.p1_supply_lots, 1_000_000);

    // At slot = 1_250 (>= challenge_end_slot): 0x8D(finalize_epoch=1) clears 999_900 lots for Alice
    // and IMMEDIATELY refunds her $5,001 (5_001_000_000) unspent remainder!
    mollusk.sysvars.clock.slot = 1_250;
    let it_sz = core::mem::size_of::<RevealBidItem>();
    let item_a = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 10_000,
        salt: salt_a,
    };
    let n8d_p1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p1),
            it_sz,
        );
    }
    let alice_pre_p1_clear = read_spl_amount(&store, alice_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(epoch=1) Alice P1 partial clear + direct refund",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_p1 + it_sz],
    );
    assert_eq!(
        read_spl_amount(&store, alice_usdc_pk) - alice_pre_p1_clear,
        5_001_000_000
    );
    assert_eq!(
        read_spl_amount(&store, alice_usdc_pk),
        alice_start_bal - 9_999_000_000 - 50_000
    );
    let br_alice_post_p1 = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_a_pk)].data);
    assert_eq!(br_alice_post_p1.status, BID_STATUS_CUSTODY_LOCKED);
    assert_eq!(br_alice_post_p1.phase_filled, BID_PHASE_1);
    assert_eq!(br_alice_post_p1.allocated_lots, 999_900);
    assert_eq!(br_alice_post_p1.escrow_usdc_micro, 0);
    assert_eq!(br_alice_post_p1.refund_usdc_micro, 5_001_000_000);
    let auc_p2 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_p2.phase, GENESIS_PHASE_P2_CCA);
    assert_eq!(auc_p2.p2_epoch_demand_usdc, [0u64; 20]);

    // P2: Bob commits $20,000 @ $0.01 (fills 2,000,000 lots), Charlie commits $1,000 below floor ($0.005 -> 0 lots)
    let salt_b = [0x52u8; 32];
    let bob_escrow = 20_000_000_000u64;
    let c_b = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 10_000, bob_escrow, &salt_b);
    let (br_b_pk, br_b_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_b_pk), make_sys_acct(0));

    let salt_c = [0x53u8; 32];
    let charlie_escrow = 1_000_000_000u64;
    let c_c = compute_bid_commit_hash(&auc_pk, &charlie_pk, 2, 5_000, charlie_escrow, &salt_c);
    let (br_c_pk, br_c_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_c_pk), make_sys_acct(0));

    for (signer, ata, br_pk, seq, bump, escrow, commit) in [
        (
            bob_pk,
            bob_usdc_pk,
            br_b_pk,
            1u32,
            br_b_bump,
            bob_escrow,
            c_b,
        ),
        (
            charlie_pk,
            charlie_usdc_pk,
            br_c_pk,
            2u32,
            br_c_bump,
            charlie_escrow,
            c_c,
        ),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: bump,
                _pad: [0; 3],
                escrow_usdc_micro: escrow,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 P2 Commit(it5)",
            vec![
                (signer, true, true),
                (ata, false, true),
                (auc_pk, false, true),
                (br_pk, false, true),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }

    // Settle via 0x8D(finalize_epoch=2) at slot = 1_700 (>= p2_end_slot = 1_670)
    mollusk.sysvars.clock.slot = 1_700;
    let item_b = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 10_000,
        salt: salt_b,
    };
    let item_c = RevealBidItem {
        bid_seq: 2,
        _pad: [0; 4],
        max_price_micro: 5_000,
        salt: salt_c,
    };
    let n8d_p2 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 2,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p2),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &item_c as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p2 + it_sz),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(epoch=2) Settle Bob + Refund 0-lot Charlie",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_b_pk, false, true),
            (bob_usdc_pk, false, true),
            (br_c_pk, false, true),
            (charlie_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_p2 + 2 * it_sz],
    );

    let br_bob = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_b_pk)].data);
    assert_eq!(br_bob.status, BID_STATUS_CUSTODY_LOCKED);
    assert_eq!(br_bob.phase_filled, BID_PHASE_2);
    assert_eq!(br_bob.allocated_lots, 1_990_049);
    assert_eq!(br_bob.escrow_usdc_micro, 0);

    // 0-lot unfilled P2 bid MUST transition cleanly to BID_STATUS_REFUNDED with full escrow refund
    let br_charlie = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_c_pk)].data);
    assert_eq!(br_charlie.status, BID_STATUS_REFUNDED);
    assert_eq!(br_charlie.allocated_lots, 0);
    assert_eq!(br_charlie.escrow_usdc_micro, 0);
    assert_eq!(br_charlie.refund_usdc_micro, charlie_escrow);
    assert_eq!(
        read_spl_amount(&store, charlie_usdc_pk),
        charlie_start_bal - 50_000
    );

    // After vest_end_slot (slot = 3_000), Alice claims her 999_900 vested tokens via 0x8F
    mollusk.sysvars.clock.slot = 3_000;
    let alice_tok_pk = [0x44u8; 32];
    store.insert(
        to_pk(alice_tok_pk),
        make_spl_token(launch_mint_pk, alice_pk, 0),
    );
    let n8f = encode_structured_ix(
        StructuredOpcode::ClaimVestedGenesisTokens,
        &ClaimGenesisArgs { bid_seq: 0 },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8F Alice Claim Vested(it5)",
        vec![
            (alice_pk, true, false),
            (alice_tok_pk, false, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (br_a_pk, false, true),
            (tv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8f],
    );
    assert_eq!(read_spl_amount(&store, alice_tok_pk), 999_900);

    let auc_final = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    let br_alice_final = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_a_pk)].data);
    assert_eq!(auc_final.phase, GENESIS_PHASE_SETTLED);
    assert_eq!(br_alice_final.status, BID_STATUS_CLAIMED);
    assert_eq!(br_alice_final.escrow_usdc_micro, 0);
    assert_eq!(br_alice_final.refund_usdc_micro, 5_001_000_000);

    // Zero trapped USDC: usdc_vault balance MUST equal pol_usdc_micro + treasury_usdc_micro!
    let uv_bal = read_spl_amount(&store, uv_pk);
    assert_eq!(uv_bal, auc_final.pol_usdc_micro + auc_final.treasury_usdc_micro);
    assert_eq!(uv_bal, 29_999_142_450);
}

#[test]
fn mollusk_stage2_it6_genesis_reveal_window_unrevealed_dispose_and_8c_boundary() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let charlie_pk = [7u8; 32];
    let dave_pk = [8u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(charlie_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(dave_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 20_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x35u8; 32];
    let charlie_usdc_pk = [0x38u8; 32];
    let dave_usdc_pk = [0x39u8; 32];
    let creator_start_bal = 500_000_000_000u64;
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, creator_start_bal),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(charlie_usdc_pk),
        make_spl_token(usdc_mint_pk, charlie_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(dave_usdc_pk),
        make_spl_token(usdc_mint_pk, dave_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 2048];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(it6)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acc);
    }

    mollusk.sysvars.clock.slot = 1_000;
    let launch_mint_pk = [0x41u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 20_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    // ========================================================================
    // Auction 1 (auc_id = 1006): Reveal window, 0x89 cutoff, 0x8C(0/1) safety,
    // 0x8A & 0x8D(0xFE) post-SETTLED unrevealed disposition, 0x90 ClaimTeeBond
    // ========================================================================
    let auc_id = 1_006u64;
    let a_le = auc_id.to_le_bytes();
    let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a_le], &STRUCTURED_ID).unwrap();
    let (auc_auth_pk, auc_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a_le], &STRUCTURED_ID).unwrap();
    let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_pk), make_sys_acct(0));
    store.insert(to_pk(auc_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv_pk), make_sys_acct(0));
    store.insert(to_pk(tv_pk), make_sys_acct(0));

    let tee_bond = 10_000_000_000u64;
    let n88 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_bump,
            auth_bump: auc_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 6_250_000,
            anchor_floor_price_micro: 10_000,
            organic_quorum_micro: 9_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: tee_bond,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it6 auc1)",
        vec![
            (admin_pk, true, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (tv_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88],
    );
    let auc_init = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_init.p2_end_slot, 1_720);
    assert_eq!(auc_init.p2_reveal_end_slot, 1_830);
    assert_eq!(auc_init.tee_bond_micro, tee_bond);

    // 0x90 ClaimTeeBond MUST fail before terminal phase (Custom(7025))
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x90 early reject",
            vec![
                (admin_pk, true, false),
                (creator_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        ),
        Err("Custom(7025)".to_string())
    );

    // P1 commits: Alice (seq=0, $15k) and Dave (seq=1, $5k, will stay unrevealed)
    let salt_a = [0x61u8; 32];
    let alice_escrow = 15_000_000_000u64;
    let c_a = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 10_000, alice_escrow, &salt_a);
    let (br_a_pk, br_a_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));

    let salt_d = [0x64u8; 32];
    let dave_escrow = 5_000_000_000u64;
    let c_d = compute_bid_commit_hash(&auc_pk, &dave_pk, 1, 10_000, dave_escrow, &salt_d);
    let (br_d_pk, br_d_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &dave_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_d_pk), make_sys_acct(0));

    for (signer, ata, br_pk, seq, bump, escrow, commit) in [
        (
            alice_pk,
            alice_usdc_pk,
            br_a_pk,
            0u32,
            br_a_bump,
            alice_escrow,
            c_a,
        ),
        (
            dave_pk,
            dave_usdc_pk,
            br_d_pk,
            1u32,
            br_d_bump,
            dave_escrow,
            c_d,
        ),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: bump,
                _pad: [0; 3],
                escrow_usdc_micro: escrow,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 P1 Commit(it6)",
            vec![
                (signer, true, true),
                (ata, false, true),
                (auc_pk, false, true),
                (br_pk, false, true),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }

    // 0x8B FinalizeP1 with honest Sum-Tree over Alice + Dave
    let leaf0 = sum_tree_leaf_hash(&alice_pk, 0, 0, alice_escrow, &c_a);
    let leaf1 = sum_tree_leaf_hash(&dave_pk, 1, 0, dave_escrow, &c_d);
    let root = sum_tree_node_hash(&leaf0, 1, alice_escrow, &leaf1, 1, dave_escrow);
    let vrf_slot = 1_200u64;
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_pk,
        vrf_slot,
        &root,
        &[(0, alice_escrow + dave_escrow)],
        2,
        alice_escrow + dave_escrow,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    let fin = FinalizeP1Args {
        sum_tree_root: root,
        root_total_escrow_micro: alice_escrow + dave_escrow,
        vrf_close_slot: vrf_slot,
        root_bid_count: 2,
        ed25519_ix: 0,
        num_nonzero_buckets: 1,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let b_ent = FinalizeP1BucketEntry {
        bucket_idx: 0,
        _pad: [0; 7],
        amount_usdc_micro: alice_escrow + dave_escrow,
    };
    let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b_ent as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(it6)",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b + e_sz],
    );

    // At slot = 1_240 (< challenge_end_slot = 1_250):
    // 1. 0x8D(0) MUST FAIL InvalidGenesisPhase (7025) due to challenge-window gate!
    // 2. 0x8C(mode == 1) against Alice with the honest leaf MUST FAIL (InvalidMerkleChallenge = 7031)!
    mollusk.sysvars.clock.slot = 1_240;
    let it_sz = core::mem::size_of::<RevealBidItem>();
    let item_a = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 10_000,
        salt: salt_a,
    };
    let n8d_p1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p1),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0) P1 clear Alice blocked < challenge_end_slot",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_p1 + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    let chal_m1 = ChallengeTeeArgs {
        bid_seq: 0,
        claimed_bucket_idx: 0,
        proof_depth: 1,
        mode: 1,
        claimed_leaf_count: 1,
        claimed_escrow_micro: alice_escrow,
        leaf_index: 0,
        _pad2: 0,
    };
    let sib1 = SumTreeSibling {
        hash: leaf1,
        count: 1,
        _pad: 0,
        sum_usdc_micro: dave_escrow,
    };
    let n8c_m1 = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &chal_m1,
        &mut ix_buf,
    );
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_m1),
            sib_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C(mode=1) honest receipt safe",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_m1 + sib_sz],
        ),
        Err("Custom(7031)".to_string())
    );

    // At slot == 1_250 == challenge_end_slot:
    // 1. 0x8C(mode=0) at 1_250 before 0x8D(1) returns ChallengeWindowExpired (7030).
    // 2. 0x8D(1, item_count = 1) clears Alice at locked P1 price and transitions cleanly to P2_CCA.
    // 3. Bob commits in P2 at slot 1_250, and 0x8C(mode=0) MUST fail InvalidGenesisPhase (7025)
    //    without false TEE slashing!
    mollusk.sysvars.clock.slot = 1_250;
    let chal_m0 = ChallengeTeeArgs {
        bid_seq: 0,
        claimed_bucket_idx: 0,
        proof_depth: 0,
        mode: 0,
        claimed_leaf_count: 1,
        claimed_escrow_micro: 0,
        leaf_index: 0,
        _pad2: 0,
    };
    let n8c_m0 = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &chal_m0,
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C(mode=0) @ challenge_end_slot expired",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_m0],
        ),
        Err("Custom(7030)".to_string())
    );

    // [Test 3 / P1]: At challenge_end_slot (1_250) while P1 bids remain unrevealed,
    // permissionless `0x8D(item_count = 0, finalize_epoch = 1)` and premature `0x8D(1, Alice, finalize_epoch = 1)`
    // MUST FAIL InvalidGenesisPhase (7025) until P1 reveal window closes (`slot = 1_300`).
    let n8d_e1_zero = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0, finalize=1) blocked @ challenge_end_slot",
            vec![
                (charlie_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_e1_zero],
        ),
        Err("Custom(7025)".to_string())
    );
    let n8d_e1_alice = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_e1_alice),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(1, Alice, finalize=1) blocked while Dave unrevealed",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_e1_alice + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data).phase,
        GENESIS_PHASE_P1_CHALLENGE
    );

    // Advance past P1 reveal end slot (`1_250 + 50 = 1_300`), clear Alice and transition to P2_CCA.
    mollusk.sysvars.clock.slot = 1_300;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(1, Alice) -> P2_CCA",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_e1_alice + it_sz],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data).phase,
        GENESIS_PHASE_P2_CCA
    );
    // Unrevealed P1 bid (Dave seq=1) CANNOT bleed into P2 histogram/reveal via finalize_epoch = 4!
    let item_d = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 10_000,
        salt: salt_d,
    };
    let n8d_dave_bleed = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 4,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_d as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_dave_bleed),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(4, Dave unrevealed P1) blocked in P2_CCA",
            vec![
                (dave_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_d_pk, false, true),
                (dave_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_dave_bleed + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // Bob commits $20,000 in P2 at slot 1_250 (seq=2)
    let salt_b = [0x62u8; 32];
    let bob_escrow = 20_000_000_000u64;
    let c_b = compute_bid_commit_hash(&auc_pk, &bob_pk, 2, 10_000, bob_escrow, &salt_b);
    let (br_b_pk, br_b_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_b_pk), make_sys_acct(0));
    let n89_b = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 2,
            receipt_bump: br_b_bump,
            _pad: [0; 3],
            escrow_usdc_micro: bob_escrow,
            bid_commit: c_b,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Bob P2 Commit @ 1_250",
        vec![
            (bob_pk, true, true),
            (bob_usdc_pk, false, true),
            (auc_pk, false, true),
            (br_b_pk, false, true),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_b],
    );

    // Same-slot 0x8C(mode=0) after P2 0x89 commit MUST FAIL without slashing TEE!
    let n8c_m0_p2 = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &chal_m0,
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C(mode=0) same-slot P2 false slash blocked",
            vec![
                (charlie_pk, true, false),
                (charlie_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_a_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_m0_p2],
        ),
        Err("Custom(7025)".to_string())
    );
    let auc_post_8c = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_post_8c.phase, GENESIS_PHASE_P2_CCA);
    assert_eq!(auc_post_8c.tee_slashed, 0);
    assert_eq!(auc_post_8c.tee_bond_micro, tee_bond);

    // Charlie commits $4,000 in P2 at slot 1_310 (seq=3, will stay unrevealed)
    mollusk.sysvars.clock.slot = 1_310;
    let salt_c = [0x63u8; 32];
    let charlie_escrow = 4_000_000_000u64;
    let c_c = compute_bid_commit_hash(&auc_pk, &charlie_pk, 3, 10_000, charlie_escrow, &salt_c);
    let (br_c_pk, br_c_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &3u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_c_pk), make_sys_acct(0));
    let n89_c = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 3,
            receipt_bump: br_c_bump,
            _pad: [0; 3],
            escrow_usdc_micro: charlie_escrow,
            bid_commit: c_c,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Charlie P2 Commit",
        vec![
            (charlie_pk, true, true),
            (charlie_usdc_pk, false, true),
            (auc_pk, false, true),
            (br_c_pk, false, true),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_c],
    );

    // (a) At slot == p2_end_slot (1_650), late 0x89 CommitGenesisBid MUST FAIL (Custom(7025))
    mollusk.sysvars.clock.slot = 1_650;
    let (br_late_pk, br_late_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &4u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_late_pk), make_sys_acct(0));
    let n89_late = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 4,
            receipt_bump: br_late_bump,
            _pad: [0; 3],
            escrow_usdc_micro: 1_000_000_000,
            bid_commit: [0x99u8; 32],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 rejected @ p2_end_slot",
            vec![
                (charlie_pk, true, true),
                (charlie_usdc_pk, false, true),
                (auc_pk, false, true),
                (br_late_pk, false, true),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89_late],
        ),
        Err("Custom(7025)".to_string())
    );

    // (b) At slot == 1_650, attacker calling 0x8D(2) with Bob (while Dave & Charlie remain
    //     unrevealed during [p2_end_slot, p2_reveal_end_slot)) MUST FAIL (Custom(7025))!
    //     Meanwhile 0x8D(0) succeeds and records Bob's reveal (BID_STATUS_REVEALED) into the global histogram.
    let item_b = RevealBidItem {
        bid_seq: 2,
        _pad: [0; 4],
        max_price_micro: 10_000,
        salt: salt_b,
    };
    let n8d_early_settle = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_early_settle),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(2) early-settle rejected while bids unrevealed",
            vec![
                (bob_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_b_pk, false, true),
                (bob_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_early_settle + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    let n8d_p2_clear = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p2_clear),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0) reveal Bob in reveal window",
        vec![
            (bob_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_b_pk, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_p2_clear + it_sz],
    );
    let auc_mid = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_mid.phase, GENESIS_PHASE_P2_CCA);
    assert_eq!(auc_mid.revealed_count, 2);
    assert_eq!(auc_mid.unrevealed_committed_count(), 2);
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_b_pk)].data).status,
        BID_STATUS_REVEALED
    );

    // (d) At slot == 1_760 == p2_reveal_end_slot: 0x8D(2) settles revealed Bob & enters SETTLED!
    mollusk.sysvars.clock.slot = 1_760;
    let n8d_settle_bob = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_settle_bob),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(2, Bob) settle @ reveal_end_slot",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_b_pk, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_settle_bob + it_sz],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data).phase,
        GENESIS_PHASE_SETTLED
    );

    // Dave (P1 unrevealed BID_STATUS_COMMITTED) cancels via 0x8A post-SETTLED (90% refund, 10% POL)
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_d_pk)].data).status,
        BID_STATUS_COMMITTED
    );
    let dave_pre = read_spl_amount(&store, dave_usdc_pk);
    let n8a_dave = encode_structured_ix(
        StructuredOpcode::CancelGenesisBid,
        &CancelBidArgs { bid_seq: 1 },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8A Dave post-SETTLED unrevealed refund",
        vec![
            (dave_pk, true, true),
            (dave_usdc_pk, false, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (br_d_pk, false, true),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8a_dave],
    );
    assert_eq!(
        read_spl_amount(&store, dave_usdc_pk) - dave_pre,
        4_500_000_000
    );
    let br_dave = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_d_pk)].data);
    assert_eq!(br_dave.status, BID_STATUS_REFUNDED);
    assert_eq!(br_dave.escrow_usdc_micro, 0);
    // Double 0x8A rejected
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8A Dave double-refund rejected",
            vec![
                (dave_pk, true, true),
                (dave_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (br_d_pk, false, true),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8a_dave],
        ),
        Err("Custom(7025)".to_string())
    );

    // Charlie (P2 unrevealed BID_STATUS_COMMITTED) disposed via 0x8D(0xFE) permissionless batch
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_c_pk)].data).status,
        BID_STATUS_COMMITTED
    );
    let charlie_pre = read_spl_amount(&store, charlie_usdc_pk);
    let item_c_disp = RevealBidItem {
        bid_seq: 3,
        _pad: [0; 4],
        max_price_micro: 0,
        salt: [0; 32],
    };
    let n8d_fe = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0xFE,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_c_disp as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_fe),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFE) Charlie post-SETTLED dispose",
        vec![
            (admin_pk, true, false),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_c_pk, false, true),
            (charlie_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_fe + it_sz],
    );
    assert_eq!(
        read_spl_amount(&store, charlie_usdc_pk) - charlie_pre,
        3_600_000_000
    );
    let br_charlie = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_c_pk)].data);
    assert_eq!(br_charlie.status, BID_STATUS_REFUNDED);
    assert_eq!(br_charlie.escrow_usdc_micro, 0);
    // Double 0x8D(0xFE) rejected
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0xFE) Charlie double-dispose rejected",
            vec![
                (admin_pk, true, false),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_c_pk, false, true),
                (charlie_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_fe + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // (f-1) 0x90 ClaimTeeBond: non-creator rejected, creator succeeds, double-claim rejected,
    //       and usdc_vault == pol_usdc_micro (untracked == 0)!
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x90 non-creator rejected",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        ),
        Err("Custom(7005)".to_string())
    );
    let creator_pre_90 = read_spl_amount(&store, creator_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 ClaimTeeBond SETTLED",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc_pk, false, true),
            (auc_auth_pk, false, false),
            (uv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, creator_usdc_pk) - creator_pre_90,
        tee_bond
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x90 double-claim rejected",
            vec![
                (admin_pk, true, false),
                (creator_usdc_pk, false, true),
                (auc_pk, false, true),
                (auc_auth_pk, false, false),
                (uv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        ),
        Err("Custom(7022)".to_string())
    );
    let auc_final = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
    assert_eq!(auc_final.tee_bond_micro, 0);
    assert_eq!(auc_final.unrevealed_committed_count(), 0);
    assert_eq!(
        read_spl_amount(&store, uv_pk),
        auc_final.pol_usdc_micro + auc_final.treasury_usdc_micro
    );

    // ========================================================================
    // Auction 2 (auc_id = 1007): 0x8D(0xFF) rejected @ p2_end_slot while
    // unrevealed bids exist, succeeds @ p2_reveal_end_slot, 0x90 works on ABORTED
    // ========================================================================
    mollusk.sysvars.clock.slot = 1_000;
    let auc2_id = 1_007u64;
    let a2_le = auc2_id.to_le_bytes();
    let (auc2_pk, auc2_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a2_le], &STRUCTURED_ID).unwrap();
    let (auc2_auth_pk, auc2_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a2_le], &STRUCTURED_ID).unwrap();
    let (uv2_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    let (tv2_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc2_pk), make_sys_acct(0));
    store.insert(to_pk(auc2_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv2_pk), make_sys_acct(0));
    store.insert(to_pk(tv2_pk), make_sys_acct(0));

    let n88_2 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc2_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc2_bump,
            auth_bump: auc2_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 10_000,
            organic_quorum_micro: 50_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: tee_bond,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it6 auc2)",
        vec![
            (admin_pk, true, true),
            (auc2_pk, false, true),
            (auc2_auth_pk, false, false),
            (uv2_pk, false, true),
            (tv2_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_2],
    );
    let (br2_pk, br2_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc2_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br2_pk), make_sys_acct(0));
    let n89_2 = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: br2_bump,
            _pad: [0; 3],
            escrow_usdc_micro: 5_000_000_000,
            bid_commit: [0x77u8; 32],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit(it6 auc2)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc2_pk, false, true),
            (br2_pk, false, true),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_2],
    );

    // (c) [P1-2] 0x8D(0xFF) MUST FAIL in GENESIS_PHASE_P1_OPEN even past p2_reveal_end_slot!
    mollusk.sysvars.clock.slot = 1_830;
    let ab_item = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 0,
        salt: [0; 32],
    };
    let n8d_ff = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &ab_item as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ff),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0xFF) rejected in P1_OPEN",
            vec![
                (admin_pk, true, false),
                (auc2_pk, false, true),
                (auc2_auth_pk, false, false),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br2_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_ff + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // Honest TEE closes P1 via 0x8B at slot = 1_200 -> challenge_end = 1_250, p2_end = 1_650, p2_reveal_end = 1_760
    let leaf2_honest = sum_tree_leaf_hash(&alice_pk, 0, 0, 5_000_000_000, &[0x77u8; 32]);
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc2_pk,
        vrf_slot,
        &leaf2_honest,
        &[(0, 5_000_000_000)],
        1,
        5_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_2 = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: leaf2_honest,
            root_total_escrow_micro: 5_000_000_000,
            vrf_close_slot: vrf_slot,
            root_bid_count: 1,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    let b2_ent = FinalizeP1BucketEntry {
        bucket_idx: 0,
        _pad: [0; 7],
        amount_usdc_micro: 5_000_000_000,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b2_ent as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_2),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(it6 auc2)",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b_2 + e_sz],
    );

    // Re-encode 0x8D(0xFF) after 0x8B overwrote ix_buf
    let n8d_ff = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &ab_item as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ff),
            it_sz,
        );
    }
    // 0x8D(0xFF) MUST FAIL at p2_end_slot (1_650) while unrevealed committed bids remain
    mollusk.sysvars.clock.slot = 1_650;
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0xFF) rejected @ p2_end_slot while unrevealed",
            vec![
                (admin_pk, true, false),
                (auc2_pk, false, true),
                (auc2_auth_pk, false, false),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br2_pk, false, true),
                (alice_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_ff + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // At p2_reveal_end_slot (1_760), 0x8D(0xFF) aborts cleanly and 0x90 reclaims TEE bond + sweeps aborted POL!
    mollusk.sysvars.clock.slot = 1_760;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFF) abort @ reveal_end_slot",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (auc2_auth_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br2_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_ff + it_sz],
    );
    // Creator 0x90 WITHOUT [global_config, insurance_vault] gets ONLY tee_bond (0 aborted POL!)
    let creator_pre_90_ab = read_spl_amount(&store, creator_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 ClaimTeeBond (no aborted POL to creator)",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc2_pk, false, true),
            (auc2_auth_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, creator_usdc_pk) - creator_pre_90_ab,
        tee_bond
    );
    let auc2_mid = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data);
    assert_eq!(auc2_mid.pol_usdc_micro, 50_000);
    assert_eq!(read_spl_amount(&store, uv2_pk), 50_000);

    // Permissionless non-creator sweeps 100% of aborted pol_usdc_micro -> protocol insurance_vault!
    let ins_pre_auc2 = read_spl_amount(&store, ins_vault_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 permissionless Aborted POL Sweep -> insurance_vault",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (auc2_pk, false, true),
            (auc2_auth_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (global_pk, false, false),
            (ins_vault_pk, false, true),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(read_spl_amount(&store, ins_vault_pk) - ins_pre_auc2, 50_000);
    let auc2_final = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data);
    assert_eq!(auc2_final.phase, GENESIS_PHASE_ABORTED);
    assert_eq!(auc2_final.tee_bond_micro, 0);
    assert_eq!(auc2_final.pol_usdc_micro, 0);
    assert_eq!(auc2_final.total_escrowed_usdc_micro, 0);
    assert_eq!(read_spl_amount(&store, uv2_pk), 0);

    // ========================================================================
    // Auction 3 (auc_id = 1008): Slashed TEE (tee_slashed == 1) rejects 0x90
    // ========================================================================
    mollusk.sysvars.clock.slot = 1_000;
    let auc3_id = 1_008u64;
    let a3_le = auc3_id.to_le_bytes();
    let (auc3_pk, auc3_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a3_le], &STRUCTURED_ID).unwrap();
    let (auc3_auth_pk, auc3_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a3_le], &STRUCTURED_ID).unwrap();
    let (uv3_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a3_le], &STRUCTURED_ID).unwrap();
    let (tv3_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a3_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc3_pk), make_sys_acct(0));
    store.insert(to_pk(auc3_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv3_pk), make_sys_acct(0));
    store.insert(to_pk(tv3_pk), make_sys_acct(0));

    let n88_3 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc3_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc3_bump,
            auth_bump: auc3_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 10_000,
            organic_quorum_micro: 5_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: tee_bond,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it6 auc3)",
        vec![
            (admin_pk, true, true),
            (auc3_pk, false, true),
            (auc3_auth_pk, false, false),
            (uv3_pk, false, true),
            (tv3_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_3],
    );
    let salt3 = [0x88u8; 32];
    let esc3 = 10_000_000_000u64;
    let c3 = compute_bid_commit_hash(&auc3_pk, &alice_pk, 0, 10_000, esc3, &salt3);
    let (br3_pk, br3_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc3_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br3_pk), make_sys_acct(0));
    let n89_3 = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: br3_bump,
            _pad: [0; 3],
            escrow_usdc_micro: esc3,
            bid_commit: c3,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit(it6 auc3)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc3_pk, false, true),
            (br3_pk, false, true),
            (uv3_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_3],
    );

    // Fraudulent 0x8B reporting tampered leaf commit ([0x55; 32] != c3) with matching sum & count
    // -> 0x8C(mode=1, proof_depth=0) at slot = 1_210 (< 1_250) proves tamper & slashes TEE
    let tampered_commit3 = [0x55u8; 32];
    let fake_root3 = sum_tree_leaf_hash(&alice_pk, 0, 0, esc3, &tampered_commit3);
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc3_pk,
        vrf_slot,
        &fake_root3,
        &[(0, esc3)],
        1,
        esc3,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    let n8b_3 = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: fake_root3,
            root_total_escrow_micro: esc3,
            vrf_close_slot: vrf_slot,
            root_bid_count: 1,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    let b3_ent = FinalizeP1BucketEntry {
        bucket_idx: 0,
        _pad: [0; 7],
        amount_usdc_micro: esc3,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b3_ent as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_3),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B fraudulent(it6 auc3)",
        vec![
            (admin_pk, true, false),
            (auc3_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b_3 + e_sz],
    );

    mollusk.sysvars.clock.slot = 1_210;
    let chal_m1_3 = ChallengeTeeArgs {
        bid_seq: 0,
        claimed_bucket_idx: 0,
        proof_depth: 0,
        mode: 1,
        claimed_leaf_count: 1,
        claimed_escrow_micro: esc3,
        leaf_index: 0,
        _pad2: 0,
    };
    let n8c_3 = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &chal_m1_3,
        &mut ix_buf,
    );
    ix_buf[n8c_3..n8c_3 + 32].copy_from_slice(&tampered_commit3);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8C(mode=1) slash(it6 auc3)",
        vec![
            (bob_pk, true, false),
            (bob_usdc_pk, false, true),
            (auc3_pk, false, true),
            (auc3_auth_pk, false, false),
            (br3_pk, false, false),
            (uv3_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8c_3 + 32],
    );

    mollusk.sysvars.clock.slot = 1_770;
    let item3 = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 10_000,
        salt: salt3,
    };
    let n8d_3 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item3 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_3),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(2) settle slashed auc3",
        vec![
            (admin_pk, true, false),
            (auc3_pk, false, true),
            (auc3_auth_pk, false, false),
            (uv3_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br3_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_3 + it_sz],
    );

    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x90 rejected when tee_slashed == 1",
            vec![
                (admin_pk, true, false),
                (creator_usdc_pk, false, true),
                (auc3_pk, false, true),
                (auc3_auth_pk, false, false),
                (uv3_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        ),
        Err("Custom(7032)".to_string())
    );
    let auc3_final = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc3_pk)].data);
    assert_eq!(auc3_final.tee_slashed, 1);
    assert_eq!(auc3_final.tee_bond_micro, 0);
    assert_eq!(
        read_spl_amount(&store, uv3_pk),
        auc3_final.pol_usdc_micro + auc3_final.treasury_usdc_micro
    );
}

#[test]
fn mollusk_stage2_it7_genesis_0xff_empty_zero_bid_and_all_cancelled() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let launch_mint_pk = [0x41u8; 32];
    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();

    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 20_000_000_000_000),
    );
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 20_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let tee_bond = 10_000_000_000u64;
    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(it7)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];
    {
        let mut g_acct = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acct.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acct);
    }

    // ========================================================================
    // Case A: 0-bid unmet auction (tee_bond_micro = 10_000_000_000)
    // ========================================================================
    mollusk.sysvars.clock.slot = 1_000;
    let auc_a_id = 1_009u64;
    let a_le = auc_a_id.to_le_bytes();
    let (auc_a_pk, auc_a_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a_le], &STRUCTURED_ID).unwrap();
    let (auc_a_auth_pk, auc_a_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a_le], &STRUCTURED_ID).unwrap();
    let (uv_a_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    let (tv_a_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_a_pk), make_sys_acct(0));
    store.insert(to_pk(auc_a_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv_a_pk), make_sys_acct(0));
    store.insert(to_pk(tv_a_pk), make_sys_acct(0));

    let n88_a = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc_a_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_a_bump,
            auth_bump: auc_a_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 10_000,
            organic_quorum_micro: 50_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: tee_bond,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it7 case A 0-bid)",
        vec![
            (admin_pk, true, true),
            (auc_a_pk, false, true),
            (auc_a_auth_pk, false, false),
            (uv_a_pk, false, true),
            (tv_a_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_a],
    );

    // 0x8D(0, item_count=0) and 0x8D(0xFE, item_count=0) MUST still reject item_count == 0
    mollusk.sysvars.clock.slot = 1_720;
    let n8d_0_empty = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 0,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0, item_count=0) rejected",
            vec![
                (admin_pk, true, false),
                (auc_a_pk, false, true),
                (auc_a_auth_pk, false, false),
                (uv_a_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_0_empty],
        ),
        Err("Custom(7011)".to_string())
    );
    let n8d_fe_empty = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 0xFE,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0xFE, item_count=0) rejected",
            vec![
                (admin_pk, true, false),
                (auc_a_pk, false, true),
                (auc_a_auth_pk, false, false),
                (uv_a_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_fe_empty],
        ),
        Err("Custom(7011)".to_string())
    );

    // [P1-2] 0x8D(0xFF, item_count=0) MUST fail in GENESIS_PHASE_P1_OPEN (cannot bypass offline TEE slash!)
    mollusk.sysvars.clock.slot = 1_720;
    let n8d_ff_empty = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0xFF, item_count=0) in P1_OPEN rejected",
            vec![
                (admin_pk, true, false),
                (auc_a_pk, false, true),
                (auc_a_auth_pk, false, false),
                (uv_a_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_ff_empty],
        ),
        Err("Custom(7025)".to_string())
    );

    // Honest TEE closes 0-bid P1 via 0x8B at slot = 1_200 -> challenge_end = 1_250, p2_end = 1_650
    let vrf_slot = 1_200u64;
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_a_pk,
        vrf_slot,
        &[0u8; 32],
        &[],
        0,
        0,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_a = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: [0u8; 32],
            root_total_escrow_micro: 0,
            vrf_close_slot: vrf_slot,
            root_bid_count: 0,
            ed25519_ix: 0,
            num_nonzero_buckets: 0,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(it7 case A 0-bid)",
        vec![
            (admin_pk, true, false),
            (auc_a_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b_a],
    );

    // Pre-p2_end_slot (1_649) empty 0x8D(0xFF) rejected (InvalidGenesisPhase = 7025)
    mollusk.sysvars.clock.slot = 1_649;
    let n8d_ff_empty = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0xFF, item_count=0) before p2_end_slot rejected",
            vec![
                (admin_pk, true, false),
                (auc_a_pk, false, true),
                (auc_a_auth_pk, false, false),
                (uv_a_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_ff_empty],
        ),
        Err("Custom(7025)".to_string())
    );

    // At slot == p2_end_slot (1_650): 0x8D(0xFF, item_count=0) transitions to ABORTED
    mollusk.sysvars.clock.slot = 1_650;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFF, item_count=0) abort 0-bid",
        vec![
            (admin_pk, true, false),
            (auc_a_pk, false, true),
            (auc_a_auth_pk, false, false),
            (uv_a_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8d_ff_empty],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a_pk)].data).phase,
        GENESIS_PHASE_ABORTED
    );

    // Repeat empty 0x8D(0xFF) on already-ABORTED auction is rejected (InvalidLegCount = 7011)
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "repeat empty 0x8D(0xFF) rejected",
            vec![
                (admin_pk, true, false),
                (auc_a_pk, false, true),
                (auc_a_auth_pk, false, false),
                (uv_a_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_ff_empty],
        ),
        Err("Custom(7011)".to_string())
    );

    let creator_pre_a = read_spl_amount(&store, creator_usdc_pk);
    let creator_tok_pre_a = read_spl_amount(&store, creator_tok_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 ClaimTeeBond + ReclaimTokens Case A",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc_a_pk, false, true),
            (auc_a_auth_pk, false, false),
            (uv_a_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (tv_a_pk, false, true),
            (creator_tok_pk, false, true),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, creator_usdc_pk) - creator_pre_a,
        tee_bond
    );
    assert_eq!(
        read_spl_amount(&store, creator_tok_pk) - creator_tok_pre_a,
        1_000_000
    );
    assert_eq!(read_spl_amount(&store, tv_a_pk), 0);
    let auc_a_final = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a_pk)].data);
    assert_eq!(auc_a_final.tee_bond_micro, 0);
    assert_eq!(auc_a_final.pol_usdc_micro, 0);
    assert_eq!(read_spl_amount(&store, uv_a_pk), auc_a_final.pol_usdc_micro);

    // ========================================================================
    // Case B: All-cancelled P1_OPEN auction (tee_bond_micro = 10_000_000_000)
    // ========================================================================
    mollusk.sysvars.clock.slot = 1_000;
    let auc_b_id = 1_010u64;
    let b_le = auc_b_id.to_le_bytes();
    let (auc_b_pk, auc_b_bump) = derive_pda(&[SEED_FAIR_GENESIS, &b_le], &STRUCTURED_ID).unwrap();
    let (auc_b_auth_pk, auc_b_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &b_le], &STRUCTURED_ID).unwrap();
    let (uv_b_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &b_le], &STRUCTURED_ID).unwrap();
    let (tv_b_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &b_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_b_pk), make_sys_acct(0));
    store.insert(to_pk(auc_b_auth_pk), make_sys_acct(1));
    store.insert(to_pk(uv_b_pk), make_sys_acct(0));
    store.insert(to_pk(tv_b_pk), make_sys_acct(0));

    let n88_b = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc_b_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_b_bump,
            auth_bump: auc_b_auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 10_000,
            organic_quorum_micro: 50_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: tee_bond,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(it7 case B all-cancelled)",
        vec![
            (admin_pk, true, true),
            (auc_b_pk, false, true),
            (auc_b_auth_pk, false, false),
            (uv_b_pk, false, true),
            (tv_b_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_b],
    );

    let (br_b_pk, br_b_bump) = derive_pda(
        &[SEED_GENESIS_BID, &auc_b_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_b_pk), make_sys_acct(0));
    let alice_escrow_b = 5_000_000_000u64;
    let c_b = compute_bid_commit_hash(
        &auc_b_pk,
        &alice_pk,
        0,
        10_000,
        alice_escrow_b,
        &[0x99u8; 32],
    );
    let n89_b = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: br_b_bump,
            _pad: [0; 3],
            escrow_usdc_micro: alice_escrow_b,
            bid_commit: c_b,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit(it7 case B)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc_b_pk, false, true),
            (br_b_pk, false, true),
            (uv_b_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_b],
    );

    // Alice cancels in P1_OPEN via 0x8A at slot 1_005 (50 bps penalty = 25_000_000 + 50_000 fee)
    mollusk.sysvars.clock.slot = 1_005;
    let n8a_b = encode_structured_ix(
        StructuredOpcode::CancelGenesisBid,
        &CancelBidArgs { bid_seq: 0 },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8A Cancel in P1_OPEN(it7 case B)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc_b_pk, false, true),
            (auc_b_auth_pk, false, false),
            (br_b_pk, false, true),
            (uv_b_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8a_b],
    );
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_b_pk)].data).status,
        BID_STATUS_CANCELLED
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b_pk)].data)
            .unrevealed_committed_count(),
        0
    );

    // [P1-2] 0x8D(0xFF) in P1_OPEN rejected; honest 0x8B closes P1 -> p2_end = 1_650
    mollusk.sysvars.clock.slot = 1_720;
    let n8d_ff_b = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(0xFF) rejected in P1_OPEN (all-cancelled)",
            vec![
                (admin_pk, true, false),
                (auc_b_pk, false, true),
                (auc_b_auth_pk, false, false),
                (uv_b_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_ff_b],
        ),
        Err("Custom(7025)".to_string())
    );

    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_b_pk,
        vrf_slot,
        &[0u8; 32],
        &[],
        0,
        0,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_b = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: [0u8; 32],
            root_total_escrow_micro: 0,
            vrf_close_slot: vrf_slot,
            root_bid_count: 0,
            ed25519_ix: 0,
            num_nonzero_buckets: 0,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(it7 case B all-cancelled)",
        vec![
            (admin_pk, true, false),
            (auc_b_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
        ],
        &ix_buf[..n8b_b],
    );

    // At slot >= p2_end_slot (1_650): 0x8D(0xFF, item_count=0) transitions cleanly to ABORTED
    mollusk.sysvars.clock.slot = 1_650;
    let n8d_ff_b = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFF, item_count=0) abort all-cancelled",
        vec![
            (admin_pk, true, false),
            (auc_b_pk, false, true),
            (auc_b_auth_pk, false, false),
            (uv_b_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8d_ff_b],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b_pk)].data).phase,
        GENESIS_PHASE_ABORTED
    );

    // Creator 0x90 WITHOUT [global_config, insurance_vault] gets ONLY tee_bond (0 aborted POL!)
    let creator_pre_b = read_spl_amount(&store, creator_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 ClaimTeeBond Case B (no aborted POL to creator)",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc_b_pk, false, true),
            (auc_b_auth_pk, false, false),
            (uv_b_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, creator_usdc_pk) - creator_pre_b,
        tee_bond
    );
    let auc_b_mid = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b_pk)].data);
    assert_eq!(auc_b_mid.pol_usdc_micro, 25_050_000);
    assert_eq!(read_spl_amount(&store, uv_b_pk), 25_050_000);

    // Permissionless non-creator sweeps 100% of aborted pol_usdc_micro -> protocol insurance_vault!
    let ins_pre_b = read_spl_amount(&store, ins_vault_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 permissionless Aborted POL Sweep Case B -> insurance_vault",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (auc_b_pk, false, true),
            (auc_b_auth_pk, false, false),
            (uv_b_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (global_pk, false, false),
            (ins_vault_pk, false, true),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, ins_vault_pk) - ins_pre_b,
        25_050_000
    );
    let auc_b_final = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b_pk)].data);
    assert_eq!(auc_b_final.tee_bond_micro, 0);
    assert_eq!(auc_b_final.pol_usdc_micro, 0);
    assert_eq!(read_spl_amount(&store, uv_b_pk), 0);
}

#[test]
fn mollusk_phase1_stage1b_new_templates_sbf_stack_and_cu_bench() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = mollusk.sysvars.clock.unix_timestamp;
    let day = 86_400i64;
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 5_000_000_000_000),
    );

    let mut global_acct = make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000);
    store.insert(to_pk(global_pk), global_acct.clone());
    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(Stage1B)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    global_acct = store[&to_pk(global_pk)].clone();
    {
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut global_acct.data);
        g.tee_enclave_signers = tee_signers;
    }
    store.insert(to_pk(global_pk), global_acct);

    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 40_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0x21u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    let n80 = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 1,
            risk_group_id: 0,
            bump: pool_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 25_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x80 InitOpAmmPool(Stage1B)",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80],
    );

    let set_lazer = |mollusk: &mut Mollusk,
                     store: &mut BTreeMap<SbfPubkey, Account>,
                     ts_s: i64,
                     spot: u64,
                     conf_bps: u16| {
        mollusk.sysvars.clock.unix_timestamp = ts_s;
        let msg = build_lazer_message((ts_s as u64) * 1_000_000, 6, spot, conf_bps);
        let mut ed = [0u8; 256];
        let len = write_ed25519_ix_data(
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let mut sys_acct = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..len],
            &mut sys_acct.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_acct);
    };

    let shares = 10_000_000_000u64;
    let seed = 20_000_000_000u64;
    let mut cu_rows: Vec<(&'static str, u64)> = Vec::new();

    // ========================================================================
    // 1. TEMPLATE_PPN (3-leg Principal-Protected Note, action=4 maturity settle)
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 205u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_bump) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (nr_pk, nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let alice_rec_pk = [0x91u8; 32];

        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(nr_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_PPN,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_bump,
                auth_bump: a_bump,
                mint_bump: m_bump,
                obs_count: 1,
                expiry_ts_s: t0 + 90 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 195_000_000,
                barrier_ki_micro: 150_000_000,
                coupon_bps: 4_500,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        cu_rows.push((
            "0x81 Create(PPN)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x81 Create(PPN)",
                vec![
                    (admin_pk, true, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (creator_usdc_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (mg_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                    (usdc_mint_pk, false, false),
                ],
                &ix_buf[..n81],
            ),
        ));
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));

        set_lazer(&mut mollusk, &mut store, t0, 150_000_000, 10);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        cu_rows.push((
            "0x82 Mint(PPN 3-leg)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 Mint(PPN)",
                vec![
                    (alice_pk, true, true),
                    (alice_usdc_pk, false, true),
                    (alice_rec_pk, false, true),
                    (nr_pk, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
        ));

        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_MATURITY_SETTLE,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        // [P0-3] Stale (>60s) Pyth Lazer payload rejected with InvalidOracleAttestation (7016)
        {
            let stale_ts = t0 + 90 * day - 61;
            mollusk.sysvars.clock.unix_timestamp = t0 + 90 * day;
            let stale_msg = build_lazer_message((stale_ts as u64) * 1_000_000, 6, 250_000_000, 10);
            let mut ed_stale = [0u8; 256];
            let ed_stale_len = write_ed25519_ix_data(
                &[lazer_signer],
                &[[0xCCu8; 64]],
                &stale_msg,
                SELF_INSTRUCTION_INDEX,
                &mut ed_stale,
            )
            .unwrap();
            let mut sys_stale = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
            let _ = write_single_sysvar_instructions(
                &ED25519_PROGRAM_ID,
                &ed_stale[..ed_stale_len],
                &mut sys_stale.data,
            );
            store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_stale);
            assert_eq!(
                try_exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "0x83 Settle(PPN stale Lazer rejected)",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (PYTH_LAZER_STORAGE_ID, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                    ],
                    &ix_buf[..n83],
                ),
                Err("Custom(7016)".to_string())
            );
        }

        set_lazer(&mut mollusk, &mut store, t0 + 90 * day, 250_000_000, 10);
        // [P0-1] Attacker USDC ATA as unwind_accounts[1] rejected with UnauthorizedCaller (7005)
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 Settle(PPN attacker unwind vault rejected)",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (global_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (mg_pk, false, true),
                    (alice_usdc_pk, false, true), // Attacker's USDC ATA!
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n83],
            ),
            Err("Custom(7005)".to_string())
        );

        cu_rows.push((
            "0x83 Settle(PPN act=4)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 Settle(PPN)",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (global_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (mg_pk, false, true),
                    (v_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n83],
            ),
        ));
        let ppn_s = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
        assert_eq!(ppn_s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(ppn_s.settled_payout_per_share_micro, 1_134_955);

        let pre_alice = read_spl_amount(&store, alice_usdc_pk);
        let n85 = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        // [P1-1] SYSTEM_PROGRAM_ID as accounts[3] on 0x85 rejected with UnauthorizedCaller (7005)
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 Redeem(PPN SYSTEM_PROGRAM_ID receipt rejected)",
                vec![
                    (alice_pk, true, false),
                    (alice_usdc_pk, false, true),
                    (alice_rec_pk, false, true),
                    (SYSTEM_PROGRAM_ID, false, false),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n85],
            ),
            Err("Custom(7005)".to_string())
        );

        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 Redeem(PPN)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85],
        );
        assert_eq!(
            read_spl_amount(&store, alice_usdc_pk) - pre_alice,
            11_349_550_000
        );
    }

    // ========================================================================
    // 2. TEMPLATE_SHARK_FIN (action=2 KO -> rebate payout redemption)
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 207u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_bump) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (nr_pk, nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let alice_rec_pk = [0x92u8; 32];

        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(nr_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_SHARK_FIN,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_bump,
                auth_bump: a_bump,
                mint_bump: m_bump,
                obs_count: 2,
                expiry_ts_s: t0 + 60 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 150_000_000,
                barrier_ki_micro: 185_000_000,
                coupon_bps: 400,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(Shark-Fin)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));

        set_lazer(&mut mollusk, &mut store, t0, 150_000_000, 10);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        cu_rows.push((
            "0x82 Mint(Shark-Fin 3-leg)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 Mint(Shark-Fin)",
                vec![
                    (alice_pk, true, true),
                    (alice_usdc_pk, false, true),
                    (alice_rec_pk, false, true),
                    (nr_pk, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
        ));

        set_lazer(&mut mollusk, &mut store, t0 + 15 * day, 190_000_000, 10);
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_SHARK_FIN_KO,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        cu_rows.push((
            "0x83 SharkFinKO(act=2)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 SharkFinKO",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (global_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (mg_pk, false, true),
                    (v_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n83],
            ),
        ));
        let sf_s = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
        assert_eq!(sf_s.status, SERIES_STATUS_KNOCKED_OUT);
        assert_eq!(sf_s.settled_payout_per_share_micro, 1_040_000);
        assert_ne!(sf_s.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
        assert_eq!(sf_s.legs[1].survival_weight_bps, 0);

        let pre_alice = read_spl_amount(&store, alice_usdc_pk);
        let n85 = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 Redeem(Shark-Fin)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85],
        );
        assert_eq!(
            read_spl_amount(&store, alice_usdc_pk) - pre_alice,
            10_400_000_000
        );
    }

    // ========================================================================
    // 3. TEMPLATE_CLN (action=3 3-of-5 TEE DCR credit default + < 3 rejection)
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 209u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_bump) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (nr_pk, nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let alice_rec_pk = [0x93u8; 32];

        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(nr_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_CLN,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_bump,
                auth_bump: a_bump,
                mint_bump: m_bump,
                obs_count: 1,
                expiry_ts_s: t0 + 90 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 350,
                barrier_ki_micro: 2_000,
                coupon_bps: 1_000,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(CLN)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));

        set_lazer(&mut mollusk, &mut store, t0, 150_000_000, 10);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        cu_rows.push((
            "0x82 Mint(CLN 2-leg)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 Mint(CLN)",
                vec![
                    (alice_pk, true, true),
                    (alice_usdc_pk, false, true),
                    (alice_rec_pk, false, true),
                    (nr_pk, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
        ));

        let t_def = t0 + 10 * day;
        mollusk.sysvars.clock.unix_timestamp = t_def;
        // [P0-4] 0x83 action=4 MUST reject TEMPLATE_CLN with InvalidTemplateConfig (7010)
        let n83_cln_bad4 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_MATURITY_SETTLE,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 CLN action=4 rejected",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, false),
                    (global_pk, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                ],
                &ix_buf[..n83_cln_bad4],
            ),
            Err("Custom(7010)".to_string())
        );

        let mut dcr_msg = [0u8; CLN_DCR_MSG_LEN];
        dcr_msg[0..16].copy_from_slice(CLN_DCR_DOMAIN_PREFIX);
        dcr_msg[16..48].copy_from_slice(&STRUCTURED_ID);
        dcr_msg[48..80].copy_from_slice(&s_pk);
        dcr_msg[80..88].copy_from_slice(&t_def.to_le_bytes());
        dcr_msg[88] = 1;

        let n83_dcr = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_CLN_DCR,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );

        // 2-of-5 rejected with Custom(7033) (QuorumNotMet)
        let mut ed_2 = [0u8; 512];
        let ed_2_len = write_ed25519_ix_data(
            &[tee_signers[0], tee_signers[1]],
            &[[0x11u8; 64], [0x22u8; 64]],
            &dcr_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_2,
        )
        .unwrap();
        let mut sys_2 = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_2[..ed_2_len],
            &mut sys_2.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_2);
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 CLN <3 quorum rejected",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, false),
                    (global_pk, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                ],
                &ix_buf[..n83_dcr],
            ),
            Err("Custom(7033)".to_string())
        );

        // 3-of-5 TEE DCR quorum settles credit default -> 20% recovery!
        let mut ed_3 = [0u8; 512];
        let ed_3_len = write_ed25519_ix_data(
            &[tee_signers[0], tee_signers[1], tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &dcr_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_3,
        )
        .unwrap();
        let mut sys_3 = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_3[..ed_3_len],
            &mut sys_3.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_3);
        cu_rows.push((
            "0x83 CLN DCR 3/5(act=3)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 CLN DCR 3/5",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (global_pk, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (mg_pk, false, true),
                    (v_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n83_dcr],
            ),
        ));
        let cln_s = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
        assert_eq!(cln_s.status, SERIES_STATUS_CREDIT_DEFAULT);
        assert_eq!(cln_s.settled_payout_per_share_micro, 200_000);
        assert_ne!(cln_s.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);

        let pre_alice = read_spl_amount(&store, alice_usdc_pk);
        let n85 = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 Redeem(CLN)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85],
        );
        assert_eq!(
            read_spl_amount(&store, alice_usdc_pk) - pre_alice,
            2_000_000_000
        );
    }

    // ========================================================================
    // 4. TEMPLATE_DELTA_NEUTRAL_YIELD (6-leg Iron Condor — < 4 KB stack & < 350k CUs!)
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 213u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_bump) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (nr_pk, nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let alice_rec_pk = [0x94u8; 32];

        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(nr_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_DELTA_NEUTRAL_YIELD,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_bump,
                auth_bump: a_bump,
                mint_bump: m_bump,
                obs_count: 1,
                expiry_ts_s: t0 + 30 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 175_000_000,
                barrier_ki_micro: 125_000_000,
                coupon_bps: 500,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        cu_rows.push((
            "0x81 Create(IronCondor 6-leg)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x81 Create(IronCondor 6-leg)",
                vec![
                    (admin_pk, true, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (creator_usdc_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (mg_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                    (usdc_mint_pk, false, false),
                ],
                &ix_buf[..n81],
            ),
        ));
        assert_eq!(
            bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data).leg_count,
            6
        );
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));

        set_lazer(&mut mollusk, &mut store, t0, 150_000_000, 10);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        let cu_6leg_mint = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 Mint(IronCondor 6-leg)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        );
        assert!(
            cu_6leg_mint < 800_000,
            "6-leg Iron Condor 0x82 mint exceeded 800k CUs: {cu_6leg_mint}"
        );
        cu_rows.push(("0x82 Mint(IronCondor 6-leg)", cu_6leg_mint));

        set_lazer(&mut mollusk, &mut store, t0 + 30 * day, 155_000_000, 10);
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_MATURITY_SETTLE,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        cu_rows.push((
            "0x83 Settle(IronCondor act=4)",
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 Settle(IronCondor)",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (global_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (mg_pk, false, true),
                    (v_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n83],
            ),
        ));
        let dny_s = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
        assert_eq!(dny_s.status, SERIES_STATUS_SETTLED);
        assert_eq!(dny_s.settled_payout_per_share_micro, 1_050_000);

        let pre_alice = read_spl_amount(&store, alice_usdc_pk);
        let n85 = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 Redeem(IronCondor)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85],
        );
        assert_eq!(
            read_spl_amount(&store, alice_usdc_pk) - pre_alice,
            10_500_000_000
        );
    }

    println!("\n========================================================================");
    println!("  PHASE 1 STAGE 1B — REAL SBF MOLLUSK CUs (PPN / SHARK-FIN / CLN / 6-LEG)");
    println!("========================================================================");
    for (label, cu) in &cu_rows {
        println!("  {label:<34} : {cu:>7} CUs");
        let cap = if label.contains("6-leg") {
            800_000
        } else {
            350_000
        };
        assert!(*cu > 0 && *cu < cap, "{label} exceeded {cap} CUs: {cu}");
    }
    println!("========================================================================\n");
}

#[test]
fn mollusk_phase1_stage2b_4asset_genesis_and_security_sbf() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let charlie_pk = [7u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let fake_usdc_mint_pk = [0x44u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let launch_mint_pk = [0x41u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(charlie_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(fake_usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let creator_fake_usdc_pk = [0x39u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x35u8; 32];
    let charlie_usdc_pk = [0x38u8; 32];
    let charlie_tok_pk = [0x43u8; 32];
    let alice_tok_pk = [0x45u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(creator_fake_usdc_pk),
        make_spl_token(fake_usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 20_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(charlie_usdc_pk),
        make_spl_token(usdc_mint_pk, charlie_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(charlie_tok_pk),
        make_spl_token(launch_mint_pk, charlie_pk, 0),
    );
    store.insert(
        to_pk(alice_tok_pk),
        make_spl_token(launch_mint_pk, alice_pk, 0),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 2048];
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let it_sz = core::mem::size_of::<RevealBidItem>();
    let sib_sz = core::mem::size_of::<SumTreeSibling>();

    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(Stage2B)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acc);
    }

    let mut cu_rows: Vec<(&'static str, u64)> = Vec::new();

    // ========================================================================
    // Part A: Prediction p* Launch + 0x8B Duplicate Bucket Rejection + 0x8C Slash
    // ========================================================================
    mollusk.sysvars.clock.slot = 1_000;
    let auc1_id = 2_201u64;
    let a1_le = auc1_id.to_le_bytes();
    let (auc1_pk, auc1_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a1_le], &STRUCTURED_ID).unwrap();
    let (auth1_pk, auth1_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a1_le], &STRUCTURED_ID).unwrap();
    let (uv1_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a1_le], &STRUCTURED_ID).unwrap();
    let (tv1_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a1_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc1_pk), make_sys_acct(0));
    store.insert(to_pk(auth1_pk), make_sys_acct(1));
    store.insert(to_pk(uv1_pk), make_sys_acct(0));
    store.insert(to_pk(tv1_pk), make_sys_acct(0));

    let base_pred = InitGenesisArgs {
        auction_id: auc1_id,
        target_kind: GENESIS_TARGET_PREDICTION,
        bump: auc1_bump,
        auth_bump: auth1_bump,
        _pad: [0; 5],
        total_supply_lots: 100_000,
        anchor_floor_price_micro: 50_000, // $0.05 probability floor
        organic_quorum_micro: 10_000_000_000,
        max_bid_usdc_micro: 100_000_000_000,
        min_slot_delay: 10,
        vest_slots: 1_000,
        tee_bond_micro: 10_000_000_000, // $10k TEE bond
        target_mint_or_market: launch_mint_pk,
    };

    // Reject anchor_floor > $1.00 for Prediction, vest_slots == 0, target_kind == 4, non-canonical usdc_mint
    for (label, bad_args, use_fake_usdc) in [
        (
            "0x88 pred floor > $1.00",
            InitGenesisArgs {
                anchor_floor_price_micro: 1_000_001,
                ..base_pred
            },
            false,
        ),
        (
            "0x88 vest_slots == 0",
            InitGenesisArgs {
                vest_slots: 0,
                min_slot_delay: 0,
                ..base_pred
            },
            false,
        ),
        (
            "0x88 target_kind == 4",
            InitGenesisArgs {
                target_kind: 4,
                ..base_pred
            },
            false,
        ),
        ("0x88 non-canonical usdc_mint", base_pred, true),
    ] {
        let n = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &bad_args,
            &mut ix_buf,
        );
        let (c_usdc, u_mint) = if use_fake_usdc {
            (creator_fake_usdc_pk, fake_usdc_mint_pk)
        } else {
            (creator_usdc_pk, usdc_mint_pk)
        };
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                label,
                vec![
                    (admin_pk, true, true),
                    (auc1_pk, false, true),
                    (auth1_pk, false, false),
                    (uv1_pk, false, true),
                    (tv1_pk, false, true),
                    (creator_tok_pk, false, true),
                    (c_usdc, false, true),
                    (launch_mint_pk, false, false),
                    (u_mint, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                    (global_pk, false, false),
                ],
                &ix_buf[..n],
            ),
            Err("Custom(7010)".to_string())
        );
    }

    let n88_1 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &base_pred,
        &mut ix_buf,
    );
    cu_rows.push((
        "0x88 Init(Prediction + Global)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x88 Init(Prediction)",
            vec![
                (admin_pk, true, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (uv1_pk, false, true),
                (tv1_pk, false, true),
                (creator_tok_pk, false, true),
                (creator_usdc_pk, false, true),
                (launch_mint_pk, false, false),
                (usdc_mint_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (global_pk, false, false),
            ],
            &ix_buf[..n88_1],
        ),
    ));

    let salt_a = [0x11u8; 32];
    let salt_b = [0x22u8; 32];
    let c_a = compute_bid_commit_hash(&auc1_pk, &alice_pk, 0, 700_000, 40_000_000_000, &salt_a);
    let c_b = compute_bid_commit_hash(&auc1_pk, &bob_pk, 1, 500_000, 20_000_000_000, &salt_b);
    let (br_a_pk, br_a_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br_b_pk, br_b_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));
    store.insert(to_pk(br_b_pk), make_sys_acct(0));

    for (signer, ata, br_pk, seq, bump, esc, cm) in [
        (alice_pk, alice_usdc_pk, br_a_pk, 0u32, br_a_b, 40_000_000_000u64, c_a),
        (bob_pk, bob_usdc_pk, br_b_pk, 1u32, br_b_b, 20_000_000_000u64, c_b),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: bump,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: cm,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit(Prediction)",
            vec![
                (signer, true, true),
                (ata, false, true),
                (auc1_pk, false, true),
                (br_pk, false, true),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }

    // 0x89 after w_max_slot (1_271 > 1_270) in P1_OPEN MUST reject with Custom(7025)
    mollusk.sysvars.clock.slot = 1_271;
    let (br_late_pk, br_late_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &charlie_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_late_pk), make_sys_acct(0));
    let n89_late = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 2,
            receipt_bump: br_late_b,
            _pad: [0; 3],
            escrow_usdc_micro: 1_000_000_000,
            bid_commit: [0x99u8; 32],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 post-w_max_slot rejected",
            vec![
                (charlie_pk, true, true),
                (charlie_usdc_pk, false, true),
                (auc1_pk, false, true),
                (br_late_pk, false, true),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89_late],
        ),
        Err("Custom(7025)".to_string())
    );

    // Build fraudulent 2-leaf Sum-Tree omitting bid 0's escrow (shifted onto leaf 1 so sum == 60B)
    mollusk.sysvars.clock.slot = 1_200;
    let ticks1 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).bucket_tick_prices_micro;
    let ba = find_bucket_idx(&ticks1, 700_000).unwrap();
    let bb = find_bucket_idx(&ticks1, 500_000).unwrap();
    assert_ne!(ba, bb);
    let leaf0_omit = sum_tree_leaf_hash(&[0u8; 32], 0, ba, 0, &[0u8; 32]);
    let leaf1_shift = sum_tree_leaf_hash(&bob_pk, 1, bb, 60_000_000_000, &c_b);
    let fraud_root = sum_tree_node_hash(&leaf0_omit, 1, 0, &leaf1_shift, 1, 60_000_000_000);
    let vrf_slot = 1_200u64;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc1_pk,
        vrf_slot,
        &fraud_root,
        &[(ba, 40_000_000_000), (bb, 20_000_000_000)],
        2,
        60_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    // 0x8B duplicate bucket_idx MUST be rejected with Custom(7010)!
    let fin_1 = FinalizeP1Args {
        sum_tree_root: fraud_root,
        root_total_escrow_micro: 60_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 2,
        ed25519_ix: 0,
        num_nonzero_buckets: 2,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let dup_b0 = FinalizeP1BucketEntry {
        bucket_idx: ba,
        _pad: [0; 7],
        amount_usdc_micro: 40_000_000_000,
    };
    let dup_b1 = FinalizeP1BucketEntry {
        bucket_idx: ba, // Duplicate!
        _pad: [0; 7],
        amount_usdc_micro: 20_000_000_000,
    };
    let n8b_dup = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_1, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &dup_b0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_dup),
            e_sz,
        );
        core::ptr::copy_nonoverlapping(
            &dup_b1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_dup + e_sz),
            e_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B duplicate bucket_idx rejected",
            vec![
                (admin_pk, true, false),
                (auc1_pk, false, true),
                (global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b_dup + 2 * e_sz],
        ),
        Err("Custom(7010)".to_string())
    );

    // 0x8B with distinct buckets (ba, 40B) + (bb, 20B) succeeds, entering P1_CHALLENGE
    let ok_b1 = FinalizeP1BucketEntry {
        bucket_idx: bb,
        _pad: [0; 7],
        amount_usdc_micro: 20_000_000_000,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &ok_b1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_dup + e_sz),
            e_sz,
        );
    }
    cu_rows.push((
        "0x8B FinalizeP1(Prediction)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B FinalizeP1(Prediction)",
            vec![
                (admin_pk, true, false),
                (auc1_pk, false, true),
                (global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b_dup + 2 * e_sz],
        ),
    ));

    // 0x8C wrong-owner challenger_usdc_ata MUST be rejected with Custom(7005)!
    mollusk.sysvars.clock.slot = 1_210;
    let chal = ChallengeTeeArgs {
        bid_seq: 0,
        claimed_bucket_idx: ba,
        proof_depth: 1,
        mode: 1,
        claimed_leaf_count: 1,
        claimed_escrow_micro: 0,
        leaf_index: 0,
        _pad2: 0,
    };
    let sib = SumTreeSibling {
        hash: leaf1_shift,
        count: 1,
        _pad: 0,
        sum_usdc_micro: 60_000_000_000,
    };
    let n8c = encode_structured_ix(StructuredOpcode::ChallengeTeeSettlement, &chal, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c),
            sib_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C wrong-owner challenger ATA rejected",
            vec![
                (bob_pk, true, false),
                (alice_usdc_pk, false, true), // Wrong owner!
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (br_a_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c + sib_sz],
        ),
        Err("Custom(7005)".to_string())
    );

    // Valid 0x8C(mode=1) slashes 100% of $10k TEE bond ($5k bounty to Bob / $5k to POL)!
    let bob_pre_slash = read_spl_amount(&store, bob_usdc_pk);
    cu_rows.push((
        "0x8C Sum-Tree Omission Slash",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C Sum-Tree Omission Slash",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (br_a_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c + sib_sz],
        ),
    ));
    assert_eq!(
        read_spl_amount(&store, bob_usdc_pk) - bob_pre_slash,
        5_000_000_000
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).phase,
        GENESIS_PHASE_TEE_FALLBACK_REVEAL
    );

    // Fallback reveal & settlement -> opening probability p* == 5_000 bps (50.00%)
    mollusk.sysvars.clock.slot = 1_700;
    let item_a = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 700_000,
        salt: salt_a,
    };
    let item_b = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 500_000,
        salt: salt_b,
    };
    let n8d_pred = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 2,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_pred),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_pred + it_sz),
            it_sz,
        );
    }
    cu_rows.push((
        "0x8D Fallback Settle(Pred p*)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D Fallback Settle(Prediction)",
            vec![
                (admin_pk, true, false),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br_a_pk, false, true),
                (alice_usdc_pk, false, true),
                (br_b_pk, false, true),
                (bob_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_pred + 2 * it_sz],
        ),
    ));
    let pred_done = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data);
    assert_eq!(pred_done.phase, GENESIS_PHASE_SETTLED);
    let p_star = derive_prediction_opening_prob_bps(
        pred_done.last_clearing_price_micro,
        pred_done.anchor_floor_price_micro,
    );
    assert!(
        (4_500..=5_000).contains(&p_star),
        "unexpected prediction p*: {p_star}"
    );
    assert_eq!(pred_done.settlement_derived_bps, p_star);
    let (book_sh, _) = compute_structured_bookbuild_allocation(
        pred_done.last_clearing_price_micro,
        pred_done.anchor_floor_price_micro,
        pred_done.total_cleared_usdc_micro,
    )
    .unwrap();
    assert!(book_sh > 0);

    // ========================================================================
    // Part B: 0x8E Stop-Loss (0% Skim) vs >2x Windfall (20%/65% Skim) + 0x8F on SBF
    // ========================================================================
    mollusk.sysvars.clock.slot = 1_000;
    let auc2_id = 2_202u64;
    let a2_le = auc2_id.to_le_bytes();
    let (auc2_pk, auc2_bump) = derive_pda(&[SEED_FAIR_GENESIS, &a2_le], &STRUCTURED_ID).unwrap();
    let (auth2_pk, auth2_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &a2_le], &STRUCTURED_ID).unwrap();
    let (uv2_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    let (tv2_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc2_pk), make_sys_acct(0));
    store.insert(to_pk(auth2_pk), make_sys_acct(1));
    store.insert(to_pk(uv2_pk), make_sys_acct(0));
    store.insert(to_pk(tv2_pk), make_sys_acct(0));

    let n88_2 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc2_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc2_bump,
            auth_bump: auth2_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 7_000_000_000,
            max_bid_usdc_micro: 200_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 0,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(Skim SBF)",
        vec![
            (admin_pk, true, true),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (tv2_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_2],
    );

    // P1: Alice commits $15k @ $0.05 (clears P1 at ~$0.048); P2 demand pushes clearing to ~$0.194 (>4x)!
    let sw = [0x61u8; 32];
    let sr = [0x62u8; 32];
    let sc = [0x63u8; 32];
    let cw = compute_bid_commit_hash(&auc2_pk, &alice_pk, 0, 50_000, 15_000_000_000, &sw);
    let (brw_pk, brw_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc2_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(brw_pk), make_sys_acct(0));
    let n89_a2 = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: brw_b,
            _pad: [0; 3],
            escrow_usdc_micro: 15_000_000_000,
            bid_commit: cw,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit Alice P1(Skim SBF)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc2_pk, false, true),
            (brw_pk, false, true),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_a2],
    );

    let ticks2 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data).bucket_tick_prices_micro;
    let bw2 = find_bucket_idx(&ticks2, 50_000).unwrap();
    let lw2 = sum_tree_leaf_hash(&alice_pk, 0, bw2, 15_000_000_000, &cw);
    mollusk.sysvars.clock.slot = vrf_slot;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc2_pk,
        vrf_slot,
        &lw2,
        &[(bw2, 15_000_000_000)],
        1,
        15_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );

    let fin2 = FinalizeP1Args {
        sum_tree_root: lw2,
        root_total_escrow_micro: 15_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 1,
        ed25519_ix: 0,
        num_nonzero_buckets: 1,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let e2_0 = FinalizeP1BucketEntry {
        bucket_idx: bw2,
        _pad: [0; 7],
        amount_usdc_micro: 15_000_000_000,
    };
    let n8b2 = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin2, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &e2_0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b2),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(Skim SBF)",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b2 + e_sz],
    );

    // At slot 1_250: clear Alice in P1 @ ~$0.048 & transition to P2_CCA
    mollusk.sysvars.clock.slot = 1_250;
    let iw = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 50_000,
        salt: sw,
    };
    let n8d_p1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &iw as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p1),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(1) P1 Alice -> P2_CCA",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (brw_pk, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_p1 + it_sz],
    );
    let alice_p1_entry =
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(brw_pk)].data).entry_price_micro;
    assert!(alice_p1_entry > 0 && alice_p1_entry <= 50_000);

    // P2: Bob ($150k @ $0.20) & Charlie ($50k @ $0.20) commit at slot 1_260 -> P2 clears at ~$0.194 (>4x P1)!
    mollusk.sysvars.clock.slot = 1_260;
    let cr = compute_bid_commit_hash(&auc2_pk, &bob_pk, 1, 200_000, 150_000_000_000, &sr);
    let cc = compute_bid_commit_hash(&auc2_pk, &charlie_pk, 2, 200_000, 50_000_000_000, &sc);
    let (brr_pk, brr_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc2_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (brc_pk, brc_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc2_pk, &charlie_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(brr_pk), make_sys_acct(0));
    store.insert(to_pk(brc_pk), make_sys_acct(0));
    for (signer, ata, br_pk, seq, bump, esc, cm) in [
        (bob_pk, bob_usdc_pk, brr_pk, 1u32, brr_b, 150_000_000_000u64, cr),
        (charlie_pk, charlie_usdc_pk, brc_pk, 2u32, brc_b, 50_000_000_000u64, cc),
    ] {
        let n89_p2 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: bump,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: cm,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit P2(Skim SBF)",
            vec![
                (signer, true, true),
                (ata, false, true),
                (auc2_pk, false, true),
                (br_pk, false, true),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89_p2],
        );
    }

    // At slot 1_700: reveal Bob & Charlie via 0x8D(3), then lock & settle both via 0x8D(2)
    mollusk.sysvars.clock.slot = 1_700;
    let ir = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 200_000,
        salt: sr,
    };
    let ic = RevealBidItem {
        bid_seq: 2,
        _pad: [0; 4],
        max_price_micro: 200_000,
        salt: sc,
    };
    for (label, item, br_pk, ata_pk) in [
        ("0x8D(3) P2 CCA Epoch 0 (Bob)", &ir, brr_pk, bob_usdc_pk),
        (
            "0x8D(3) P2 CCA Epoch 1 (Charlie)",
            &ic,
            brc_pk,
            charlie_usdc_pk,
        ),
    ] {
        let n8d_ep = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 1,
                finalize_epoch: 3,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        // SAFETY: `ix_buf` has capacity 2048.
        unsafe {
            core::ptr::copy_nonoverlapping(
                item as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_ep),
                it_sz,
            );
        }
        cu_rows.push((
            label,
            exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                label,
                vec![
                    (admin_pk, true, false),
                    (auc2_pk, false, true),
                    (auth2_pk, false, false),
                    (uv2_pk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (br_pk, false, true),
                    (ata_pk, false, true),
                ],
                &ix_buf[..n8d_ep + it_sz],
            ),
        ));
    }

    let n8d_set = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 2,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &ir as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_set),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &ic as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_set + it_sz),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(2) Settle(Skim SBF)",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (brr_pk, false, true),
            (bob_usdc_pk, false, true),
            (brc_pk, false, true),
            (charlie_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_set + 2 * it_sz],
    );

    // 0x8E Stop-Loss (Bob P2 entry ~$0.194 sells 10k lots into 1.00x POL -> EXACT 0% profit skim!)
    let auc_pre_b = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data);
    let bob_pre = read_spl_amount(&store, bob_usdc_pk);
    let n8e_b = encode_structured_ix(
        StructuredOpcode::EarlySellGenesisAllocation,
        &EarlySellArgs {
            bid_seq: 1,
            _pad: [0; 4],
            lots_to_sell: 10_000,
            min_usdc_out_micro: 1,
        },
        &mut ix_buf,
    );
    cu_rows.push((
        "0x8E EarlySell(Stop-Loss 0%)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8E Stop-Loss 0% skim",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (auc2_pk, false, true),
                (auth2_pk, false, false),
                (brr_pk, false, true),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8e_b],
        ),
    ));
    let bob_got = read_spl_amount(&store, bob_usdc_pk) - bob_pre;
    let exp_new_u_b = ((auc_pre_b.pol_usdc_micro as u128) * (auc_pre_b.pol_token_lots as u128))
        .div_ceil((auc_pre_b.pol_token_lots + 10_000) as u128) as u64;
    let exp_raw_b = auc_pre_b.pol_usdc_micro - exp_new_u_b;
    let exp_fee_b = ((exp_raw_b as u128) * 50).div_ceil(10_000) as u64;
    assert_eq!(bob_got, exp_raw_b - exp_fee_b); // 0% profit skim on stop-loss!

    // 0x8E >2x Windfall (Alice P1 entry ~$0.048 sells 10k lots into ~$0.176 POL -> 20%/65% profit skim!)
    let auc_pre_a = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data);
    let alice_pre = read_spl_amount(&store, alice_usdc_pk);
    let n8e_a = encode_structured_ix(
        StructuredOpcode::EarlySellGenesisAllocation,
        &EarlySellArgs {
            bid_seq: 0,
            _pad: [0; 4],
            lots_to_sell: 10_000,
            min_usdc_out_micro: 1,
        },
        &mut ix_buf,
    );
    cu_rows.push((
        "0x8E EarlySell(Windfall 65%)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8E Windfall 20%/65% skim",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (auc2_pk, false, true),
                (auth2_pk, false, false),
                (brw_pk, false, true),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8e_a],
        ),
    ));
    let alice_got = read_spl_amount(&store, alice_usdc_pk) - alice_pre;
    let exp_new_u_a = ((auc_pre_a.pol_usdc_micro as u128) * (auc_pre_a.pol_token_lots as u128))
        .div_ceil((auc_pre_a.pol_token_lots + 10_000) as u128) as u64;
    let exp_raw_a = auc_pre_a.pol_usdc_micro - exp_new_u_a;
    let exp_fee_a = ((exp_raw_a as u128) * 50).div_ceil(10_000) as u64;
    let exp_gross_a = exp_raw_a - exp_fee_a;
    assert!(exp_gross_a > 10_000 * alice_p1_entry * 2); // > 2x entry price!
    assert!(alice_got < exp_gross_a); // Profit-only skim applied!
    let auc_post_a = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data);
    assert_eq!(auc_pre_a.pol_usdc_micro - alice_got, auc_post_a.pol_usdc_micro);

    // At vest_end_slot (2_760): 0x8E MUST fail Custom(7025), 0x8F wrong-owner ATA MUST fail Custom(7005),
    // and valid 0x8F unlocks Charlie's Classic SPL tokens!
    mollusk.sysvars.clock.slot = 2_760;
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8E post-vesting rejected",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (auc2_pk, false, true),
                (auth2_pk, false, false),
                (brw_pk, false, true),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8e_a],
        ),
        Err("Custom(7025)".to_string())
    );
    let n8f_c = encode_structured_ix(
        StructuredOpcode::ClaimVestedGenesisTokens,
        &ClaimGenesisArgs { bid_seq: 2 },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8F wrong-owner token ATA rejected",
            vec![
                (charlie_pk, true, false),
                (alice_tok_pk, false, true), // Wrong owner!
                (auc2_pk, false, true),
                (auth2_pk, false, false),
                (brc_pk, false, true),
                (tv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8f_c],
        ),
        Err("Custom(7005)".to_string())
    );
    let charlie_lots =
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(brc_pk)].data).allocated_lots;
    cu_rows.push((
        "0x8F ClaimVested(Stage2B)",
        exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8F ClaimVested(Charlie)",
            vec![
                (charlie_pk, true, false),
                (charlie_tok_pk, false, true),
                (auc2_pk, false, true),
                (auth2_pk, false, false),
                (brc_pk, false, true),
                (tv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8f_c],
        ),
    ));
    assert_eq!(read_spl_amount(&store, charlie_tok_pk), charlie_lots);
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(brc_pk)].data).status,
        BID_STATUS_CLAIMED
    );

    println!("\n========================================================================");
    println!("  PHASE 1 STAGE 2B — 4-ASSET FAIR-GENESIS & SECURITY HARDENING SBF CUs");
    println!("========================================================================");
    for (label, cu) in &cu_rows {
        println!("  {label:<34} : {cu:>7} CUs");
        assert!(*cu > 0 && *cu < 250_000, "{label} exceeded 250k CUs: {cu}");
    }
    println!("========================================================================\n");
}

#[test]
fn mollusk_phase1_stage1_round2_adversarial_sbf() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = mollusk.sysvars.clock.unix_timestamp;
    let day = 86_400i64;
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let attacker_pk = [0x99u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(attacker_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x35u8; 32];
    let attacker_usdc_pk = [0x36u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(attacker_usdc_pk),
        make_spl_token(usdc_mint_pk, attacker_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(R2)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );

    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 40_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let set_lazer_with_ema = |mollusk: &mut Mollusk,
                              store: &mut BTreeMap<SbfPubkey, Account>,
                              now_ts_s: i64,
                              feed_ts_s: i64,
                              spot: u64,
                              conf_bps: u16,
                              ema: u64| {
        mollusk.sysvars.clock.unix_timestamp = now_ts_s;
        let msg = build_lazer_message_with_ema(
            (feed_ts_s as u64) * 1_000_000,
            6,
            spot,
            conf_bps,
            ema,
        );
        let mut ed = [0u8; 256];
        let len = write_ed25519_ix_data(
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let mut sys_acct = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..len],
            &mut sys_acct.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_acct);
    };

    // Init legitimate Pool #1 (authority == global.admin_authority)
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0x21u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    let base_pool_args = InitOpAmmPoolArgs {
        pool_id: 1,
        risk_group_id: 0,
        bump: pool_bump,
        min_digital_cliff_tau_min: 30,
        _pad: [0; 3],
        e_mlp_micro: 25_000_000_000_000,
        svi_a_q64: bps_to_q64(462),
        svi_b_q64: bps_to_q64(200),
        svi_rho_q64: -bps_to_q64(2_000),
        svi_m_q64: 0,
        svi_sigma_q64: bps_to_q64(1_000),
        rf_rate_q64: bps_to_q64(500),
        q_yield_q64: 0,
    };
    let n80 = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &base_pool_args,
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x80 InitOpAmmPool(R2)",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80],
    );

    let shares = 10_000_000_000u64;
    let seed = 20_000_000_000u64;

    // ========================================================================
    // [R2-P0-1 / R3-P1-1]: `0x80 InitOpAmmPool` unconditionally requires `global_config`
    //            (omitting it -> `NotEnoughAccountKeys`, non-admin -> `Custom(7005)`);
    //            defense-in-depth `0x82` ALSO rejects an artificially injected rogue pool (7005)!
    // ========================================================================
    {
        let (rogue_pk, rogue_bump) =
            derive_pda(&[SEED_OP_AMM_POOL, &99u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
        store.insert(to_pk(rogue_pk), make_sys_acct(0));
        let rogue_args = InitOpAmmPoolArgs {
            pool_id: 99,
            bump: rogue_bump,
            ..base_pool_args
        };
        let n80_r = encode_structured_ix(StructuredOpcode::InitOpAmmPool, &rogue_args, &mut ix_buf);
        // (a) Omitting accounts[4] = global_config -> NotEnoughAccountKeys
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x80 missing global_config rejected",
                vec![
                    (attacker_pk, true, true),
                    (rogue_pk, false, true),
                    (mlp_dummy_pk, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n80_r],
            ),
            Err("NotEnoughAccountKeys".to_string())
        );
        // (b) Non-admin attacker_pk with global_config -> UnauthorizedCaller (7005)
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x80 non-admin rejected",
                vec![
                    (attacker_pk, true, true),
                    (rogue_pk, false, true),
                    (mlp_dummy_pk, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                    (global_pk, false, false),
                ],
                &ix_buf[..n80_r],
            ),
            Err("Custom(7005)".to_string())
        );
        // (c) Defense-in-depth: inject artificial rogue pool (`authority = attacker_pk`) into store
        //     to verify `0x82` ALSO rejects it with Custom(7005)!
        let mut rp: OpAmmPoolState = bytemuck::Zeroable::zeroed();
        rp.discriminator = DISC_OP_AMM_POOL_STATE;
        rp.apply_default_risk_params();
        rp.authority = attacker_pk;
        rp.mlp_vault = mlp_dummy_pk;
        rp.pool_id = 99;
        rp.risk_group_id = 0;
        rp.bump = rogue_bump;
        rp.e_mlp_micro = base_pool_args.e_mlp_micro;
        let mut rogue_acct =
            make_prog_acct(to_pk(STRUCTURED_ID), OP_AMM_POOL_STATE_SIZE, 10_000_000);
        rogue_acct.data.copy_from_slice(bytemuck::bytes_of(&rp));
        store.insert(to_pk(rogue_pk), rogue_acct);

        let sid = 701u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (att_nr_pk, att_nr_b) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &attacker_pk], &STRUCTURED_ID).unwrap();
        let att_rec_pk = [0x81u8; 32];
        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(att_nr_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_SOL_COVERED_CALL,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 1,
                expiry_ts_s: t0 + 30 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 170_000_000,
                barrier_ki_micro: 0,
                coupon_bps: 0,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: 1_000,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(R2-P0-1)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(att_rec_pk), make_spl_token(m_pk, attacker_pk, 0));

        // Self-signed Maker RFQ against rogue_pk (maker == rogue.authority == attacker) MUST reject Custom(7005)!
        let lazer_msg = build_lazer_message((t0 as u64) * 1_000_000, 6, 150_000_000, 10);
        let mut ed_lazer = [0u8; 256];
        let ed_lazer_len = write_ed25519_ix_data(
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &lazer_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_lazer,
        )
        .unwrap();
        let rfq_msg = StructuredRfqQuoteMsg {
            domain: *RFQ_DOMAIN_PREFIX,
            program_id: STRUCTURED_ID,
            series_pubkey: s_pk,
            maker_pubkey: attacker_pk,
            taker_pubkey: attacker_pk,
            side: 0,
            _pad: [0; 7],
            shares,
            quote_spread_micro: 60_000_000,
            expiry_ts_s: t0 + 600,
            nonce: 1,
        };
        let rfq_bytes = rfq_msg.encode();
        let mut ed_rfq = [0u8; 512];
        let ed_rfq_len = write_ed25519_ix_data(
            &[attacker_pk],
            &[[0xDDu8; 64]],
            &rfq_bytes,
            SELF_INSTRUCTION_INDEX,
            &mut ed_rfq,
        )
        .unwrap();
        let mut sys_two = make_prog_acct(solana_sdk_ids::sysvar::id(), 2048, 1);
        let _ = write_two_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_lazer[..ed_lazer_len],
            &ED25519_PROGRAM_ID,
            &ed_rfq[..ed_rfq_len],
            &mut sys_two.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_two);

        let n82_rogue = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: 1,
                use_rfq: 1,
                receipt_bump: att_nr_b,
                _pad: [0; 4],
                rfq_nonce: 1,
                rfq_expiry_ts_s: t0 + 600,
                rfq_quote_spread_micro: 60_000_000,
            },
            &mut ix_buf,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 Rogue pool + self-signed RFQ rejected",
                vec![
                    (attacker_pk, true, true),
                    (attacker_usdc_pk, false, true),
                    (att_rec_pk, false, true),
                    (att_nr_pk, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (rogue_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82_rogue],
            ),
            Err("Custom(7005)".to_string())
        );
    }

    // ========================================================================
    // [R2-P0-2]: Underwater active Reverse Convertible MTM cap + post-expiry 0x85 reject
    //            + 1s pre-maturity winning Leveraged Booster fair MTM mint floor!
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 702u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (nr_pk, nr_b) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let alice_rec_pk = [0x82u8; 32];
        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(nr_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_REVERSE_CONVERTIBLE,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 1,
                expiry_ts_s: t0 + 30 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 150_000_000,
                barrier_ki_micro: 0,
                coupon_bps: 600,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(RC R2-P0-2)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));

        set_lazer_with_ema(&mut mollusk, &mut store, t0, t0, 150_000_000, 10, 150_000_000);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_b,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 Mint(RC R2-P0-2)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        );

        // Crash spot to $75 at day 10: no-Lazer 0x85 rejected Custom(7016), Lazer 0x85 pays ~$0.50/sh!
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10 * day,
            t0 + 10 * day,
            75_000_000,
            10,
            75_000_000,
        );
        let mut ix_no_lazer = [0u8; 64];
        let n_no_lazer = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: shares / 2,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_no_lazer,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 Underwater RC no-Lazer rejected",
                vec![
                    (alice_pk, true, false),
                    (alice_usdc_pk, false, true),
                    (alice_rec_pk, false, true),
                    (nr_pk, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_no_lazer[..n_no_lazer],
            ),
            Err("Custom(7016)".to_string())
        );

        // [R3-P0-1] Active fixed 0x85 with conf_bps = 300 (> 250) rejected Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10 * day,
            t0 + 10 * day,
            75_000_000,
            300,
            75_000_000,
        );
        let mut ix_mtm = [0u8; 64];
        let n_mtm = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: shares / 2,
                instant_exit: 0,
                lazer_ed25519_ix: 0,
                _pad: [0; 6],
            },
            &mut ix_mtm,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 Underwater RC conf_bps=300 rejected",
                vec![
                    (alice_pk, true, false),
                    (alice_usdc_pk, false, true),
                    (alice_rec_pk, false, true),
                    (nr_pk, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                ],
                &ix_mtm[..n_mtm],
            ),
            Err("Custom(7016)".to_string())
        );

        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10 * day,
            t0 + 10 * day,
            75_000_000,
            10,
            75_000_000,
        );
        let pre_alice = read_spl_amount(&store, alice_usdc_pk);
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 Underwater RC MTM exit",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_mtm[..n_mtm],
        );
        let got_rc = read_spl_amount(&store, alice_usdc_pk) - pre_alice;
        assert!(got_rc > 2_000_000_000 && got_rc <= 2_500_000_000);

        // Post-expiry active 0x85 rejected Custom(7008) (SeriesNotActive)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 30 * day,
            t0 + 30 * day,
            75_000_000,
            10,
            75_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 Post-expiry active RC rejected",
                vec![
                    (alice_pk, true, false),
                    (alice_usdc_pk, false, true),
                    (alice_rec_pk, false, true),
                    (nr_pk, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                ],
                &ix_mtm[..n_mtm],
            ),
            Err("Custom(7008)".to_string())
        );

        // 1s pre-maturity winning Leveraged Booster mint debits >= $1.40/share
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid_lb = 703u64;
        let lb_le = sid_lb.to_le_bytes();
        let (lb_s, lb_sb) = derive_pda(&[SEED_NOTE_SERIES, &lb_le], &STRUCTURED_ID).unwrap();
        let (lb_a, lb_ab) = derive_pda(&[SEED_SERIES_AUTH, &lb_le], &STRUCTURED_ID).unwrap();
        let (lb_m, lb_mb) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &lb_le], &STRUCTURED_ID).unwrap();
        let (lb_v, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &lb_le], &STRUCTURED_ID).unwrap();
        let (lb_mg, _) =
            derive_pda(&[SEED_MARGIN, &lb_a, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (bob_lb_nr, bob_lb_nrb) =
            derive_pda(&[SEED_NOTE_RECEIPT, &lb_s, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_lb_ata = [0x83u8; 32];
        store.insert(to_pk(lb_s), make_sys_acct(0));
        store.insert(to_pk(lb_a), make_sys_acct(0));
        store.insert(to_pk(lb_m), make_sys_acct(0));
        store.insert(to_pk(lb_v), make_sys_acct(0));
        store.insert(to_pk(lb_mg), make_sys_acct(0));
        store.insert(to_pk(bob_lb_nr), make_sys_acct(0));

        let n81_lb = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid_lb,
                template_kind: TEMPLATE_LEVERAGED_BOOSTER,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: lb_sb,
                auth_bump: lb_ab,
                mint_bump: lb_mb,
                obs_count: 1,
                expiry_ts_s: t0 + 60 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 180_000_000,
                barrier_ki_micro: 130_000_000,
                coupon_bps: 0,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(LB R2-P0-2)",
            vec![
                (admin_pk, true, true),
                (lb_s, false, true),
                (lb_a, false, true),
                (lb_m, false, true),
                (lb_v, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (lb_mg, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81_lb],
        );
        store.insert(to_pk(bob_lb_ata), make_spl_token(lb_m, bob_pk, 0));

        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 60 * day - 1,
            t0 + 60 * day - 1,
            250_000_000,
            10,
            250_000_000,
        );
        let n82_low = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: 11_000_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_lb_nrb,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 LB 1s pre-maturity par mint rejected",
                vec![
                    (bob_pk, true, true),
                    (bob_usdc_pk, false, true),
                    (bob_lb_ata, false, true),
                    (bob_lb_nr, false, true),
                    (lb_s, false, true),
                    (lb_a, false, true),
                    (lb_m, false, true),
                    (lb_v, false, true),
                    (pool_pk, false, true),
                    (lb_mg, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82_low],
            ),
            Err("Custom(7013)".to_string())
        );
        let bob_pre_lb = read_spl_amount(&store, bob_usdc_pk);
        let n82_fair = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: 20_000_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_lb_nrb,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 LB 1s pre-maturity fair MTM mint",
            vec![
                (bob_pk, true, true),
                (bob_usdc_pk, false, true),
                (bob_lb_ata, false, true),
                (bob_lb_nr, false, true),
                (lb_s, false, true),
                (lb_a, false, true),
                (lb_m, false, true),
                (lb_v, false, true),
                (pool_pk, false, true),
                (lb_mg, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82_fair],
        );
        assert!(bob_pre_lb - read_spl_amount(&store, bob_usdc_pk) >= 14_000_000_000);
    }

    // ========================================================================
    // [R2-P0-3]: TEMPLATE_ETN same-second, stale (> 5s), and backwards timestamp rejected
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 704u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (nr_pk, nr_b) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let alice_rec_pk = [0x84u8; 32];
        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(nr_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_ETN,
                series_type: 1,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 0,
                expiry_ts_s: t0 + 365 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 0,
                barrier_ki_micro: 0,
                coupon_bps: 0,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(ETN R2-P0-3)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));

        set_lazer_with_ema(&mut mollusk, &mut store, t0, t0, 150_000_000, 10, 150_000_000);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_b,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x82 Mint(ETN R2-P0-3)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        );

        let mut ix_85 = [0u8; 64];
        let n85 = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: 4_000_000_000,
                instant_exit: 1,
                lazer_ed25519_ix: 0,
                _pad: [0; 6],
            },
            &mut ix_85,
        );
        let etn_redeem_metas = || {
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ]
        };

        // Same-second mint->redeem -> Custom(7021) (InsufficientNoticePeriod)
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 ETN same-second rejected",
                etn_redeem_metas(),
                &ix_85[..n85],
            ),
            Err("Custom(7021)".to_string())
        );

        // [R4-P1-1] Secondary-wallet SPL transfer same-second (`has_user_receipt == false`):
        // Wallet A (Alice) transfers 2B SPL receipt to Wallet B (Charlie) at t0 ->
        //  (1) same-second uptick ($150 -> $155) is REJECTED (Custom(7021)),
        //  (2) same-second drawdown ($150 -> $140, 1B shares) is ALLOWED (zero drawdown lock),
        //  (3) t0 + 1 uptick ($155, remaining 1B shares) SUCCEEDS!
        let charlie_pk = [0xC5u8; 32];
        let charlie_usdc_pk = [0x37u8; 32];
        let charlie_rec_pk = [0x89u8; 32];
        let (charlie_nr_pk, _) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &charlie_pk], &STRUCTURED_ID).unwrap();
        store.insert(to_pk(charlie_pk), make_sys_acct(50_000_000_000));
        store.insert(
            to_pk(charlie_usdc_pk),
            make_spl_token(usdc_mint_pk, charlie_pk, 0),
        );
        store.insert(to_pk(charlie_rec_pk), make_spl_token(m_pk, charlie_pk, 0));
        store.insert(to_pk(charlie_nr_pk), make_sys_acct(0));
        let mut etn_xfer_ix = [0u8; 9];
        etn_xfer_ix[0] = 3u8; // SPL Token Transfer
        etn_xfer_ix[1..9].copy_from_slice(&2_000_000_000u64.to_le_bytes());
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            SPL_TOKEN_PROGRAM_ID,
            "Tokenkeg Transfer 2B ETN Alice->Charlie",
            vec![
                (alice_rec_pk, false, true),
                (charlie_rec_pk, false, true),
                (alice_pk, true, false),
            ],
            &etn_xfer_ix,
        );
        let mut ix_85_1b = [0u8; 64];
        let n85_1b = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: 1_000_000_000,
                instant_exit: 1,
                lazer_ed25519_ix: 0,
                _pad: [0; 6],
            },
            &mut ix_85_1b,
        );
        let charlie_etn_metas = || {
            vec![
                (charlie_pk, true, false),
                (charlie_usdc_pk, false, true),
                (charlie_rec_pk, false, true),
                (charlie_nr_pk, false, false),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ]
        };
        // (1) Same-second uptick ($155 > $150) -> Custom(7021)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0,
            t0,
            155_000_000,
            10,
            155_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 ETN secondary-wallet same-second uptick rejected",
                charlie_etn_metas(),
                &ix_85_1b[..n85_1b],
            ),
            Err("Custom(7021)".to_string())
        );
        // (2) Same-second drawdown ($140 < $150) -> ALLOWED (1B shares)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0,
            t0,
            140_000_000,
            10,
            140_000_000,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 ETN secondary-wallet same-second drawdown allowed",
            charlie_etn_metas(),
            &ix_85_1b[..n85_1b],
        );
        assert_eq!(read_spl_amount(&store, charlie_rec_pk), 1_000_000_000);
        let charlie_after_dd = read_spl_amount(&store, charlie_usdc_pk);
        assert!(charlie_after_dd > 0);
        // (3) Next-second uptick ($155 at t0 + 1) -> ALLOWED (remaining 1B shares)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 1,
            t0 + 1,
            155_000_000,
            10,
            155_000_000,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 ETN secondary-wallet t0+1 uptick succeeds",
            charlie_etn_metas(),
            &ix_85_1b[..n85_1b],
        );
        assert_eq!(read_spl_amount(&store, charlie_rec_pk), 0);
        assert!(read_spl_amount(&store, charlie_usdc_pk) > charlie_after_dd);

        // Stale > 2s (now = t0 + 10, feed = t0 + 7 -> 3s > 2s) -> Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10,
            t0 + 7,
            150_000_000,
            10,
            150_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 ETN stale >2s rejected",
                etn_redeem_metas(),
                &ix_85[..n85],
            ),
            Err("Custom(7016)".to_string())
        );

        // Future skew > +1s (now = t0 + 10, feed = t0 + 12) -> Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10,
            t0 + 12,
            160_000_000,
            10,
            160_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 ETN future skew >+1s rejected",
                etn_redeem_metas(),
                &ix_85[..n85],
            ),
            Err("Custom(7016)".to_string())
        );

        // Wide confidence conf_bps = 300 (> 250) on active ETN 0x85 -> Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10,
            t0 + 10,
            160_000_000,
            300,
            160_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 ETN conf_bps=300 rejected",
                etn_redeem_metas(),
                &ix_85[..n85],
            ),
            Err("Custom(7016)".to_string())
        );

        // Fresh monotonic redeem at t0 + 10 succeeds, updating last_funding_check_ts_s = t0 + 10
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10,
            t0 + 10,
            160_000_000,
            10,
            160_000_000,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 ETN fresh monotonic redeem",
            etn_redeem_metas(),
            &ix_85[..n85],
        );

        // Backwards timestamp with 1s <= 2s lag (now = t0 + 10, feed = t0 + 9 < t0 + 10) -> Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10,
            t0 + 9,
            150_000_000,
            10,
            150_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x85 ETN backwards feed_ts rejected",
                etn_redeem_metas(),
                &ix_85[..n85],
            ),
            Err("Custom(7016)".to_string())
        );
    }

    // ========================================================================
    // [R2-P0-4 / R2-P1-1]: Shark-Fin EMA>=barrier mint block (7008) & ema==0 KO reject (7016)
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 705u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (bob_nr, bob_nrb) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_rec_pk = [0x85u8; 32];
        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(bob_nr), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_SHARK_FIN,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 2,
                expiry_ts_s: t0 + 60 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 150_000_000,
                barrier_ki_micro: 185_000_000,
                coupon_bps: 400,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(SF R2-P0-4)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(bob_rec_pk), make_spl_token(m_pk, bob_pk, 0));

        // ema = $186 >= barrier ($185) > spot ($180) -> 0x82 rejected Custom(7008)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10 * day,
            t0 + 10 * day,
            180_000_000,
            10,
            186_000_000,
        );
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_nrb,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 SF ema>=barrier>spot rejected",
                vec![
                    (bob_pk, true, true),
                    (bob_usdc_pk, false, true),
                    (bob_rec_pk, false, true),
                    (bob_nr, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
            Err("Custom(7008)".to_string())
        );

        // [R3-P0-1] 0x82 on TEMPLATE_SHARK_FIN with ema == 0 -> Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10 * day,
            t0 + 10 * day,
            160_000_000,
            10,
            0,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 SF ema==0 rejected",
                vec![
                    (bob_pk, true, true),
                    (bob_usdc_pk, false, true),
                    (bob_rec_pk, false, true),
                    (bob_nr, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
            Err("Custom(7016)".to_string())
        );

        // [R3-P0-1] 0x82 with conf_bps = 300 (> 250) -> Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10 * day,
            t0 + 10 * day,
            160_000_000,
            300,
            160_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 SF conf_bps=300 rejected",
                vec![
                    (bob_pk, true, true),
                    (bob_usdc_pk, false, true),
                    (bob_rec_pk, false, true),
                    (bob_nr, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
            Err("Custom(7016)".to_string())
        );

        // [R3-P0-2] 0x82 with user_receipt_ata owned by another user (alice_pk) -> Custom(7005)
        let alice_sf_rec_pk = [0x8Au8; 32];
        store.insert(
            to_pk(alice_sf_rec_pk),
            make_spl_token(m_pk, alice_pk, 0),
        );
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 10 * day,
            t0 + 10 * day,
            160_000_000,
            10,
            160_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 foreign user_receipt_ata rejected",
                vec![
                    (bob_pk, true, true),
                    (bob_usdc_pk, false, true),
                    (alice_sf_rec_pk, false, true),
                    (bob_nr, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
            Err("Custom(7005)".to_string())
        );

        // 0x83 action=2 with ema == 0 rejected Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 15 * day,
            t0 + 15 * day,
            190_000_000,
            10,
            0,
        );
        let n83_ko = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_SHARK_FIN_KO,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 SF action=2 ema==0 rejected",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, false),
                    (global_pk, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                ],
                &ix_buf[..n83_ko],
            ),
            Err("Custom(7016)".to_string())
        );
    }

    // ========================================================================
    // [R2-P1-2]: < 30m near-expiry fixed digital mint triggers DigitalCliffFreeze (7012)
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 706u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (bob_nr, bob_nrb) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_rec_pk = [0x86u8; 32];
        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(bob_nr), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_SOL_AUTOCALLABLE,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 2,
                expiry_ts_s: t0 + 90 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 160_000_000,
                barrier_ki_micro: 115_000_000,
                coupon_bps: 750,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(AC R2-P1-2)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(bob_rec_pk), make_spl_token(m_pk, bob_pk, 0));

        let q1_ts =
            bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data).next_obs_ts_s;
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            q1_ts - 20 * 60,
            q1_ts - 20 * 60,
            150_000_000,
            10,
            150_000_000,
        );
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_nrb,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 DigitalCliffFreeze (<30m) rejected",
                vec![
                    (bob_pk, true, true),
                    (bob_usdc_pk, false, true),
                    (bob_rec_pk, false, true),
                    (bob_nr, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            ),
            Err("Custom(7012)".to_string())
        );
    }

    // ========================================================================
    // [R2-P1-3]: Range Accrual fixed cadence & pre-boundary feed_ts_s rejection
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 707u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_RANGE_ACCRUAL,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 30,
                expiry_ts_s: t0 + 30 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 175_000_000,
                barrier_ki_micro: 130_000_000,
                coupon_bps: 1_000,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(RA R2-P1-3)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );

        let n83_ra = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_AUTOCALL,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        // Pre-boundary feed_ts_s < next_obs_ts_s rejected Custom(7016)
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + day,
            t0 + day - 10,
            155_000_000,
            10,
            155_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 RA pre-boundary feed_ts rejected",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, false),
                    (global_pk, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                ],
                &ix_buf[..n83_ra],
            ),
            Err("Custom(7016)".to_string())
        );

        // Day 25 advances fixed cadence (obs_index=25, next_obs_ts_s=t0+26d), blocking +1s retry!
        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 25 * day,
            t0 + 25 * day,
            155_000_000,
            10,
            155_000_000,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x83 RA day-25 fixed cadence advance",
            vec![
                (admin_pk, true, false),
                (s_pk, false, true),
                (a_pk, false, false),
                (global_pk, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n83_ra],
        );
        let ra_s = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
        assert_eq!(ra_s.obs_index, 25);
        assert_eq!(ra_s.coupons_paid_count, 1);
        assert_eq!(ra_s.next_obs_ts_s, t0 + 26 * day);

        set_lazer_with_ema(
            &mut mollusk,
            &mut store,
            t0 + 25 * day + 1,
            t0 + 25 * day + 1,
            155_000_000,
            10,
            155_000_000,
        );
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x83 RA +1s compression rejected",
                vec![
                    (admin_pk, true, false),
                    (s_pk, false, true),
                    (a_pk, false, false),
                    (global_pk, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                ],
                &ix_buf[..n83_ra],
            ),
            Err("Custom(7020)".to_string())
        );
    }

    // ========================================================================
    // [R2-P1-4]: Secondary SPL holder with existing initialized NoteReceiptAccount
    //            (`shares_active == 0, shares_pledged_margin == 0`) redeems cleanly!
    // ========================================================================
    {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 708u64;
        let id_le = sid.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (alice_nr, alice_nrb) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let (bob_nr, bob_nrb) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let alice_rec_pk = [0x87u8; 32];
        let bob_rec_pk = [0x88u8; 32];
        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(alice_nr), make_sys_acct(0));
        store.insert(to_pk(bob_nr), make_sys_acct(0));

        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: TEMPLATE_BASIS_TRADE,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 1,
                expiry_ts_s: t0 + 30 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 0,
                barrier_ki_micro: 0,
                coupon_bps: 300,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x81 Create(Basis R2-P1-4)",
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));
        store.insert(to_pk(bob_rec_pk), make_spl_token(m_pk, bob_pk, 0));

        set_lazer_with_ema(&mut mollusk, &mut store, t0, t0, 150_000_000, 10, 150_000_000);
        for (user_pk, user_usdc, user_rec, user_nr, user_nrb, amt) in [
            (alice_pk, alice_usdc_pk, alice_rec_pk, alice_nr, alice_nrb, shares),
            (bob_pk, bob_usdc_pk, bob_rec_pk, bob_nr, bob_nrb, 5_000_000_000u64),
        ] {
            let n82 = encode_structured_ix(
                StructuredOpcode::MintStructuredNote,
                &MintNoteArgs {
                    shares_to_mint: amt,
                    max_total_debit_micro: amt * 2,
                    lazer_ed25519_ix: 0,
                    rfq_ed25519_ix: NO_ED25519_IX,
                    use_rfq: 0,
                    receipt_bump: user_nrb,
                    _pad: [0; 4],
                    rfq_nonce: 0,
                    rfq_expiry_ts_s: 0,
                    rfq_quote_spread_micro: 0,
                },
                &mut ix_buf,
            );
            let _ = exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x82 Mint(Basis R2-P1-4)",
                vec![
                    (user_pk, true, true),
                    (user_usdc, false, true),
                    (user_rec, false, true),
                    (user_nr, false, true),
                    (s_pk, false, true),
                    (a_pk, false, true),
                    (m_pk, false, true),
                    (v_pk, false, true),
                    (pool_pk, false, true),
                    (mg_pk, false, true),
                    (global_pk, false, true),
                    (ins_vault_pk, false, true),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (CLEARING_ID, false, false),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n82],
            );
        }

        // Bob redeems his 5B primary shares -> bob_nr stays initialized with shares_active == 0
        let n85_5b = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: 5_000_000_000,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 Bob primary redeem(R2-P1-4)",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (bob_rec_pk, false, true),
                (bob_nr, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85_5b],
        );
        let bob_nr_mid = *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(bob_nr)].data);
        assert_eq!(bob_nr_mid.shares_active, 0);
        assert_eq!(bob_nr_mid.shares_pledged_margin, 0);

        // Real Tokenkeg SPL transfer of 4B receipt tokens Alice -> Bob
        let mut xfer_ix = [0u8; 9];
        xfer_ix[0] = 3u8; // SPL Token Transfer
        xfer_ix[1..9].copy_from_slice(&4_000_000_000u64.to_le_bytes());
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            SPL_TOKEN_PROGRAM_ID,
            "Tokenkeg Transfer 4B Alice->Bob",
            vec![
                (alice_rec_pk, false, true),
                (bob_rec_pk, false, true),
                (alice_pk, true, false),
            ],
            &xfer_ix,
        );
        assert_eq!(read_spl_amount(&store, bob_rec_pk), 4_000_000_000);

        // Bob redeems 4B secondary SPL tokens cleanly using his existing initialized NoteReceiptAccount!
        let bob_pre = read_spl_amount(&store, bob_usdc_pk);
        let n85_4b = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: 4_000_000_000,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x85 Bob secondary SPL redeem(R2-P1-4)",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (bob_rec_pk, false, true),
                (bob_nr, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85_4b],
        );
        assert_eq!(read_spl_amount(&store, bob_rec_pk), 0);
        assert!(read_spl_amount(&store, bob_usdc_pk) > bob_pre);
    }
}

#[test]
fn mollusk_phase1_stage2b_round1_audit_adversarial_sbf() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let charlie_pk = [7u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let launch_mint_pk = [0x41u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(charlie_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x33u8; 32];
    let charlie_usdc_pk = [0x34u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(charlie_usdc_pk),
        make_spl_token(usdc_mint_pk, charlie_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 20_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let mut ix_buf = [0u8; 2048];
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let it_sz = core::mem::size_of::<RevealBidItem>();
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    let rev_sz = core::mem::size_of::<ChallengeMisbucketReveal>();

    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(S2B-R1)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.tee_enclave_signers = tee_signers;
        store.insert(to_pk(global_pk), g_acc);
    }

    // ------------------------------------------------------------------------
    // Case 1: [P0-8] 0x88 mandatory global_config + launch_mint != usdc_mint,
    //         [P0-3] monotonic bid_seq, [P0-1/P0-6] forged histogram rejected,
    //         [P0-2] clock.slot enforcement + late 0x8B anchors challenge_end,
    //         [P0-3/P0-7/P1-2/P1-3] 0x8C mode == 2 mis-bucketing slash,
    //         [P0-4/P0-5/P1-5/P2-3] fallback commit + exact 1.00x POL + 0x8E slippage
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let auc1_id = 3_101u64;
    let a1_le = auc1_id.to_le_bytes();
    let (auc1_pk, auc1_b) = derive_pda(&[SEED_FAIR_GENESIS, &a1_le], &STRUCTURED_ID).unwrap();
    let (auth1_pk, auth1_b) = derive_pda(&[SEED_AUCTION_AUTH, &a1_le], &STRUCTURED_ID).unwrap();
    let (uv1_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a1_le], &STRUCTURED_ID).unwrap();
    let (tv1_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a1_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc1_pk), make_sys_acct(0));
    store.insert(to_pk(auth1_pk), make_sys_acct(1));
    store.insert(to_pk(uv1_pk), make_sys_acct(0));
    store.insert(to_pk(tv1_pk), make_sys_acct(0));

    let init1 = InitGenesisArgs {
        auction_id: auc1_id,
        target_kind: GENESIS_TARGET_SPOT,
        bump: auc1_b,
        auth_bump: auth1_b,
        _pad: [0; 5],
        total_supply_lots: 1_000_000,
        anchor_floor_price_micro: 20_000,
        organic_quorum_micro: 10_000_000_000,
        max_bid_usdc_micro: 200_000_000_000,
        min_slot_delay: 10,
        vest_slots: 1_000,
        tee_bond_micro: 10_000_000_000,
        target_mint_or_market: launch_mint_pk,
    };
    let n88_1 = encode_structured_ix(StructuredOpcode::InitFairGenesisAuction, &init1, &mut ix_buf);
    // Missing global_config (only 11 accounts) -> NotEnoughAccountKeys
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x88 missing global_config",
            vec![
                (admin_pk, true, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (uv1_pk, false, true),
                (tv1_pk, false, true),
                (creator_tok_pk, false, true),
                (creator_usdc_pk, false, true),
                (launch_mint_pk, false, false),
                (usdc_mint_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n88_1],
        ),
        Err("NotEnoughAccountKeys".to_string())
    );
    // launch_mint == usdc_mint -> Custom(7010)
    let mut ix_same = [0u8; 256];
    let n88_same = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            target_mint_or_market: usdc_mint_pk,
            ..init1
        },
        &mut ix_same,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x88 launch_mint == usdc_mint",
            vec![
                (admin_pk, true, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (uv1_pk, false, true),
                (tv1_pk, false, true),
                (creator_usdc_pk, false, true),
                (creator_usdc_pk, false, true),
                (usdc_mint_pk, false, false),
                (usdc_mint_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (global_pk, false, false),
            ],
            &ix_same[..n88_same],
        ),
        Err("Custom(7010)".to_string())
    );

    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(S2B-R1 Case 1)",
        vec![
            (admin_pk, true, true),
            (auc1_pk, false, true),
            (auth1_pk, false, false),
            (uv1_pk, false, true),
            (tv1_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_1],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).pol_reserve_lots,
        200_000
    );

    // Alice commits seq=0 ($100k @ 200_000); Bob attempting duplicate seq=0 MUST fail Custom(7029)!
    let salt_a = [0x11u8; 32];
    let salt_b = [0x22u8; 32];
    let c_a = compute_bid_commit_hash(&auc1_pk, &alice_pk, 0, 200_000, 100_000_000_000, &salt_a);
    let (br_a_pk, br_a_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br_b_dup_pk, br_b_dup_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &bob_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));
    store.insert(to_pk(br_b_dup_pk), make_sys_acct(0));
    let n89_a = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: br_a_b,
            _pad: [0; 3],
            escrow_usdc_micro: 100_000_000_000,
            bid_commit: c_a,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit Alice seq=0",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (auc1_pk, false, true),
            (br_a_pk, false, true),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_a],
    );
    let n89_dup = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 0,
            receipt_bump: br_b_dup_b,
            _pad: [0; 3],
            escrow_usdc_micro: 50_000_000_000,
            bid_commit: [0x33u8; 32],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 duplicate bid_seq=0 rejected",
            vec![
                (bob_pk, true, true),
                (bob_usdc_pk, false, true),
                (auc1_pk, false, true),
                (br_b_dup_pk, false, true),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89_dup],
        ),
        Err("Custom(7029)".to_string())
    );

    // Bob commits seq=1 ($100k @ 200_000)
    let c_b = compute_bid_commit_hash(&auc1_pk, &bob_pk, 1, 200_000, 100_000_000_000, &salt_b);
    let (br_b_pk, br_b_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_b_pk), make_sys_acct(0));
    let n89_b = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 1,
            receipt_bump: br_b_b,
            _pad: [0; 3],
            escrow_usdc_micro: 100_000_000_000,
            bid_commit: c_b,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit Bob seq=1",
        vec![
            (bob_pk, true, true),
            (bob_usdc_pk, false, true),
            (auc1_pk, false, true),
            (br_b_pk, false, true),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_b],
    );

    // Mis-bucketed tree: Alice placed in WRONG bucket 0 instead of true bucket b_200k; Bob in true bucket b_200k
    let ticks1 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).bucket_tick_prices_micro;
    let b_200k = find_bucket_idx(&ticks1, 200_000).unwrap();
    assert!(b_200k > 0);
    let l0_mis = sum_tree_leaf_hash(&alice_pk, 0, 0, 100_000_000_000, &c_a);
    let l1_ok = sum_tree_leaf_hash(&bob_pk, 1, b_200k, 100_000_000_000, &c_b);
    let root_mis = sum_tree_node_hash(&l0_mis, 1, 100_000_000_000, &l1_ok, 1, 100_000_000_000);
    let vrf_slot = 1_200u64;

    // Sign for (0, 100B) + (b_200k, 100B), then first try submitting FORGED histogram [(b_200k, 200B)] -> Custom(7005)!
    write_genesis_vrf_sysvar(
        &mut store,
        &auc1_pk,
        vrf_slot,
        &root_mis,
        &[(0, 100_000_000_000), (b_200k, 100_000_000_000)],
        2,
        200_000_000_000,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    mollusk.sysvars.clock.slot = 1_200;
    let fin_forged = FinalizeP1Args {
        sum_tree_root: root_mis,
        root_total_escrow_micro: 200_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 2,
        ed25519_ix: 0,
        num_nonzero_buckets: 1,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let b_forged = FinalizeP1BucketEntry {
        bucket_idx: b_200k,
        _pad: [0; 7],
        amount_usdc_micro: 200_000_000_000,
    };
    let n8b_f = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_forged, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b_forged as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_f),
            e_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B forged histogram rejected",
            vec![
                (admin_pk, true, false),
                (auc1_pk, false, true),
                (global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b_f + e_sz],
        ),
        Err("Custom(7005)".to_string())
    );

    // Premature 0x8B at clock.slot = 1_199 < vrf_close_slot = 1_200 -> Custom(7025)!
    let fin_ok = FinalizeP1Args {
        sum_tree_root: root_mis,
        root_total_escrow_micro: 200_000_000_000,
        vrf_close_slot: vrf_slot,
        root_bid_count: 2,
        ed25519_ix: 0,
        num_nonzero_buckets: 2,
        _pad: [0; 2],
        below_floor_escrow_micro: 0,
    };
    let eb0 = FinalizeP1BucketEntry {
        bucket_idx: 0,
        _pad: [0; 7],
        amount_usdc_micro: 100_000_000_000,
    };
    let eb1 = FinalizeP1BucketEntry {
        bucket_idx: b_200k,
        _pad: [0; 7],
        amount_usdc_micro: 100_000_000_000,
    };
    let n8b_ok = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_ok, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &eb0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_ok),
            e_sz,
        );
        core::ptr::copy_nonoverlapping(
            &eb1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_ok + e_sz),
            e_sz,
        );
    }
    mollusk.sysvars.clock.slot = 1_199;
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B premature clock.slot rejected",
            vec![
                (admin_pk, true, false),
                (auc1_pk, false, true),
                (global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b_ok + 2 * e_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // Late 0x8B at clock.slot = 1_260 (with vrf_close_slot = 1_200) anchors challenge_end = 1_310 (full 50 slots!)
    mollusk.sysvars.clock.slot = 1_260;
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B late anchor challenge_end=1310",
        vec![
            (admin_pk, true, false),
            (auc1_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_ok + 2 * e_sz],
    );
    let auc1_p1 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data);
    assert_eq!(auc1_p1.challenge_end_slot, 1_310);
    assert_eq!(auc1_p1.p2_end_slot, 1_710);
    assert_eq!(auc1_p1.p2_reveal_end_slot, 1_820);
    assert_eq!(auc1_p1.vest_end_slot, 2_820);

    // 0x8C mode == 2 on Bob's HONEST bucket (b_200k) -> Custom(7031) (no false slash!)
    mollusk.sysvars.clock.slot = 1_270;
    let chal_bob = ChallengeTeeArgs {
        bid_seq: 1,
        claimed_bucket_idx: b_200k,
        proof_depth: 1,
        mode: 2,
        claimed_leaf_count: 1,
        claimed_escrow_micro: 100_000_000_000,
        leaf_index: 1,
        _pad2: 0,
    };
    let sib_l0 = SumTreeSibling {
        hash: l0_mis,
        count: 1,
        _pad: 0,
        sum_usdc_micro: 100_000_000_000,
    };
    let rev_bob = ChallengeMisbucketReveal {
        max_price_micro: 200_000,
        salt: salt_b,
    };
    let n8c_b = encode_structured_ix(StructuredOpcode::ChallengeTeeSettlement, &chal_bob, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib_l0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_b),
            sib_sz,
        );
        core::ptr::copy_nonoverlapping(
            &rev_bob as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_b + sib_sz),
            rev_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C(mode=2) honest bucket rejected",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (br_b_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_b + sib_sz + rev_sz],
        ),
        Err("Custom(7031)".to_string())
    );

    // 0x8C mode == 2 on Alice's MIS-BUCKETED leaf (claimed 0 != true b_200k) -> SLASHES TEE!
    let chal_alice = ChallengeTeeArgs {
        bid_seq: 0,
        claimed_bucket_idx: 0,
        proof_depth: 1,
        mode: 2,
        claimed_leaf_count: 1,
        claimed_escrow_micro: 100_000_000_000,
        leaf_index: 0,
        _pad2: 0,
    };
    let sib_l1 = SumTreeSibling {
        hash: l1_ok,
        count: 1,
        _pad: 0,
        sum_usdc_micro: 100_000_000_000,
    };
    let rev_alice = ChallengeMisbucketReveal {
        max_price_micro: 200_000,
        salt: salt_a,
    };
    let n8c_a =
        encode_structured_ix(StructuredOpcode::ChallengeTeeSettlement, &chal_alice, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib_l1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_a),
            sib_sz,
        );
        core::ptr::copy_nonoverlapping(
            &rev_alice as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_a + sib_sz),
            rev_sz,
        );
    }
    let alice_pre_bounty = read_spl_amount(&store, alice_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8C(mode=2) mis-bucketing slash",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (auc1_pk, false, true),
            (auth1_pk, false, false),
            (br_a_pk, false, false),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8c_a + sib_sz + rev_sz],
    );
    assert_eq!(
        read_spl_amount(&store, alice_usdc_pk) - alice_pre_bounty,
        5_000_000_000
    );
    let auc1_slashed = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data);
    assert_eq!(auc1_slashed.phase, GENESIS_PHASE_TEE_FALLBACK_REVEAL);
    assert_eq!(auc1_slashed.p1_supply_lots, 0);
    assert_eq!(auc1_slashed.p2_supply_lots, 800_000);
    assert_eq!(auc1_slashed.price_histogram_usdc, [0u64; 128]);

    // [P1-3] Charlie commits seq=2 during TEE_FALLBACK_REVEAL (< p2_end_slot = 1_710) -> SUCCEEDS!
    let salt_c = [0x33u8; 32];
    let c_c = compute_bid_commit_hash(&auc1_pk, &charlie_pk, 2, 200_000, 100_000_000_000, &salt_c);
    let (br_c_pk, br_c_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &charlie_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_c_pk), make_sys_acct(0));
    let n89_c = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 2,
            receipt_bump: br_c_b,
            _pad: [0; 3],
            escrow_usdc_micro: 100_000_000_000,
            bid_commit: c_c,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit during TEE_FALLBACK_REVEAL",
        vec![
            (charlie_pk, true, true),
            (charlie_usdc_pk, false, true),
            (auc1_pk, false, true),
            (br_c_pk, false, true),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_c],
    );

    // Settle all 3 bids at slot 1_720 (>= p2_end_slot = 1_710) -> 100% of auctionable supply sold,
    // POL opens at EXACT 1.00x parity (pol_token_lots >= 200_000, excess routed to treasury_usdc_micro),
    // and 0x8E rejects aggressive min_usdc_out_micro with Custom(7013)!
    mollusk.sysvars.clock.slot = 1_720;
    let items3 = [
        RevealBidItem {
            bid_seq: 0,
            _pad: [0; 4],
            max_price_micro: 200_000,
            salt: salt_a,
        },
        RevealBidItem {
            bid_seq: 1,
            _pad: [0; 4],
            max_price_micro: 200_000,
            salt: salt_b,
        },
        RevealBidItem {
            bid_seq: 2,
            _pad: [0; 4],
            max_price_micro: 200_000,
            salt: salt_c,
        },
    ];
    let n8d_set = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 3,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        for (idx, it) in items3.iter().enumerate() {
            core::ptr::copy_nonoverlapping(
                it as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_set + idx * it_sz),
                it_sz,
            );
        }
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(2) Fallback 100%-sold exact 1.00x POL",
        vec![
            (admin_pk, true, false),
            (auc1_pk, false, true),
            (auth1_pk, false, false),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (alice_usdc_pk, false, true),
            (br_b_pk, false, true),
            (bob_usdc_pk, false, true),
            (br_c_pk, false, true),
            (charlie_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_set + 3 * it_sz],
    );
    let auc1_set = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data);
    assert_eq!(auc1_set.phase, GENESIS_PHASE_SETTLED);
    assert!(auc1_set.pol_token_lots >= 200_000);
    assert_eq!(
        auc1_set.pol_usdc_micro,
        auc1_set.pol_token_lots * auc1_set.last_clearing_price_micro
    );
    assert!(auc1_set.treasury_usdc_micro > 0);
    assert_eq!(
        read_spl_amount(&store, uv1_pk),
        auc1_set.pol_usdc_micro + auc1_set.treasury_usdc_micro
    );

    // 0x8E slippage guard -> Custom(7013)
    let n8e_slip = encode_structured_ix(
        StructuredOpcode::EarlySellGenesisAllocation,
        &EarlySellArgs {
            bid_seq: 0,
            _pad: [0; 4],
            lots_to_sell: 10_000,
            min_usdc_out_micro: 99_999_999_999,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8E slippage guard rejected",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (br_a_pk, false, true),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8e_slip],
        ),
        Err("Custom(7013)".to_string())
    );

    // ------------------------------------------------------------------------
    // Case 2: [P1-4] Permissionless TEE offline timeout (0x8D finalize_epoch = 5)
    //         AND [P1-1] 0x90 token reclaim on ABORTED with tee_bond_micro == 0
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let auc2_id = 3_102u64;
    let a2_le = auc2_id.to_le_bytes();
    let (auc2_pk, auc2_b) = derive_pda(&[SEED_FAIR_GENESIS, &a2_le], &STRUCTURED_ID).unwrap();
    let (auth2_pk, auth2_b) = derive_pda(&[SEED_AUCTION_AUTH, &a2_le], &STRUCTURED_ID).unwrap();
    let (uv2_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    let (tv2_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &a2_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc2_pk), make_sys_acct(0));
    store.insert(to_pk(auth2_pk), make_sys_acct(1));
    store.insert(to_pk(uv2_pk), make_sys_acct(0));
    store.insert(to_pk(tv2_pk), make_sys_acct(0));

    let n88_2 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: auc2_id,
            bump: auc2_b,
            auth_bump: auth2_b,
            tee_bond_micro: 6_000_000_000,
            ..init1
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(TEE Offline Timeout)",
        vec![
            (admin_pk, true, true),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (tv2_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_2],
    );
    let n8d_to = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 5,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // At w_max_slot + 50 (1_320), timeout MUST fail Custom(7025)
    mollusk.sysvars.clock.slot = 1_320;
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(5) timeout too early",
            vec![
                (bob_pk, true, false),
                (auc2_pk, false, true),
                (auth2_pk, false, false),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (bob_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_to],
        ),
        Err("Custom(7025)".to_string())
    );
    // At w_max_slot + 51 (1_321), Bob triggers timeout -> 50% ($3k) bounty, enters TEE_FALLBACK_REVEAL
    mollusk.sysvars.clock.slot = 1_321;
    let bob_pre_to = read_spl_amount(&store, bob_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(5) TEE offline timeout slash",
        vec![
            (bob_pk, true, false),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_to],
    );
    assert_eq!(
        read_spl_amount(&store, bob_usdc_pk) - bob_pre_to,
        3_000_000_000
    );
    let auc2_to = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data);
    assert_eq!(auc2_to.phase, GENESIS_PHASE_TEE_FALLBACK_REVEAL);
    assert_eq!(auc2_to.tee_slashed, 1);
    assert_eq!(auc2_to.p2_supply_lots, 800_000);

    // Abort 0-bid auction2 past its new p2_end_slot (1_721), then creator reclaims 1M launch tokens via 0x90
    // even though tee_bond_micro == 0 and tee_slashed == 1!
    mollusk.sysvars.clock.slot = auc2_to.p2_end_slot;
    let n8d_ab2 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFF) abort timed-out 0-bid auction",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8d_ab2],
    );
    let creator_tok_pre = read_spl_amount(&store, creator_tok_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 creator token reclaim w/ bond=0 & slashed=1",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (tv2_pk, false, true),
            (creator_tok_pk, false, true),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, creator_tok_pk) - creator_tok_pre,
        1_000_000
    );
    assert_eq!(read_spl_amount(&store, tv2_pk), 0);
}

#[test]
fn mollusk_p0_p1_round2_adversarial_regressions_sbf() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = mollusk.sysvars.clock.unix_timestamp;
    let day = 86_400i64;
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let lazer_signer = [0x77u8; 32];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    let mut jito_acct = make_prog_acct(to_pk(SYSTEM_PROGRAM_ID), 8, 1);
    jito_acct.data[0..2].copy_from_slice(&10_500u16.to_le_bytes());
    store.insert(to_pk(jito_pool_pk), jito_acct);

    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x33u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 5_000_000_000_000),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(Round2)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );

    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 40_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let set_lazer = |mollusk: &mut Mollusk,
                     store: &mut BTreeMap<SbfPubkey, Account>,
                     now_ts_s: i64,
                     feed_ts_s: i64,
                     spot: u64,
                     conf_bps: u16| {
        mollusk.sysvars.clock.unix_timestamp = now_ts_s;
        let msg = build_lazer_message((feed_ts_s as u64) * 1_000_000, 6, spot, conf_bps);
        let mut ed = [0u8; 256];
        let len = write_ed25519_ix_data(
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let mut sys_acct = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..len],
            &mut sys_acct.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_acct);
    };

    // Init LinearPerp Market 0 (SOL-PERP, risk_group_id = 0, feed_id = 6) + Backstop MLP vault
    let market_id = 0u16;
    let (mkt_pk, mkt_bump) =
        derive_pda(&[SEED_MARKET_STATE, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (slab_pk, slab_bump) =
        derive_pda(&[SEED_SLAB, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (mkt_vault_pk, mkt_vault_bump) =
        derive_pda(&[SEED_MARKET_VAULT, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &market_id.to_le_bytes(),
        ],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(
        to_pk(mkt_pk),
        make_prog_acct(to_pk(CLEARING_ID), MARKET_STATE_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(slab_pk),
        make_prog_acct(to_pk(CLEARING_ID), ORDERBOOK_SLAB_SIZE, 100_000_000),
    );
    store.insert(to_pk(mkt_vault_pk), make_sys_acct(0));
    store.insert(
        to_pk(mlp_pk),
        make_prog_acct(to_pk(CLEARING_ID), LIQUIDITY_VAULT_SIZE, 3_000_000),
    );

    let n1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: mkt_bump,
            vault_bump: mkt_vault_bump,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: -2,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 150,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 10_000_000_000,
            resolution_spec_hash: [0u8; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x01 InitMarketAndSlab(Round2)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (mkt_pk, false, true),
            (slab_pk, false, true),
            (mkt_vault_pk, false, true),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n1],
    );

    let n5 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitOrFundLiquidityVault,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: mlp_bump,
            market_id,
            max_single_market_cap_bps: 200,
            max_group_cap_bps: 600,
            max_utilization_bps: 8_000,
            cooldown_seconds: 1,
            deposit_amount_micro_usdc: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x05 InitOrFundLiquidityVault(Round2)",
        vec![
            (admin_pk, true, false),
            (global_pk, false, false),
            (mlp_pk, false, true),
        ],
        &ix_buf[..n5],
    );

    let sync_args = SyncLazerArgs {
        feed_count: 1,
        ed25519_ix_idx: 0,
    };

    // =========================================================================
    // [Test 1 / P0] `CollateralExt` (`0x4B`/`0x42`/`0x20`) live MTM on `StructuredNoteSeries`
    // - Reverse Convertible (`K = $135`) minted at SOL = $150 (`nav = $1.00`, 300 shares -> `$270` pledged w/ 10% HC)
    // - Alice buys 1 long perp lot @ $150, withdraws cash down to ~$9.92
    // - Advance clock +10s (bypass <=2s twist clamp) and crash SOL -80% ($150 -> $30) via 0x02
    // - Live conservative MTM values RC at ~$0.222/sh (`~$60` w/ HC) instead of stale par `$270`:
    //   1) `0x42` USDC withdraw FAILS `InsufficientMargin` (`Custom(6002)`)
    //   2) `0x20` liquidation SUCCEEDS (closes insolvent position; previously would fail AccountHealthy)
    //   3) `0x4B` Pledge on expired series FAILS `OptionSeriesExpired` (`Custom(6032)`)
    // =========================================================================
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0x21u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    let n80 = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 1,
            risk_group_id: 0,
            bump: pool_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 25_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x80 InitOpAmmPool(Test1)",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80],
    );

    let sid = 77u64;
    let id_le = sid.to_le_bytes();
    let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
    let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
    let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
    let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
    let (mg_pk, _) =
        derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    let (nr_pk, nr_b) = derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let alice_rec_pk = [0x82u8; 32];
    store.insert(to_pk(s_pk), make_sys_acct(0));
    store.insert(to_pk(a_pk), make_sys_acct(0));
    store.insert(to_pk(m_pk), make_sys_acct(0));
    store.insert(to_pk(v_pk), make_sys_acct(0));
    store.insert(to_pk(mg_pk), make_sys_acct(0));
    store.insert(to_pk(nr_pk), make_sys_acct(0));

    let rc_shares = 300_000_000u64;
    let seed = 50_000_000_000u64;
    let series_expiry = t0 + 30 * day;
    let n81 = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &CreateSeriesArgs {
            series_id: sid,
            template_kind: TEMPLATE_REVERSE_CONVERTIBLE,
            series_type: 0,
            leg_count: 0,
            risk_group_id: 0,
            bump: s_b,
            auth_bump: a_b,
            mint_bump: m_b,
            obs_count: 1,
            expiry_ts_s: series_expiry,
            cliff_vest_s: 7 * day,
            strike_price_micro: 135_000_000,
            barrier_ki_micro: 0,
            coupon_bps: 600,
            pyth_lazer_feed_id: 6,
            seed_usdc_micro: seed,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x81 Create(RC Test1)",
        vec![
            (admin_pk, true, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (creator_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mg_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81],
    );
    store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));
    set_lazer(&mut mollusk, &mut store, t0, t0, 150_000_000, 10);

    let n82 = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: rc_shares,
            max_total_debit_micro: rc_shares * 2,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: nr_b,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x82 Mint(RC Test1)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (pool_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n82],
    );

    // Alice + Bob open MarginAccounts (subaccount 0) via 0x42 DepositMargin
    let (alice_m_pk, _) =
        derive_pda(&[SEED_MARGIN, &alice_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    let (bob_m_pk, _) =
        derive_pda(&[SEED_MARGIN, &bob_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    store.insert(to_pk(alice_m_pk), make_sys_acct(0));
    store.insert(to_pk(bob_m_pk), make_sys_acct(0));
    for (signer, ata, m_acct, amt, lbl) in [
        (alice_pk, alice_usdc_pk, alice_m_pk, 20_000_000u64, "0x42 Deposit Alice $20"),
        (bob_pk, bob_usdc_pk, bob_m_pk, 500_000_000u64, "0x42 Deposit Bob $500"),
    ] {
        let nd = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: amt,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            lbl,
            vec![
                (signer, true, true),
                (global_pk, false, true),
                (m_acct, false, true),
                (ata, false, true),
                (ins_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..nd],
        );
    }

    // Open genuine 1-lot long SOL-PERP for Alice @ $150 via 0x30 (Bob ask) + 0x40 (Alice buy)
    // before 0x02 empties D_eff on an otherwise-empty book.
    let (tick_150, tick_151) = {
        let sl = bytemuck::from_bytes::<OrderbookSlab>(&store[&to_pk(slab_pk)].data);
        let ts = sl.header.tick_size_micro_usdc.max(1) as i64;
        let bgt = sl.header.base_global_tick;
        (
            ((150_000_000i64 / ts) - bgt) as u16,
            ((151_000_000i64 / ts) - bgt) as u16,
        )
    };
    let n30 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 0,
            is_no: 0,
            price_bps: tick_150,
            qty_lots: 1,
            client_id: 1,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x30 Bob Ask 1 lot @ $150",
        vec![
            (bob_pk, true, false),
            (global_pk, false, false),
            (mkt_pk, false, true),
            (slab_pk, false, true),
            (bob_m_pk, false, true),
        ],
        &ix_buf[..n30],
    );
    let n40 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: tick_151,
            max_lots: 1,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x40 Alice Buy 1 lot @ $150",
        vec![
            (alice_pk, true, false),
            (global_pk, false, true),
            (mkt_pk, false, true),
            (slab_pk, false, true),
            (alice_m_pk, false, true),
            (bob_m_pk, false, true),
        ],
        &ix_buf[..n40],
    );
    assert_eq!(
        bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(alice_m_pk)].data)
            .perp_positions[0]
            .base_lots,
        1
    );

    // Sync SOL @ $150 via 0x02 at t0 before 0x4B Pledge
    set_lazer(&mut mollusk, &mut store, t0, t0, 150_000_000, 10);
    let n2_a = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &sync_args,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x02 SyncPythLazerAndJito($150)",
        vec![
            (admin_pk, true, false),
            (global_pk, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_pk, false, false),
            (mkt_pk, false, true),
            (slab_pk, false, true),
        ],
        &ix_buf[..n2_a],
    );

    // Alice pledges 300M RC shares via 0x4B (~$270 pledged value w/ 10% HC @ SOL=$150)
    let (ce_pk, ce_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &alice_m_pk], &CLEARING_ID).unwrap();
    let (cv_pk, cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &m_pk], &CLEARING_ID).unwrap();
    store.insert(to_pk(ce_pk), make_sys_acct(0));
    store.insert(to_pk(cv_pk), make_sys_acct(0));

    let mut pl = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl.source_kind = COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL;
    pl.bump = ce_bump;
    pl.vault_bump = cv_bump;
    pl.haircut_bps_hint = 1_000;
    pl.amount = rc_shares;
    let npl = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &pl,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x4B Pledge RC(Test1)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (alice_m_pk, false, true),
            (ce_pk, false, true),
            (m_pk, false, false),
            (s_pk, false, false),
            (alice_rec_pk, false, true),
            (cv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (mkt_pk, false, false),
        ],
        &ix_buf[..npl],
    );
    let ce_init = *bytemuck::from_bytes::<CollateralExt>(&store[&to_pk(ce_pk)].data);
    assert!(
        (269_000_000..=271_000_000).contains(&ce_init.collateral_value_micro),
        "unexpected initial RC collateral value: {}",
        ce_init.collateral_value_micro
    );

    // Alice withdraws $10 cash via 0x42 while SOL = $150 (cash drops to ~$9.92; backed by RC collateral)
    let n_wd_10 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 10_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x42 Withdraw $10 pre-crash",
        vec![
            (alice_pk, true, true),
            (global_pk, false, true),
            (alice_m_pk, false, true),
            (alice_usdc_pk, false, true),
            (ins_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (mkt_pk, false, false),
            (ce_pk, false, true),
            (s_pk, false, false),
        ],
        &ix_buf[..n_wd_10],
    );

    // Crash SOL spot -80% ($150 -> $30) after +10s (dt_s > 2 avoids 25% twist clamp)
    let t1 = t0 + 10;
    set_lazer(&mut mollusk, &mut store, t1, t1, 30_000_000, 10);
    let n2_b = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &sync_args,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x02 SyncPythLazerAndJito(-80% crash @ $30)",
        vec![
            (admin_pk, true, false),
            (global_pk, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_pk, false, false),
            (mkt_pk, false, true),
            (slab_pk, false, true),
        ],
        &ix_buf[..n2_b],
    );

    // (1) `0x42` USDC withdraw MUST FAIL InsufficientMargin (6002) using live MTM (`~$60`, NOT stale `$270`)!
    let n_wd_5 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 5_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x42 Withdraw post-crash blocked (live MTM)",
            vec![
                (alice_pk, true, true),
                (global_pk, false, true),
                (alice_m_pk, false, true),
                (alice_usdc_pk, false, true),
                (ins_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (mkt_pk, false, false),
                (ce_pk, false, true),
                (s_pk, false, false),
            ],
            &ix_buf[..n_wd_5],
        ),
        Err("Custom(6002)".to_string())
    );

    // (2) `0x20` Liquidation MUST SUCCEED and sync live RC collateral value (`<= $65`, NOT stale `$270`)!
    let n_liq = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &zeroed_pod_struct::<LiquidateArgs>(),
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x20 LiquidatePartialSpan post-crash",
        vec![
            (bob_pk, true, false),
            (global_pk, false, true),
            (mkt_pk, false, true),
            (slab_pk, false, true),
            (alice_m_pk, false, true),
            (bob_m_pk, false, true),
            (mlp_pk, false, true),
            (ce_pk, false, true),
            (s_pk, false, false),
        ],
        &ix_buf[..n_liq],
    );
    let ce_post_liq = *bytemuck::from_bytes::<CollateralExt>(&store[&to_pk(ce_pk)].data);
    assert!(
        ce_post_liq.collateral_value_micro <= 65_000_000,
        "expected live crashed RC collateral <= $65, got {}",
        ce_post_liq.collateral_value_micro
    );
    assert_eq!(
        bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(alice_m_pk)].data)
            .perp_positions[0]
            .base_lots,
        0
    );

    // (3) Pledging an expired StructuredNoteSeries via `0x4B` MUST FAIL OptionSeriesExpired (6032)!
    let (bob_ce_pk, bob_ce_b) =
        derive_pda(&[SEED_COLLATERAL_EXT, &bob_m_pk], &CLEARING_ID).unwrap();
    let bob_rec_pk = [0x83u8; 32];
    store.insert(to_pk(bob_ce_pk), make_sys_acct(0));
    store.insert(to_pk(bob_rec_pk), make_spl_token(m_pk, bob_pk, 10_000_000));
    let t_exp = series_expiry + 5;
    set_lazer(&mut mollusk, &mut store, t_exp, t_exp, 150_000_000, 10);
    let n2_c = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &sync_args,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x02 SyncPythLazerAndJito(post-expiry)",
        vec![
            (admin_pk, true, false),
            (global_pk, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_pk, false, false),
            (mkt_pk, false, true),
            (slab_pk, false, true),
        ],
        &ix_buf[..n2_c],
    );
    let mut pl_exp = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_exp.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_exp.source_kind = COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL;
    pl_exp.bump = bob_ce_b;
    pl_exp.vault_bump = cv_bump;
    pl_exp.haircut_bps_hint = 1_000;
    pl_exp.amount = 10_000_000;
    let npl_exp = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &pl_exp,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x4B Pledge expired series rejected",
            vec![
                (global_pk, false, false),
                (bob_pk, true, true),
                (bob_m_pk, false, true),
                (bob_ce_pk, false, true),
                (m_pk, false, false),
                (s_pk, false, false),
                (bob_rec_pk, false, true),
                (cv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (mkt_pk, false, false),
            ],
            &ix_buf[..npl_exp],
        ),
        Err("Custom(6032)".to_string())
    );

    // =========================================================================
    // [Test 2 / P1] `TrancheVaultState` `0x35 ExecuteWithdraw` never burns 100% shares
    // when vault `liquid_usdc_balance` < withdrawal quote!
    // - Deposit $1,000 into `mUSD-Senior`
    // - Request withdraw 500M shares (`$500`), deploy `$900` leaving `$100` liquid USDC
    // - `0x35 ExecuteWithdraw` pays `<= $100`, burns only `~101M` shares, preserves `~399M`
    //   unburned shares on PENDING ticket!
    // - Drain liquid USDC to `0` -> second `0x35 ExecuteWithdraw` FAILS `InsufficientVaultLiquidity` (`6028`)!
    // =========================================================================
    let kind = TRANCHE_MUSD_SENIOR;
    let (tv_pk, tv_b) = derive_pda(&[SEED_TRANCHE_VAULT, &[kind]], &CLEARING_ID).unwrap();
    let (uv_pk, uv_b) =
        derive_pda(&[SEED_TRANCHE_TOKEN_VAULT, &[kind]], &CLEARING_ID).unwrap();
    let (rm_pk, rm_b) =
        derive_pda(&[SEED_TRANCHE_RECEIPT_MINT, &[kind]], &CLEARING_ID).unwrap();
    let (qe_pk, qe_b) =
        derive_pda(&[SEED_TRANCHE_QUEUE_ESCROW, &[kind]], &CLEARING_ID).unwrap();
    store.insert(to_pk(tv_pk), make_sys_acct(0));
    store.insert(to_pk(uv_pk), make_sys_acct(0));
    store.insert(to_pk(rm_pk), make_sys_acct(0));
    store.insert(to_pk(qe_pk), make_sys_acct(0));

    let mut tv_args = zeroed_pod_struct::<InitTrancheVaultArgs>();
    tv_args.tranche_kind = kind;
    tv_args.allow_deposit = 1;
    tv_args.bump = tv_b;
    tv_args.token_vault_bump = uv_b;
    tv_args.receipt_mint_bump = rm_b;
    tv_args.queue_escrow_bump = qe_b;
    tv_args.override_notice_sec = 3_600;
    tv_args.override_epoch_sec = 86_400;
    tv_args.initial_seed_usdc_micro = 0;
    let n_tv = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitTrancheVault,
        &tv_args,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x0B InitTrancheVault(Senior Test2)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (tv_pk, false, true),
            (usdc_mint_pk, false, false),
            (uv_pk, false, true),
            (rm_pk, false, true),
            (qe_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (creator_usdc_pk, false, true),
        ],
        &ix_buf[..n_tv],
    );

    let alice_sen_pk = [0x46u8; 32];
    store.insert(to_pk(alice_sen_pk), make_spl_token(rm_pk, alice_pk, 0));

    let mut dep_s = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_s.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_s.tranche_kind = kind;
    dep_s.amount_or_shares = 1_000_000_000;
    let n_ds = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_s,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x35 Deposit Senior $1,000",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (tv_pk, false, true),
            (alice_usdc_pk, false, true),
            (uv_pk, false, true),
            (rm_pk, false, true),
            (alice_sen_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_ds],
    );

    let (t1_pk, t1_b) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tv_pk, &alice_pk, &1u64.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(t1_pk), make_sys_acct(0));
    let mut rw_s = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw_s.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw_s.tranche_kind = kind;
    rw_s.ticket_id = 1;
    rw_s.amount_or_shares = 500_000_000;
    rw_s.bump = t1_b;
    let n_rws = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw_s,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x35 RequestWithdraw 500M shares",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (tv_pk, false, true),
            (t1_pk, false, true),
            (alice_sen_pk, false, true),
            (qe_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_rws],
    );

    // [P1-2]: `0x35:4` ticket_id = 0 and 1 MUST be rejected on mUSD-Senior (`InvalidTrancheKind = 6034`),
    // while ticket_id = 4 enforces <= 15.0% SOL basis covenant ($150 on $1,000)!
    let mut lk_s = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    lk_s.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    lk_s.tranche_kind = kind;
    lk_s.amount_or_shares = 150_000_000;
    for bad_tid in [0u64, 1u64] {
        lk_s.ticket_id = bad_tid;
        let n_bad = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &lk_s,
            &mut ix_buf,
        )
        .unwrap();
        assert_eq!(
            try_exec_sbf(
                &mollusk,
                &mut store,
                CLEARING_ID,
                "0x35 LockOrReleaseCpi ticket_id=0/1 rejected on Senior",
                vec![
                    (global_pk, false, false),
                    (admin_pk, true, false),
                    (tv_pk, false, true),
                ],
                &ix_buf[..n_bad],
            ),
            Err("Custom(6034)".to_string())
        );
    }
    lk_s.ticket_id = 4;
    let n_lks = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &lk_s,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x35 Senior SOL basis $150 (15%)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pk, false, true),
        ],
        &ix_buf[..n_lks],
    );
    store
        .get_mut(&to_pk(uv_pk))
        .unwrap()
        .data[64..72]
        .copy_from_slice(&100_000_000u64.to_le_bytes());

    mollusk.sysvars.clock.unix_timestamp += 4_000;
    let alice_pre_wd = read_spl_amount(&store, alice_usdc_pk);
    let mut ew_s = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    ew_s.sub_op = TRANCHE_SUBOP_EXECUTE_WITHDRAW;
    ew_s.tranche_kind = kind;
    let n_ews = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &ew_s,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x35 ExecuteWithdraw partial($100 liquid)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, false),
            (tv_pk, false, true),
            (t1_pk, false, true),
            (qe_pk, false, true),
            (rm_pk, false, true),
            (uv_pk, false, true),
            (alice_usdc_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_ews],
    );
    let paid_usdc = read_spl_amount(&store, alice_usdc_pk) - alice_pre_wd;
    assert!(
        (98_000_000..=100_000_000).contains(&paid_usdc),
        "expected ~$100 payout capped by liquid_usdc, got {paid_usdc}"
    );
    let ticket_post = *bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t1_pk)].data);
    assert_eq!(ticket_post.status, TICKET_STATUS_PENDING);
    assert!(
        (350_000_000..=410_000_000).contains(&ticket_post.shares.to_u128()),
        "expected ~375M-400M unburned shares preserved on ticket, got {}",
        ticket_post.shares.to_u128()
    );
    assert_eq!(
        read_spl_amount(&store, qe_pk) as u128,
        ticket_post.shares.to_u128()
    );

    // Drain remaining liquid USDC to 0 and advance to next epoch -> ExecuteWithdraw MUST FAIL InsufficientVaultLiquidity (6028)
    mollusk.sysvars.clock.unix_timestamp += 86_400;
    store
        .get_mut(&to_pk(uv_pk))
        .unwrap()
        .data[64..72]
        .copy_from_slice(&0u64.to_le_bytes());
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "0x35 ExecuteWithdraw w/ 0 liquid rejected",
            vec![
                (global_pk, false, false),
                (alice_pk, true, false),
                (tv_pk, false, true),
                (t1_pk, false, true),
                (qe_pk, false, true),
                (rm_pk, false, true),
                (uv_pk, false, true),
                (alice_usdc_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_ews],
        ),
        Err("Custom(6028)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t1_pk)].data)
            .shares
            .to_u128(),
        ticket_post.shares.to_u128()
    );
}

#[test]
fn mollusk_stage2b_round2_audit_adversarial_sbf() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let charlie_pk = [9u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [17u8; 32];
    let launch_mint_pk = [0x41u8; 32];
    let creator_tok_pk = [0x42u8; 32];
    let creator_usdc_pk = [0x31u8; 32];
    let alice_usdc_pk = [0x32u8; 32];
    let bob_usdc_pk = [0x33u8; 32];
    let charlie_usdc_pk = [0x34u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(charlie_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 20_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(charlie_usdc_pk),
        make_spl_token(usdc_mint_pk, charlie_pk, 500_000_000_000),
    );

    let mut ix_buf = [0u8; 2048];
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    let rev_sz = core::mem::size_of::<ChallengeMisbucketReveal>();
    let it_sz = core::mem::size_of::<RevealBidItem>();

    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(s2b-r2)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let mut g_acct = store[&to_pk(global_pk)].clone();
        bytemuck::from_bytes_mut::<GlobalConfig>(&mut g_acct.data).tee_enclave_signers =
            tee_signers;
        store.insert(to_pk(global_pk), g_acct);
    }

    // ------------------------------------------------------------------------
    // 1. [P2-2] 0x88 rejects total_supply_lots == 4 (pol_reserve_lots == 0)
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let id1 = 4_001u64;
    let id1_le = id1.to_le_bytes();
    let (auc1_pk, auc1_b) = derive_pda(&[SEED_FAIR_GENESIS, &id1_le], &STRUCTURED_ID).unwrap();
    let (auth1_pk, auth1_b) = derive_pda(&[SEED_AUCTION_AUTH, &id1_le], &STRUCTURED_ID).unwrap();
    let (uv1_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id1_le], &STRUCTURED_ID).unwrap();
    let (tv1_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id1_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc1_pk), make_sys_acct(0));
    store.insert(to_pk(auth1_pk), make_sys_acct(1));
    store.insert(to_pk(uv1_pk), make_sys_acct(0));
    store.insert(to_pk(tv1_pk), make_sys_acct(0));

    let n88_bad = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id1,
            target_kind: GENESIS_TARGET_PREDICTION,
            bump: auc1_b,
            auth_bump: auth1_b,
            _pad: [0; 5],
            total_supply_lots: 4,
            anchor_floor_price_micro: 100_000,
            organic_quorum_micro: 5_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 500,
            tee_bond_micro: 4_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x88 total_supply_lots == 4 rejected",
            vec![
                (admin_pk, true, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (uv1_pk, false, true),
                (tv1_pk, false, true),
                (creator_tok_pk, false, true),
                (creator_usdc_pk, false, true),
                (launch_mint_pk, false, false),
                (usdc_mint_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (global_pk, false, false),
            ],
            &ix_buf[..n88_bad],
        ),
        Err("Custom(7010)".to_string())
    );

    // ------------------------------------------------------------------------
    // 2. [P0-2 & P2-1] Prediction auction: reject zero-price upper bucket 127,
    //    accept sealed below-floor bid via `below_floor_escrow_micro`, and prove
    //    `0x8C mode == 2` CANNOT false-slash honest TEE!
    // ------------------------------------------------------------------------
    let n88_1 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id1,
            target_kind: GENESIS_TARGET_PREDICTION,
            bump: auc1_b,
            auth_bump: auth1_b,
            _pad: [0; 5],
            total_supply_lots: 100_000,
            anchor_floor_price_micro: 100_000,
            organic_quorum_micro: 5_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 500,
            tee_bond_micro: 4_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(Prediction s2b-r2)",
        vec![
            (admin_pk, true, true),
            (auc1_pk, false, true),
            (auth1_pk, false, false),
            (uv1_pk, false, true),
            (tv1_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_1],
    );

    let esc_bf = 10_000_000_000u64;
    let esc_ok = 20_000_000_000u64;
    let salt_bf = [0xD1u8; 32];
    let salt_ok = [0xD2u8; 32];
    let c_bf = compute_bid_commit_hash(&auc1_pk, &alice_pk, 0, 50_000, esc_bf, &salt_bf); // < $0.10 floor
    let c_ok = compute_bid_commit_hash(&auc1_pk, &bob_pk, 1, 500_000, esc_ok, &salt_ok);
    let (br_bf_pk, br_bf_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br_ok_pk, br_ok_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_bf_pk), make_sys_acct(0));
    store.insert(to_pk(br_ok_pk), make_sys_acct(0));
    for (pk, ata, br, seq, b, esc, cm) in [
        (alice_pk, alice_usdc_pk, br_bf_pk, 0u32, br_bf_b, esc_bf, c_bf),
        (bob_pk, bob_usdc_pk, br_ok_pk, 1u32, br_ok_b, esc_ok, c_ok),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: b,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: cm,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit(s2b-r2 auc1)",
            vec![
                (pk, true, true),
                (ata, false, true),
                (auc1_pk, false, true),
                (br, false, true),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }

    let ticks1 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).bucket_tick_prices_micro;
    assert_eq!(ticks1[127], 0);
    let b_bob1 = find_bucket_idx(&ticks1, 500_000).unwrap();
    let l0_bf = sum_tree_leaf_hash(&alice_pk, 0, BUCKET_IDX_BELOW_FLOOR, esc_bf, &c_bf);
    let l1_ok = sum_tree_leaf_hash(&bob_pk, 1, b_bob1, esc_ok, &c_ok);
    let root_bf = sum_tree_node_hash(&l0_bf, 1, esc_bf, &l1_ok, 1, esc_ok);

    // Reject non-zero demand in zero-price upper Prediction bucket 127 (Custom(7010))
    mollusk.sysvars.clock.slot = 1_200;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc1_pk,
        1_200,
        &root_bf,
        &[(b_bob1, esc_ok), (127, esc_bf)],
        2,
        esc_bf + esc_ok,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_z = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: root_bf,
            root_total_escrow_micro: esc_bf + esc_ok,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 2,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    let eb_ok = FinalizeP1BucketEntry {
        bucket_idx: b_bob1,
        _pad: [0; 7],
        amount_usdc_micro: esc_ok,
    };
    let eb_127 = FinalizeP1BucketEntry {
        bucket_idx: 127,
        _pad: [0; 7],
        amount_usdc_micro: esc_bf,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &eb_ok as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_z),
            e_sz,
        );
        core::ptr::copy_nonoverlapping(
            &eb_127 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_z + e_sz),
            e_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B zero-price upper Prediction bucket rejected",
            vec![
                (admin_pk, true, false),
                (auc1_pk, false, true),
                (global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b_z + 2 * e_sz],
        ),
        Err("Custom(7010)".to_string())
    );

    // Honest 0x8B with below_floor_escrow_micro = esc_bf succeeds
    write_genesis_vrf_sysvar_with_below_floor(
        &mut store,
        &auc1_pk,
        1_200,
        &root_bf,
        &[(b_bob1, esc_ok)],
        2,
        esc_bf + esc_ok,
        esc_bf,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_bf = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: root_bf,
            root_total_escrow_micro: esc_bf + esc_ok,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: esc_bf,
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &eb_ok as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_bf),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1 w/ below_floor_escrow_micro",
        vec![
            (admin_pk, true, false),
            (auc1_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_bf + e_sz],
    );

    // Honest TEE CANNOT be false-slashed via 0x8C mode == 2 on sealed below-floor bid!
    mollusk.sysvars.clock.slot = 1_210;
    let chal_bf = ChallengeTeeArgs {
        bid_seq: 0,
        claimed_bucket_idx: BUCKET_IDX_BELOW_FLOOR,
        proof_depth: 1,
        mode: 2,
        claimed_leaf_count: 1,
        claimed_escrow_micro: esc_bf,
        leaf_index: 0,
        _pad2: 0,
    };
    let sib_l1 = SumTreeSibling {
        hash: l1_ok,
        count: 1,
        _pad: 0,
        sum_usdc_micro: esc_ok,
    };
    let rev_bf = ChallengeMisbucketReveal {
        max_price_micro: 50_000,
        salt: salt_bf,
    };
    let n8c_bf =
        encode_structured_ix(StructuredOpcode::ChallengeTeeSettlement, &chal_bf, &mut ix_buf);
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib_l1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_bf),
            sib_sz,
        );
        core::ptr::copy_nonoverlapping(
            &rev_bf as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_bf + sib_sz),
            rev_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C(mode=2) honest below-floor safe",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (br_bf_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_bf + sib_sz + rev_sz],
        ),
        Err("Custom(7031)".to_string())
    );

    // ------------------------------------------------------------------------
    // 3. [P0-3 / P1-1] Dummy (count=0, sum=0) omission slash (mode == 1) &
    //    Phantom leaf slash (mode == 3 Case A) + Aborted POL sweep to protocol insurance_vault
    // ------------------------------------------------------------------------
    for test_mode in [1u8, 3u8] {
        mollusk.sysvars.clock.slot = 1_000;
        let aid = 4_010u64 + test_mode as u64;
        let aid_le = aid.to_le_bytes();
        let (apk, ab) = derive_pda(&[SEED_FAIR_GENESIS, &aid_le], &STRUCTURED_ID).unwrap();
        let (authpk, authb) = derive_pda(&[SEED_AUCTION_AUTH, &aid_le], &STRUCTURED_ID).unwrap();
        let (uvpk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &aid_le], &STRUCTURED_ID).unwrap();
        let (tvpk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &aid_le], &STRUCTURED_ID).unwrap();
        store.insert(to_pk(apk), make_sys_acct(0));
        store.insert(to_pk(authpk), make_sys_acct(1));
        store.insert(to_pk(uvpk), make_sys_acct(0));
        store.insert(to_pk(tvpk), make_sys_acct(0));

        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: aid,
                target_kind: GENESIS_TARGET_SPOT,
                bump: ab,
                auth_bump: authb,
                _pad: [0; 5],
                total_supply_lots: 100_000,
                anchor_floor_price_micro: 20_000,
                organic_quorum_micro: 50_000_000_000,
                max_bid_usdc_micro: 100_000_000_000,
                min_slot_delay: 10,
                vest_slots: 500,
                tee_bond_micro: 6_000_000_000,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x88 Init(s2b-r2 dummy/phantom)",
            vec![
                (admin_pk, true, true),
                (apk, false, true),
                (authpk, false, false),
                (uvpk, false, true),
                (tvpk, false, true),
                (creator_tok_pk, false, true),
                (creator_usdc_pk, false, true),
                (launch_mint_pk, false, false),
                (usdc_mint_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (global_pk, false, false),
            ],
            &ix_buf[..n88],
        );

        let esc = 10_000_000_000u64;
        let c0 = compute_bid_commit_hash(&apk, &alice_pk, 0, 50_000, esc, &[0xE1u8; 32]);
        let c1 = compute_bid_commit_hash(&apk, &bob_pk, 1, 50_000, esc, &[0xE2u8; 32]);
        let c2 = compute_bid_commit_hash(&apk, &charlie_pk, 2, 50_000, esc, &[0xE3u8; 32]);
        let (br0_pk, br0_b) = derive_pda(
            &[SEED_GENESIS_BID, &apk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br1_pk, br1_b) = derive_pda(
            &[SEED_GENESIS_BID, &apk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br2_pk, br2_b) = derive_pda(
            &[SEED_GENESIS_BID, &apk, &charlie_pk, &2u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        store.insert(to_pk(br0_pk), make_sys_acct(0));
        store.insert(to_pk(br1_pk), make_sys_acct(0));
        store.insert(to_pk(br2_pk), make_sys_acct(0));
        for (pk, ata, br, seq, b, cm) in [
            (alice_pk, alice_usdc_pk, br0_pk, 0u32, br0_b, c0),
            (bob_pk, bob_usdc_pk, br1_pk, 1u32, br1_b, c1),
            (charlie_pk, charlie_usdc_pk, br2_pk, 2u32, br2_b, c2),
        ] {
            let n89 = encode_structured_ix(
                StructuredOpcode::CommitGenesisBid,
                &CommitBidArgs {
                    bid_seq: seq,
                    receipt_bump: b,
                    _pad: [0; 3],
                    escrow_usdc_micro: esc,
                    bid_commit: cm,
                },
                &mut ix_buf,
            );
            let _ = exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x89 Commit(s2b-r2 dummy/phantom)",
                vec![
                    (pk, true, true),
                    (ata, false, true),
                    (apk, false, true),
                    (br, false, true),
                    (uvpk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n89],
            );
        }
        // Charlie cancels seq=2 -> p1_end_bid_seq == 3 (canonical depth == 2), active_bids == 2!
        mollusk.sysvars.clock.slot = 1_005;
        let n8a_c = encode_structured_ix(
            StructuredOpcode::CancelGenesisBid,
            &CancelBidArgs { bid_seq: 2 },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8A Cancel seq=2(s2b-r2 dummy/phantom)",
            vec![
                (charlie_pk, true, true),
                (charlie_usdc_pk, false, true),
                (apk, false, true),
                (authpk, false, false),
                (br2_pk, false, true),
                (uvpk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8a_c],
        );

        let dummy = [0u8; 32];
        let l1 = sum_tree_leaf_hash(&bob_pk, 1, 0, esc, &c1);
        let phantom3 = sum_tree_leaf_hash(&charlie_pk, 3, 0, esc, &[0xCCu8; 32]);
        let n01 = sum_tree_node_hash(&dummy, 0, 0, &l1, 1, esc);
        let n23 = sum_tree_node_hash(&dummy, 0, 0, &phantom3, 1, esc);
        let fraud_root = sum_tree_node_hash(&n01, 1, esc, &n23, 1, esc);

        mollusk.sysvars.clock.slot = 1_200;
        write_genesis_vrf_sysvar(
            &mut store,
            &apk,
            1_200,
            &fraud_root,
            &[(0, esc * 2)],
            2,
            esc * 2,
            &[tee_signers[0], tee_signers[1], tee_signers[2]],
        );
        let n8b = encode_structured_ix(
            StructuredOpcode::FinalizeP1VrfClose,
            &FinalizeP1Args {
                sum_tree_root: fraud_root,
                root_total_escrow_micro: esc * 2,
                vrf_close_slot: 1_200,
                root_bid_count: 2,
                ed25519_ix: 0,
                num_nonzero_buckets: 1,
                _pad: [0; 2],
                below_floor_escrow_micro: 0,
            },
            &mut ix_buf,
        );
        let e0 = FinalizeP1BucketEntry {
            bucket_idx: 0,
            _pad: [0; 7],
            amount_usdc_micro: esc * 2,
        };
        // SAFETY: `ix_buf` has capacity 2048.
        unsafe {
            core::ptr::copy_nonoverlapping(
                &e0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8B fraudulent(s2b-r2 dummy/phantom)",
            vec![
                (admin_pk, true, false),
                (apk, false, true),
                (global_pk, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
            ],
            &ix_buf[..n8b + e_sz],
        );

        mollusk.sysvars.clock.slot = 1_210;
        let charlie_pre = read_spl_amount(&store, charlie_usdc_pk);
        if test_mode == 1 {
            let chal = ChallengeTeeArgs {
                bid_seq: 0,
                claimed_bucket_idx: 0,
                proof_depth: 2,
                mode: 1,
                claimed_leaf_count: 0,
                claimed_escrow_micro: 0,
                leaf_index: 0,
                _pad2: 0,
            };
            let s0 = SumTreeSibling {
                hash: l1,
                count: 1,
                _pad: 0,
                sum_usdc_micro: esc,
            };
            let s1 = SumTreeSibling {
                hash: n23,
                count: 1,
                _pad: 0,
                sum_usdc_micro: esc,
            };
            let n8c =
                encode_structured_ix(StructuredOpcode::ChallengeTeeSettlement, &chal, &mut ix_buf);
            // SAFETY: `ix_buf` has capacity 2048.
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &s0 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8c),
                    sib_sz,
                );
                core::ptr::copy_nonoverlapping(
                    &s1 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8c + sib_sz),
                    sib_sz,
                );
            }
            let _ = exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x8C(mode=1, count=0) dummy omission slash",
                vec![
                    (charlie_pk, true, false),
                    (charlie_usdc_pk, false, true),
                    (apk, false, true),
                    (authpk, false, false),
                    (br0_pk, false, false),
                    (uvpk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n8c + 2 * sib_sz],
            );
        } else {
            let chal = ChallengeTeeArgs {
                bid_seq: 0,
                claimed_bucket_idx: 0,
                proof_depth: 2,
                mode: 3,
                claimed_leaf_count: 1,
                claimed_escrow_micro: esc,
                leaf_index: 3,
                _pad2: 0,
            };
            let s0 = SumTreeSibling {
                hash: dummy,
                count: 0,
                _pad: 0,
                sum_usdc_micro: 0,
            };
            let s1 = SumTreeSibling {
                hash: n01,
                count: 1,
                _pad: 0,
                sum_usdc_micro: esc,
            };
            let n8c =
                encode_structured_ix(StructuredOpcode::ChallengeTeeSettlement, &chal, &mut ix_buf);
            // SAFETY: `ix_buf` has capacity 2048.
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &s0 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8c),
                    sib_sz,
                );
                core::ptr::copy_nonoverlapping(
                    &s1 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8c + sib_sz),
                    sib_sz,
                );
            }
            ix_buf[n8c + 2 * sib_sz..n8c + 2 * sib_sz + 32].copy_from_slice(&phantom3);
            let _ = exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x8C(mode=3) phantom leaf slash",
                vec![
                    (charlie_pk, true, false),
                    (charlie_usdc_pk, false, true),
                    (apk, false, true),
                    (authpk, false, false),
                    (br0_pk, false, false),
                    (uvpk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n8c + 2 * sib_sz + 32],
            );

            // Abort unmet auction after reveal_end_slot, refund both bids, then sweep aborted POL
            // to protocol insurance_vault via optional [global_config, insurance_vault]!
            let rev_end = bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(apk)].data)
                .effective_p2_reveal_end_slot();
            mollusk.sysvars.clock.slot = rev_end;
            let n8d_ab = encode_structured_ix(
                StructuredOpcode::RevealAndClearGenesisBatch,
                &RevealClearArgs {
                    item_count: 2,
                    finalize_epoch: 0xFF,
                    _pad: [0; 5],
                },
                &mut ix_buf,
            );
            let i0 = RevealBidItem {
                bid_seq: 0,
                _pad: [0; 4],
                max_price_micro: 0,
                salt: [0; 32],
            };
            let i1 = RevealBidItem {
                bid_seq: 1,
                _pad: [0; 4],
                max_price_micro: 0,
                salt: [0; 32],
            };
            // SAFETY: `ix_buf` has capacity 2048.
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &i0 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d_ab),
                    it_sz,
                );
                core::ptr::copy_nonoverlapping(
                    &i1 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d_ab + it_sz),
                    it_sz,
                );
            }
            let _ = exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x8D(0xFF) abort & refund both",
                vec![
                    (admin_pk, true, false),
                    (apk, false, true),
                    (authpk, false, false),
                    (uvpk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (br0_pk, false, true),
                    (alice_usdc_pk, false, true),
                    (br1_pk, false, true),
                    (bob_usdc_pk, false, true),
                ],
                &ix_buf[..n8d_ab + 2 * it_sz],
            );
            let ins_pre = read_spl_amount(&store, ins_vault_pk);
            let pol_to_sweep =
                bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(apk)].data).pol_usdc_micro;
            assert!(pol_to_sweep >= 3_000_000_000);
            let _ = exec_sbf(
                &mollusk,
                &mut store,
                STRUCTURED_ID,
                "0x90 sweep aborted POL -> protocol insurance_vault",
                vec![
                    (admin_pk, true, false),
                    (creator_usdc_pk, false, true),
                    (apk, false, true),
                    (authpk, false, false),
                    (uvpk, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (tvpk, false, true),
                    (creator_tok_pk, false, true),
                    (global_pk, false, false),
                    (ins_vault_pk, false, true),
                ],
                &[StructuredOpcode::ClaimTeeBond as u8],
            );
            assert_eq!(read_spl_amount(&store, ins_vault_pk) - ins_pre, pol_to_sweep);
            assert_eq!(read_spl_amount(&store, uvpk), 0);
            assert_eq!(read_spl_amount(&store, tvpk), 0);
        }
        assert_eq!(read_spl_amount(&store, charlie_usdc_pk) - charlie_pre, 3_000_000_000);
    }

    // ------------------------------------------------------------------------
    // 4. [P0-3 / P1-1 & P1-3] P1 cancelled bid (seq=0) cannot let P1 bid (seq=2 == root_bid_count)
    //    bypass P1-to-P2 guard (`p1_end_bid_seq == 3`), AND `0x90` withdraws `treasury_usdc_micro`
    //    strictly post-vesting (`clock.slot >= vest_end_slot`)!
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let id4 = 4_020u64;
    let id4_le = id4.to_le_bytes();
    let (auc4_pk, auc4_b) = derive_pda(&[SEED_FAIR_GENESIS, &id4_le], &STRUCTURED_ID).unwrap();
    let (auth4_pk, auth4_b) = derive_pda(&[SEED_AUCTION_AUTH, &id4_le], &STRUCTURED_ID).unwrap();
    let (uv4_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id4_le], &STRUCTURED_ID).unwrap();
    let (tv4_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id4_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc4_pk), make_sys_acct(0));
    store.insert(to_pk(auth4_pk), make_sys_acct(1));
    store.insert(to_pk(uv4_pk), make_sys_acct(0));
    store.insert(to_pk(tv4_pk), make_sys_acct(0));

    let n88_4 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id4,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc4_b,
            auth_bump: auth4_b,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 5_000_000_000,
            max_bid_usdc_micro: 200_000_000_000,
            min_slot_delay: 10,
            vest_slots: 500,
            tee_bond_micro: 2_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(s2b-r2 auc4)",
        vec![
            (admin_pk, true, true),
            (auc4_pk, false, true),
            (auth4_pk, false, false),
            (uv4_pk, false, true),
            (tv4_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_4],
    );

    let ticks4 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc4_pk)].data).bucket_tick_prices_micro;
    let b_100k = find_bucket_idx(&ticks4, 100_000).unwrap();
    let px_100k = ticks4[b_100k as usize];
    let esc0 = 1_000_000_000u64;
    let esc1 = 160_000 * px_100k;
    let esc2 = 20_000_000_000u64;
    let s0 = [0xF0u8; 32];
    let s1 = [0xF1u8; 32];
    let s2 = [0xF2u8; 32];
    let c0 = compute_bid_commit_hash(&auc4_pk, &charlie_pk, 0, px_100k, esc0, &s0);
    let c1 = compute_bid_commit_hash(&auc4_pk, &alice_pk, 1, px_100k, esc1, &s1);
    let c2 = compute_bid_commit_hash(&auc4_pk, &bob_pk, 2, px_100k, esc2, &s2);

    let (br4_0, br4_0b) = derive_pda(
        &[SEED_GENESIS_BID, &auc4_pk, &charlie_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br4_1, br4_1b) = derive_pda(
        &[SEED_GENESIS_BID, &auc4_pk, &alice_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br4_2, br4_2b) = derive_pda(
        &[SEED_GENESIS_BID, &auc4_pk, &bob_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br4_0), make_sys_acct(0));
    store.insert(to_pk(br4_1), make_sys_acct(0));
    store.insert(to_pk(br4_2), make_sys_acct(0));

    for (pk, ata, br, seq, b, esc, cm) in [
        (charlie_pk, charlie_usdc_pk, br4_0, 0u32, br4_0b, esc0, c0),
        (alice_pk, alice_usdc_pk, br4_1, 1u32, br4_1b, esc1, c1),
        (bob_pk, bob_usdc_pk, br4_2, 2u32, br4_2b, esc2, c2),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: b,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: cm,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit(s2b-r2 auc4)",
            vec![
                (pk, true, true),
                (ata, false, true),
                (auc4_pk, false, true),
                (br, false, true),
                (uv4_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }
    // Charlie cancels seq=0 -> cancelled_count = 1, active = 2, bid_count = 3
    mollusk.sysvars.clock.slot = 1_005;
    let n8a = encode_structured_ix(
        StructuredOpcode::CancelGenesisBid,
        &CancelBidArgs { bid_seq: 0 },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8A Cancel seq=0(s2b-r2 auc4)",
        vec![
            (charlie_pk, true, true),
            (charlie_usdc_pk, false, true),
            (auc4_pk, false, true),
            (auth4_pk, false, false),
            (br4_0, false, true),
            (uv4_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8a],
    );

    // Honest 0x8B snapshots p1_end_bid_seq = 3 while root_bid_count = 2
    let z = [0u8; 32];
    let l1 = sum_tree_leaf_hash(&alice_pk, 1, b_100k, esc1, &c1);
    let l2 = sum_tree_leaf_hash(&bob_pk, 2, b_100k, esc2, &c2);
    let n01 = sum_tree_node_hash(&z, 0, 0, &l1, 1, esc1);
    let n23 = sum_tree_node_hash(&l2, 1, esc2, &z, 0, 0);
    let root4 = sum_tree_node_hash(&n01, 1, esc1, &n23, 1, esc2);
    mollusk.sysvars.clock.slot = 1_200;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc4_pk,
        1_200,
        &root4,
        &[(b_100k, esc1 + esc2)],
        2,
        esc1 + esc2,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_4 = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: root4,
            root_total_escrow_micro: esc1 + esc2,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    let e4 = FinalizeP1BucketEntry {
        bucket_idx: b_100k,
        _pad: [0; 7],
        amount_usdc_micro: esc1 + esc2,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &e4 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_4),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(s2b-r2 auc4)",
        vec![
            (admin_pk, true, false),
            (auc4_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_4 + e_sz],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc4_pk)].data).p1_end_bid_seq,
        3
    );

    // At slot 1_300 (past P1 reveal cutoff = 1_250 + 50): Alice clears P1 & transitions to P2_CCA
    // while Bob (seq=2) stays unrevealed!
    mollusk.sysvars.clock.slot = 1_300;
    let item1 = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: px_100k,
        salt: s1,
    };
    let n8d_p1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p1),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(1) Alice P1 -> P2_CCA",
        vec![
            (alice_pk, true, false),
            (auc4_pk, false, true),
            (auth4_pk, false, false),
            (uv4_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br4_1, false, true),
            (alice_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_p1 + it_sz],
    );

    // Bob (bid_seq = 2 == root_bid_count, < p1_end_bid_seq = 3, NOT rolled) MUST be REJECTED in P2!
    let item2 = RevealBidItem {
        bid_seq: 2,
        _pad: [0; 4],
        max_price_micro: px_100k,
        salt: s2,
    };
    let n8d_p2_bad = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 4,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item2 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p2_bad),
            it_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(4) P1 un-rolled seq=2 rejected in P2",
            vec![
                (bob_pk, true, false),
                (auc4_pk, false, true),
                (auth4_pk, false, false),
                (uv4_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (br4_2, false, true),
                (bob_usdc_pk, false, true),
            ],
            &ix_buf[..n8d_p2_bad + it_sz],
        ),
        Err("Custom(7025)".to_string())
    );

    // Charlie commits fresh P2 bid (seq = 3 >= p1_end_bid_seq, commit_slot = 1_300 >= challenge_end = 1_250)
    let s3 = [0xF3u8; 32];
    let esc3 = 100_000_000_000u64;
    let c3 = compute_bid_commit_hash(&auc4_pk, &charlie_pk, 3, px_100k, esc3, &s3);
    let (br4_3, br4_3b) = derive_pda(
        &[SEED_GENESIS_BID, &auc4_pk, &charlie_pk, &3u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br4_3), make_sys_acct(0));
    let n89_3 = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 3,
            receipt_bump: br4_3b,
            _pad: [0; 3],
            escrow_usdc_micro: esc3,
            bid_commit: c3,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 Commit P2 seq=3(s2b-r2 auc4)",
        vec![
            (charlie_pk, true, true),
            (charlie_usdc_pk, false, true),
            (auc4_pk, false, true),
            (br4_3, false, true),
            (uv4_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_3],
    );

    // Settle at p2_reveal_end_slot (1_760)
    mollusk.sysvars.clock.slot = 1_760;
    let item3 = RevealBidItem {
        bid_seq: 3,
        _pad: [0; 4],
        max_price_micro: px_100k,
        salt: s3,
    };
    let n8d_st = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item3 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_st),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(2) settle(s2b-r2 auc4)",
        vec![
            (charlie_pk, true, false),
            (auc4_pk, false, true),
            (auth4_pk, false, false),
            (uv4_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br4_3, false, true),
            (charlie_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_st + it_sz],
    );

    let auc4_settled = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc4_pk)].data);
    assert_eq!(auc4_settled.phase, GENESIS_PHASE_SETTLED);
    assert!(auc4_settled.treasury_usdc_micro > 0);

    // Pre-vesting (slot = 1_760 < vest_end_slot = 2_260): 0x90 claims ONLY tee_bond_micro;
    // second pre-vesting 0x90 fails InsufficientShares (7022)!
    let cr_pre1 = read_spl_amount(&store, creator_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 pre-vesting tee_bond only",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc4_pk, false, true),
            (auth4_pk, false, false),
            (uv4_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, creator_usdc_pk) - cr_pre1,
        2_000_000_000
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x90 pre-vesting treasury blocked",
            vec![
                (admin_pk, true, false),
                (creator_usdc_pk, false, true),
                (auc4_pk, false, true),
                (auth4_pk, false, false),
                (uv4_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        ),
        Err("Custom(7022)".to_string())
    );

    // Post-vesting (clock.slot == vest_end_slot): 0x90 withdraws treasury_usdc_micro and zeroes it!
    mollusk.sysvars.clock.slot = auc4_settled.vest_end_slot;
    let cr_pre2 = read_spl_amount(&store, creator_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 post-vesting treasury withdraw",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc4_pk, false, true),
            (auth4_pk, false, false),
            (uv4_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(
        read_spl_amount(&store, creator_usdc_pk) - cr_pre2,
        auc4_settled.treasury_usdc_micro
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc4_pk)].data).treasury_usdc_micro,
        0
    );
}

#[test]
fn mollusk_stage2b_round3_final_zero_bug_regressions_sbf() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [1u8; 32];
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let charlie_pk = [9u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let launch_mint_pk = [0x45u8; 32];
    let jito_mint_pk = [5u8; 32];
    let jito_pool_pk = [6u8; 32];
    let ins_vault_pk = [18u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(200_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(charlie_pk), make_sys_acct(100_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(launch_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x31u8; 32];
    let creator_tok_pk = [0x32u8; 32];
    let alice_usdc_pk = [0x33u8; 32];
    let bob_usdc_pk = [0x34u8; 32];
    let charlie_usdc_pk = [0x35u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 1_000_000_000_000),
    );
    store.insert(
        to_pk(creator_tok_pk),
        make_spl_token(launch_mint_pk, admin_pk, 20_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(charlie_usdc_pk),
        make_spl_token(usdc_mint_pk, charlie_pk, 500_000_000_000),
    );
    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 2048];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x11u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "0x00 InitGlobalConfig(s2b-r3)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    {
        let g = bytemuck::from_bytes_mut::<GlobalConfig>(
            &mut store.get_mut(&to_pk(global_pk)).unwrap().data,
        );
        g.tee_enclave_signers = tee_signers;
    }

    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    let rev_sz = core::mem::size_of::<ChallengeMisbucketReveal>();
    let it_sz = core::mem::size_of::<RevealBidItem>();

    let assert_conserved = |store: &BTreeMap<SbfPubkey, Account>, auc_pk: [u8; 32], uv_pk: [u8; 32], label: &str| {
        let a = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_pk)].data);
        let tracked = a.total_escrowed_usdc_micro
            + a.pol_usdc_micro
            + a.treasury_usdc_micro
            + a.tee_bond_micro;
        assert_eq!(
            tracked,
            read_spl_amount(store, uv_pk),
            "SBF USDC conservation drift at {label}"
        );
    };

    // ------------------------------------------------------------------------
    // 1. Prediction auction with min_slot_delay = 150:
    //    - 0x88 rejects min_slot_delay = 251 (Custom(7010)), accepts 150
    //    - 0x8C rejects truncated depth-0 false-slash on honest TEE
    //    - Prediction > $1.00 bid safe from 0x8C false-slash & cleanly 0-fill refunded in 0x8D
    //    - Premature 0x8D(1, 0) blocked at slot 1_300 (< 1_400), succeeds at 1_350 after delay
    //    - Exact S == usdc_vault.amount after EVERY transition!
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let id1 = 4_101u64;
    let id1_le = id1.to_le_bytes();
    let (auc1_pk, auc1_b) = derive_pda(&[SEED_FAIR_GENESIS, &id1_le], &STRUCTURED_ID).unwrap();
    let (auth1_pk, auth1_b) = derive_pda(&[SEED_AUCTION_AUTH, &id1_le], &STRUCTURED_ID).unwrap();
    let (uv1_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id1_le], &STRUCTURED_ID).unwrap();
    let (tv1_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id1_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc1_pk), make_sys_acct(0));
    store.insert(to_pk(auth1_pk), make_sys_acct(1));
    store.insert(to_pk(uv1_pk), make_sys_acct(0));
    store.insert(to_pk(tv1_pk), make_sys_acct(0));

    let n88_bad = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id1,
            target_kind: GENESIS_TARGET_PREDICTION,
            bump: auc1_b,
            auth_bump: auth1_b,
            _pad: [0; 5],
            total_supply_lots: 100_000,
            anchor_floor_price_micro: 100_000,
            organic_quorum_micro: 5_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 251,
            vest_slots: 500,
            tee_bond_micro: 4_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x88 min_slot_delay=251 rejected",
            vec![
                (admin_pk, true, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (uv1_pk, false, true),
                (tv1_pk, false, true),
                (creator_tok_pk, false, true),
                (creator_usdc_pk, false, true),
                (launch_mint_pk, false, false),
                (usdc_mint_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (global_pk, false, false),
            ],
            &ix_buf[..n88_bad],
        ),
        Err("Custom(7010)".to_string())
    );

    let n88_1 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id1,
            target_kind: GENESIS_TARGET_PREDICTION,
            bump: auc1_b,
            auth_bump: auth1_b,
            _pad: [0; 5],
            total_supply_lots: 100_000,
            anchor_floor_price_micro: 100_000,
            organic_quorum_micro: 5_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 150,
            vest_slots: 500,
            tee_bond_micro: 4_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(Prediction delay=150)",
        vec![
            (admin_pk, true, true),
            (auc1_pk, false, true),
            (auth1_pk, false, false),
            (uv1_pk, false, true),
            (tv1_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_1],
    );
    assert_conserved(&store, auc1_pk, uv1_pk, "auc1 0x88");

    // Late P1 commits at slot 1_180 (min_slot_delay = 150 => earliest reveal slot = 1_330!)
    mollusk.sysvars.clock.slot = 1_180;
    let esc_a = 10_000_000_000u64;
    let esc_b = 20_000_000_000u64;
    let s_a = [0x11u8; 32];
    let s_b = [0x22u8; 32];
    let c_a = compute_bid_commit_hash(
        &auc1_pk,
        &alice_pk,
        0,
        PREDICTION_PROB_SCALE_MICRO + 500_000,
        esc_a,
        &s_a,
    );
    let c_b = compute_bid_commit_hash(&auc1_pk, &bob_pk, 1, 500_000, esc_b, &s_b);
    let (br_a_pk, br_a_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br_b_pk, br_b_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_a_pk), make_sys_acct(0));
    store.insert(to_pk(br_b_pk), make_sys_acct(0));
    for (pk, ata, br, seq, b, esc, cm) in [
        (alice_pk, alice_usdc_pk, br_a_pk, 0u32, br_a_b, esc_a, c_a),
        (bob_pk, bob_usdc_pk, br_b_pk, 1u32, br_b_b, esc_b, c_b),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: b,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: cm,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit(s2b-r3 auc1)",
            vec![
                (pk, true, true),
                (ata, false, true),
                (auc1_pk, false, true),
                (br, false, true),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }
    assert_conserved(&store, auc1_pk, uv1_pk, "auc1 0x89");

    let ticks1 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data).bucket_tick_prices_micro;
    let b_bob1 = find_bucket_idx(&ticks1, 500_000).unwrap();
    let l0_honest = sum_tree_leaf_hash(&alice_pk, 0, BUCKET_IDX_BELOW_FLOOR, esc_a, &c_a);
    let l1_honest = sum_tree_leaf_hash(&bob_pk, 1, b_bob1, esc_b, &c_b);
    let honest_root = sum_tree_node_hash(&l0_honest, 1, esc_a, &l1_honest, 1, esc_b);

    mollusk.sysvars.clock.slot = 1_200;
    write_genesis_vrf_sysvar_with_below_floor(
        &mut store,
        &auc1_pk,
        1_200,
        &honest_root,
        &[(b_bob1, esc_b)],
        2,
        esc_a + esc_b,
        esc_a,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_1 = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: honest_root,
            root_total_escrow_micro: esc_a + esc_b,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: esc_a,
        },
        &mut ix_buf,
    );
    let eb_ok = FinalizeP1BucketEntry {
        bucket_idx: b_bob1,
        _pad: [0; 7],
        amount_usdc_micro: esc_b,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &eb_ok as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_1),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B FinalizeP1(s2b-r3 auc1)",
        vec![
            (admin_pk, true, false),
            (auc1_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_1 + e_sz],
    );
    let a1_p1 = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data);
    assert_eq!(a1_p1.challenge_end_slot, 1_250);
    assert_eq!(a1_p1.p2_end_slot, 1_750);

    // Truncated proof_depth = 0 false-slash attack MUST fail Custom(7031)!
    mollusk.sysvars.clock.slot = 1_210;
    let n8c_tr = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: 0,
            proof_depth: 0,
            mode: 1,
            claimed_leaf_count: 2,
            claimed_escrow_micro: esc_a + esc_b,
            leaf_index: 0,
            _pad2: 0,
        },
        &mut ix_buf,
    );
    ix_buf[n8c_tr..n8c_tr + 32].copy_from_slice(&honest_root);
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C truncated depth-0 false-slash blocked",
            vec![
                (charlie_pk, true, false),
                (charlie_usdc_pk, false, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (br_a_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_tr + 32],
        ),
        Err("Custom(7031)".to_string())
    );

    // 0x8C mode == 2 on >$1.00 Prediction bid in BUCKET_IDX_BELOW_FLOOR MUST fail Custom(7031)!
    let n8c_pred = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: BUCKET_IDX_BELOW_FLOOR,
            proof_depth: 1,
            mode: 2,
            claimed_leaf_count: 1,
            claimed_escrow_micro: esc_a,
            leaf_index: 0,
            _pad2: 0,
        },
        &mut ix_buf,
    );
    let sib_l1 = SumTreeSibling {
        hash: l1_honest,
        count: 1,
        _pad: 0,
        sum_usdc_micro: esc_b,
    };
    let rev_pred = ChallengeMisbucketReveal {
        max_price_micro: PREDICTION_PROB_SCALE_MICRO + 500_000,
        salt: s_a,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib_l1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_pred),
            sib_sz,
        );
        core::ptr::copy_nonoverlapping(
            &rev_pred as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_pred + sib_sz),
            rev_sz,
        );
    }
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8C(mode=2) >$1 Prediction bid honest TEE safe",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (br_a_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8c_pred + sib_sz + rev_sz],
        ),
        Err("Custom(7031)".to_string())
    );

    // At slot 1_300 (< p1_reveal_end_slot = 1_400): premature 0x8D(1, 0) MUST fail Custom(7025)
    // so bidders who committed at 1_180 (min_slot_delay=150 -> revealable at 1_330) are NEVER locked out!
    mollusk.sysvars.clock.slot = 1_300;
    let n8d_prem = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x8D(1,0) premature P2 transition blocked @ 1300 for delay=150",
            vec![
                (charlie_pk, true, false),
                (auc1_pk, false, true),
                (auth1_pk, false, false),
                (uv1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8d_prem],
        ),
        Err("Custom(7025)".to_string())
    );

    // At slot 1_350 (>= 1_180 + 150, < 1_400): Alice's >$1.00 Prediction bid gets 0-fill immediate refund,
    // Bob clears P1, auction enters P2_CCA cleanly!
    mollusk.sysvars.clock.slot = 1_350;
    let alice_pre = read_spl_amount(&store, alice_usdc_pk);
    let it_a = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: PREDICTION_PROB_SCALE_MICRO + 500_000,
        salt: s_a,
    };
    let it_b = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 500_000,
        salt: s_b,
    };
    let n8d_p1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 2,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &it_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p1),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &it_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_p1 + it_sz),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(1) P1 clear w/ >$1 Prediction refund",
        vec![
            (admin_pk, true, false),
            (auc1_pk, false, true),
            (auth1_pk, false, false),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_a_pk, false, true),
            (alice_usdc_pk, false, true),
            (br_b_pk, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_p1 + 2 * it_sz],
    );
    assert_eq!(read_spl_amount(&store, alice_usdc_pk) - alice_pre, esc_a);
    assert_eq!(
        bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(br_a_pk)].data).status,
        BID_STATUS_REFUNDED
    );
    assert_conserved(&store, auc1_pk, uv1_pk, "auc1 0x8D(1)");

    // P2 commit at slot 1_400 + settle at slot 1_750 -> exact S == usdc_vault (total_escrowed == 0)!
    mollusk.sysvars.clock.slot = 1_400;
    let s_p2 = [0x33u8; 32];
    let esc_p2 = 15_000_000_000u64;
    let c_p2 = compute_bid_commit_hash(&auc1_pk, &bob_pk, 2, 500_000, esc_p2, &s_p2);
    let (br_p2_pk, br_p2_b) = derive_pda(
        &[SEED_GENESIS_BID, &auc1_pk, &bob_pk, &2u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br_p2_pk), make_sys_acct(0));
    let n89_p2 = encode_structured_ix(
        StructuredOpcode::CommitGenesisBid,
        &CommitBidArgs {
            bid_seq: 2,
            receipt_bump: br_p2_b,
            _pad: [0; 3],
            escrow_usdc_micro: esc_p2,
            bid_commit: c_p2,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x89 P2 commit(s2b-r3 auc1)",
        vec![
            (bob_pk, true, true),
            (bob_usdc_pk, false, true),
            (auc1_pk, false, true),
            (br_p2_pk, false, true),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n89_p2],
    );
    assert_conserved(&store, auc1_pk, uv1_pk, "auc1 0x89 P2");

    mollusk.sysvars.clock.slot = 1_750;
    let it_p2 = RevealBidItem {
        bid_seq: 2,
        _pad: [0; 4],
        max_price_micro: 500_000,
        salt: s_p2,
    };
    let n8d_st = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 1,
            finalize_epoch: 2,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &it_p2 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_st),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(2) settle(s2b-r3 auc1)",
        vec![
            (bob_pk, true, false),
            (auc1_pk, false, true),
            (auth1_pk, false, false),
            (uv1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br_p2_pk, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_st + it_sz],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc1_pk)].data)
            .total_escrowed_usdc_micro,
        0
    );
    assert_conserved(&store, auc1_pk, uv1_pk, "auc1 0x8D(2) settle");

    // ------------------------------------------------------------------------
    // 2. Raw non-leaf hash `H_fake` slashed in 0x8C mode == 2, P2 settle + abort
    //    exact conservation (`S == usdc_vault`), and 0x90 zero creator POL +
    //    permissionless sweep to insurance_vault!
    // ------------------------------------------------------------------------
    mollusk.sysvars.clock.slot = 1_000;
    let id2 = 4_102u64;
    let id2_le = id2.to_le_bytes();
    let (auc2_pk, auc2_b) = derive_pda(&[SEED_FAIR_GENESIS, &id2_le], &STRUCTURED_ID).unwrap();
    let (auth2_pk, auth2_b) = derive_pda(&[SEED_AUCTION_AUTH, &id2_le], &STRUCTURED_ID).unwrap();
    let (uv2_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id2_le], &STRUCTURED_ID).unwrap();
    let (tv2_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id2_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc2_pk), make_sys_acct(0));
    store.insert(to_pk(auth2_pk), make_sys_acct(1));
    store.insert(to_pk(uv2_pk), make_sys_acct(0));
    store.insert(to_pk(tv2_pk), make_sys_acct(0));

    let n88_2 = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id2,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc2_b,
            auth_bump: auth2_b,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 80_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 500,
            tee_bond_micro: 6_000_000_000,
            target_mint_or_market: launch_mint_pk,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x88 Init(s2b-r3 auc2)",
        vec![
            (admin_pk, true, true),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (tv2_pk, false, true),
            (creator_tok_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_pk, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_2],
    );

    let s0 = [0xE1u8; 32];
    let s1 = [0xE2u8; 32];
    let esc0 = 10_000_000_000u64;
    let esc1 = 10_000_000_000u64;
    let c0 = compute_bid_commit_hash(&auc2_pk, &alice_pk, 0, 100_000, esc0, &s0);
    let c1 = compute_bid_commit_hash(&auc2_pk, &bob_pk, 1, 100_000, esc1, &s1);
    let (br2_0, br2_0b) = derive_pda(
        &[SEED_GENESIS_BID, &auc2_pk, &alice_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let (br2_1, br2_1b) = derive_pda(
        &[SEED_GENESIS_BID, &auc2_pk, &bob_pk, &1u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    store.insert(to_pk(br2_0), make_sys_acct(0));
    store.insert(to_pk(br2_1), make_sys_acct(0));
    for (pk, ata, br, seq, b, esc, cm) in [
        (alice_pk, alice_usdc_pk, br2_0, 0u32, br2_0b, esc0, c0),
        (bob_pk, bob_usdc_pk, br2_1, 1u32, br2_1b, esc1, c1),
    ] {
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: b,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: cm,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x89 Commit(s2b-r3 auc2)",
            vec![
                (pk, true, true),
                (ata, false, true),
                (auc2_pk, false, true),
                (br, false, true),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
    }

    let ticks2 =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data).bucket_tick_prices_micro;
    let b_100k = find_bucket_idx(&ticks2, 100_000).unwrap();
    let h_fake = [0xDEu8; 32];
    let l1_2 = sum_tree_leaf_hash(&bob_pk, 1, b_100k, esc1, &c1);
    let hfake_root = sum_tree_node_hash(&h_fake, 1, esc0, &l1_2, 1, esc1);

    mollusk.sysvars.clock.slot = 1_200;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc2_pk,
        1_200,
        &hfake_root,
        &[(b_100k, esc0 + esc1)],
        2,
        esc0 + esc1,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_2 = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: hfake_root,
            root_total_escrow_micro: esc0 + esc1,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    let e2 = FinalizeP1BucketEntry {
        bucket_idx: b_100k,
        _pad: [0; 7],
        amount_usdc_micro: esc0 + esc1,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &e2 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8b_2),
            e_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8B H_fake root(s2b-r3 auc2)",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_2 + e_sz],
    );

    // 0x8C mode == 2 with trailing 32-byte raw H_fake SLASHES TEE!
    mollusk.sysvars.clock.slot = 1_210;
    let n8c_hf = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: b_100k,
            proof_depth: 1,
            mode: 2,
            claimed_leaf_count: 1,
            claimed_escrow_micro: esc0,
            leaf_index: 0,
            _pad2: 0,
        },
        &mut ix_buf,
    );
    let sib_l1_2 = SumTreeSibling {
        hash: l1_2,
        count: 1,
        _pad: 0,
        sum_usdc_micro: esc1,
    };
    let rev0 = ChallengeMisbucketReveal {
        max_price_micro: 100_000,
        salt: s0,
    };
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib_l1_2 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_hf),
            sib_sz,
        );
        core::ptr::copy_nonoverlapping(
            &rev0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8c_hf + sib_sz),
            rev_sz,
        );
    }
    ix_buf[n8c_hf + sib_sz + rev_sz..n8c_hf + sib_sz + rev_sz + 32].copy_from_slice(&h_fake);
    let charlie_pre = read_spl_amount(&store, charlie_usdc_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8C(mode=2) raw H_fake slash",
        vec![
            (charlie_pk, true, false),
            (charlie_usdc_pk, false, true),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (br2_0, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8c_hf + sib_sz + rev_sz + 32],
    );
    assert_eq!(
        read_spl_amount(&store, charlie_usdc_pk) - charlie_pre,
        3_000_000_000
    );
    assert_conserved(&store, auc2_pk, uv2_pk, "auc2 0x8C H_fake slash");

    // Settle both bids in P2 (charging p2_fee), then abort unmet quorum -> exact 0 drift!
    mollusk.sysvars.clock.slot = 1_650;
    let it0 = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 100_000,
        salt: s0,
    };
    let it1 = RevealBidItem {
        bid_seq: 1,
        _pad: [0; 4],
        max_price_micro: 100_000,
        salt: s1,
    };
    let n8d_0 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 2,
            finalize_epoch: 0,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &it0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_0),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &it1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_0 + it_sz),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0) P2 settle w/ p2_fee",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br2_0, false, true),
            (alice_usdc_pk, false, true),
            (br2_1, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_0 + 2 * it_sz],
    );
    assert_conserved(&store, auc2_pk, uv2_pk, "auc2 0x8D(0) P2 settle");

    let n8d_ff = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 2,
            finalize_epoch: 0xFF,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    // SAFETY: `ix_buf` has capacity 2048.
    unsafe {
        core::ptr::copy_nonoverlapping(
            &it0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ff),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &it1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n8d_ff + it_sz),
            it_sz,
        );
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x8D(0xFF) P2 abort refund",
        vec![
            (admin_pk, true, false),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (br2_0, false, true),
            (alice_usdc_pk, false, true),
            (br2_1, false, true),
            (bob_usdc_pk, false, true),
        ],
        &ix_buf[..n8d_ff + 2 * it_sz],
    );
    assert_conserved(&store, auc2_pk, uv2_pk, "auc2 0x8D(0xFF) abort");

    let pol_slashed =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data).pol_usdc_micro;
    assert!(pol_slashed >= 3_000_000_000);

    // Creator 0x90 WITHOUT [global_config, insurance_vault] gets $0 of pol_usdc_micro!
    let creator_pre = read_spl_amount(&store, creator_usdc_pk);
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "0x90 creator cannot steal aborted POL",
            vec![
                (admin_pk, true, false),
                (creator_usdc_pk, false, true),
                (auc2_pk, false, true),
                (auth2_pk, false, false),
                (uv2_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        ),
        Err("Custom(7032)".to_string())
    );
    assert_eq!(read_spl_amount(&store, creator_usdc_pk), creator_pre);
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc2_pk)].data).pol_usdc_micro,
        pol_slashed
    );

    // Permissionless non-creator (charlie_pk) sweeps 100% of aborted pol_usdc_micro -> insurance_vault!
    let ins_pre = read_spl_amount(&store, ins_vault_pk);
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "0x90 permissionless sweep aborted POL -> insurance_vault",
        vec![
            (charlie_pk, true, false),
            (charlie_usdc_pk, false, true),
            (auc2_pk, false, true),
            (auth2_pk, false, false),
            (uv2_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (global_pk, false, false),
            (ins_vault_pk, false, true),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(read_spl_amount(&store, ins_vault_pk) - ins_pre, pol_slashed);
    assert_eq!(read_spl_amount(&store, uv2_pk), 0);
    assert_conserved(&store, auc2_pk, uv2_pk, "auc2 0x90 permissionless sweep");
}

#[test]
fn mollusk_stage3_mtuve_full_4layer_epoch_rotation_spl_and_covenants() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let now_ts = 1_770_500_000i64;
    mollusk.sysvars.clock.unix_timestamp = now_ts;

    let admin_pk = [0x11u8; 32];
    let alice_pk = [0x12u8; 32];
    let bob_pk = [0x13u8; 32];
    let usdc_mint_pk = [0x14u8; 32];
    let jito_mint_pk = [0x15u8; 32];
    let jito_pool_pk = [0x16u8; 32];
    let ins_vault_pk = [0x17u8; 32];
    let admin_usdc_pk = [0x21u8; 32];
    let alice_usdc_pk = [0x22u8; 32];
    let bob_usdc_pk = [0x23u8; 32];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(500_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(bob_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(global_pk), make_sys_acct(0));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 500_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 10_000_000_000), // $10k pre-funded
    );
    store.insert(
        to_pk(admin_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 200_000_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 50_000_000_000_000),
    );
    store.insert(
        to_pk(bob_usdc_pk),
        make_spl_token(usdc_mint_pk, bob_pk, 50_000_000_000_000),
    );

    let mut ix_buf = [0u8; 1024];

    // 0x00 InitGlobalConfig
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [150_000_000, 90_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );

    // 0x01 InitMarketAndSlab for market_id = 1 (Blue-Chip) & market_id = 2 (JELLY Sybil test)
    let mut mkt_pks = [[0u8; 32]; 3];
    for market_id in [1u16, 2u16] {
        let (mkt_pk, mkt_bump) =
            derive_pda(&[SEED_MARKET_STATE, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
        let (mkt_v_pk, mkt_v_bump) =
            derive_pda(&[SEED_MARKET_VAULT, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
        let (slab_pk, slab_bump) =
            derive_pda(&[SEED_SLAB, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
        mkt_pks[market_id as usize] = mkt_pk;
        store.insert(to_pk(mkt_pk), make_sys_acct(0));
        store.insert(to_pk(mkt_v_pk), make_sys_acct(0));
        store.insert(
            to_pk(slab_pk),
            make_prog_acct(to_pk(CLEARING_ID), ORDERBOOK_SLAB_SIZE, 200_000_000),
        );
        let n1 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: mkt_bump,
                vault_bump: mkt_v_bump,
                slab_bump,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 10_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            &format!("S3 0x01 InitMarket({market_id})"),
            vec![
                (admin_pk, true, true),
                (global_pk, false, true),
                (mkt_pk, false, true),
                (slab_pk, false, true),
                (mkt_v_pk, false, true),
                (usdc_mint_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n1],
        );
    }

    // 1. [S3-P2-1] Init all 4 Blueprint §4.2 TrancheVaults via compiled SBF 0x0B
    let mut tv_pks = [[0u8; 32]; 4];
    let mut uv_pks = [[0u8; 32]; 4];
    let mut rm_pks = [[0u8; 32]; 4];
    let mut qe_pks = [[0u8; 32]; 4];

    // SITG: $5M -> $1.5M ring-fenced basis reserve; mTAIL: $0 (Alice deposits $800 + $200 yield);
    // mLP: $10M; mUSD-Senior: $50M
    let seeds_micro: [u64; 4] = [
        5_000_000_000_000,
        0,
        10_000_000_000_000,
        50_000_000_000_000,
    ];
    for kind in [
        TRANCHE_SITG,
        TRANCHE_MTAIL,
        TRANCHE_MLP,
        TRANCHE_MUSD_SENIOR,
    ] {
        let (tv_pk, tv_bump) = derive_pda(&[SEED_TRANCHE_VAULT, &[kind]], &CLEARING_ID).unwrap();
        let (uv_pk, uv_bump) =
            derive_pda(&[SEED_TRANCHE_TOKEN_VAULT, &[kind]], &CLEARING_ID).unwrap();
        tv_pks[kind as usize] = tv_pk;
        uv_pks[kind as usize] = uv_pk;
        store.insert(to_pk(tv_pk), make_sys_acct(0));
        store.insert(to_pk(uv_pk), make_sys_acct(0));

        let mut tv_args = zeroed_pod_struct::<InitTrancheVaultArgs>();
        tv_args.tranche_kind = kind;
        tv_args.allow_deposit = if kind == TRANCHE_SITG { 0 } else { 1 };
        tv_args.bump = tv_bump;
        tv_args.token_vault_bump = uv_bump;
        tv_args.initial_seed_usdc_micro = seeds_micro[kind as usize];

        let mut accts = vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (tv_pk, false, true),
            (usdc_mint_pk, false, false),
            (uv_pk, false, true),
        ];
        if kind != TRANCHE_SITG {
            let (rm_pk, rm_bump) =
                derive_pda(&[SEED_TRANCHE_RECEIPT_MINT, &[kind]], &CLEARING_ID).unwrap();
            let (qe_pk, qe_bump) =
                derive_pda(&[SEED_TRANCHE_QUEUE_ESCROW, &[kind]], &CLEARING_ID).unwrap();
            rm_pks[kind as usize] = rm_pk;
            qe_pks[kind as usize] = qe_pk;
            store.insert(to_pk(rm_pk), make_sys_acct(0));
            store.insert(to_pk(qe_pk), make_sys_acct(0));
            tv_args.receipt_mint_bump = rm_bump;
            tv_args.queue_escrow_bump = qe_bump;
            accts.push((rm_pk, false, true));
            accts.push((qe_pk, false, true));
        }
        accts.push((SPL_TOKEN_PROGRAM_ID, false, false));
        accts.push((SYSTEM_PROGRAM_ID, false, false));
        if seeds_micro[kind as usize] > 0 {
            accts.push((admin_usdc_pk, false, true));
            if kind != TRANCHE_SITG {
                let mut admin_rec_pk = [0xD5u8; 32];
                admin_rec_pk[31] = kind;
                // Prove real 1-tx Solana SBF seeded init: pass a fresh uninitialized 165-byte
                // Tokenkeg-owned account (as created by SystemProgram::CreateAccount) and let 0x0B
                // invoke InitializeAccount3 + MintTo immediately after initializing receipt_mint!
                store.insert(
                    to_pk(admin_rec_pk),
                    make_prog_acct(to_pk(SPL_TOKEN_PROGRAM_ID), SPL_TOKEN_ACCOUNT_LEN, 2_039_280),
                );
                accts.push((admin_rec_pk, false, true));
            }
        }
        let n_tv = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitTrancheVault,
            &tv_args,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            &format!("S3 0x0B InitTranche({kind})"),
            accts,
            &ix_buf[..n_tv],
        );
    }

    // Verify exact Blueprint §4.2 defaults on SBF-created TrancheVaultState accounts
    let s0 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[0])].data);
    let s1 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data);
    let s2 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[2])].data);
    let s3 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data);
    assert_eq!(s0.allow_deposit, 0);
    assert_eq!(s0.max_single_market_loss_bps, 1_000);
    assert_eq!(s0.max_cluster_loss_bps, 3_000);
    assert_eq!(s0.max_util_cap_bps, 7_000);
    assert_eq!(s0.sitg_basis_reserve_micro, 1_500_000_000_000); // exact $1.5M (30% of $5M)
    assert_eq!(s1.notice_sec, 604_800);
    assert_eq!(s1.epoch_sec, 86_400);
    assert_eq!(s1.max_epoch_outflow_bps, 500);
    assert_eq!(s1.max_single_market_loss_bps, 250);
    assert_eq!(s1.max_cluster_loss_bps, 900);
    assert_eq!(s1.max_util_cap_bps, 8_000);
    assert_eq!(s2.notice_sec, 259_200);
    assert_eq!(s2.epoch_sec, 43_200);
    assert_eq!(s2.max_epoch_outflow_bps, 1_000);
    assert_eq!(s2.max_single_market_loss_bps, 200);
    assert_eq!(s2.max_cluster_loss_bps, 600);
    assert_eq!(s2.global_dd_halt_bps, 1_500);
    assert_eq!(s2.max_util_cap_bps, 8_000);
    assert_eq!(s3.notice_sec, 86_400);
    assert_eq!(s3.epoch_sec, 21_600);
    assert_eq!(s3.max_epoch_outflow_bps, 2_000);
    assert_eq!(s3.max_single_market_loss_bps, 0);
    assert_eq!(s3.max_cluster_loss_bps, 0);
    assert_eq!(s3.max_util_cap_bps, 2_820);

    // 2. [S3R2-P0-1 + S3R2-P0-2] 4-tranche ROUTE_YIELD from admin_usdc_pk (ins_vault_pk FORBIDDEN even for admin!)
    //    + negative SETTLE_SENIOR_BASIS exact 1:1 SPL conservation into ins_vault_pk!
    bytemuck::from_bytes_mut::<GlobalConfig>(
        &mut store.get_mut(&to_pk(global_pk)).unwrap().data,
    )
    .set_protocol_usdc_float_cents(1_000_000); // $10,000 in $0.01 units matching ins_vault_pk

    let ins_pre = read_spl_amount(&store, ins_vault_pk);
    let admin_pre = read_spl_amount(&store, admin_usdc_pk);
    let mut ry4 = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    ry4.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
    ry4.amount_micro = 1_000_000_000; // $1,000 -> 150 SITG, 200 mTAIL, 550 mLP, 100 Senior
    let n_ry4 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &ry4,
        &mut ix_buf,
    )
    .unwrap();
    // Non-admin caller trying to drain global.insurance_vault MUST fail UnauthorizedCaller (6013)!
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3 0x25 Non-admin insurance_vault drain blocked",
            vec![
                (global_pk, false, true),
                (alice_pk, true, false),
                (tv_pks[0], false, true),
                (tv_pks[1], false, true),
                (tv_pks[2], false, true),
                (tv_pks[3], false, true),
                (ins_vault_pk, false, true),
                (uv_pks[0], false, true),
                (uv_pks[1], false, true),
                (uv_pks[2], false, true),
                (uv_pks[3], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_ry4],
        ),
        Err("Custom(6013)".to_string())
    );
    // Even admin MUST fail UnauthorizedCaller (6013) if passing src_ata == global.insurance_vault!
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3R2 0x25 Admin insurance_vault drain blocked",
            vec![
                (global_pk, false, true),
                (admin_pk, true, false),
                (tv_pks[0], false, true),
                (tv_pks[1], false, true),
                (tv_pks[2], false, true),
                (tv_pks[3], false, true),
                (ins_vault_pk, false, true),
                (uv_pks[0], false, true),
                (uv_pks[1], false, true),
                (uv_pks[2], false, true),
                (uv_pks[3], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_ry4],
        ),
        Err("Custom(6013)".to_string())
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x25 RouteYield(4-tranche from admin_usdc)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[0], false, true),
            (tv_pks[1], false, true),
            (tv_pks[2], false, true),
            (tv_pks[3], false, true),
            (admin_usdc_pk, false, true),
            (uv_pks[0], false, true),
            (uv_pks[1], false, true),
            (uv_pks[2], false, true),
            (uv_pks[3], false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_ry4],
    );
    assert_eq!(admin_pre - read_spl_amount(&store, admin_usdc_pk), 1_000_000_000);
    assert_eq!(read_spl_amount(&store, ins_vault_pk), ins_pre);
    assert_eq!(
        bytemuck::from_bytes::<GlobalConfig>(&store[&to_pk(global_pk)].data)
            .protocol_usdc_float_cents(),
        1_000_000
    );
    assert_eq!(read_spl_amount(&store, uv_pks[0]), 5_000_150_000_000);
    assert_eq!(read_spl_amount(&store, uv_pks[1]), 200_000_000);
    assert_eq!(read_spl_amount(&store, uv_pks[2]), 10_000_550_000_000);
    assert_eq!(read_spl_amount(&store, uv_pks[3]), 50_000_100_000_000);

    // -$187.5K Senior basis shock -> 100% absorbed by SITG Basis Reserve -> routes to ins_vault_pk!
    let mut sb_neg = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb_neg.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb_neg.basis_pnl_micro = -187_500_000_000;
    let n_sbn = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_neg,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x25 SettleSeniorBasis(-$187.5K)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[0], false, true),
            (tv_pks[3], false, true),
            (uv_pks[0], false, true),
            (uv_pks[3], false, true),
            (ins_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_sbn],
    );
    assert_eq!(
        read_spl_amount(&store, uv_pks[0]),
        5_000_150_000_000 - 187_500_000_000
    );
    assert_eq!(
        read_spl_amount(&store, uv_pks[3]),
        50_000_100_000_000
    );
    assert_eq!(
        read_spl_amount(&store, ins_vault_pk) - ins_pre,
        187_500_000_000
    );
    let s0_post_basis = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[0])].data);
    let s3_post_basis = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data);
    assert_eq!(s3_post_basis.realized_equity_micro, 50_000_100_000_000); // 0.00% Senior loss & 1:1 SPL parity!
    assert_eq!(
        s0_post_basis.sitg_basis_reserve_micro,
        1_500_045_000_000 - 187_500_000_000
    );

    // 3. [S3-P0-1] Full mTAIL wipe -> deposit blocked -> stale ticket pruned -> 0x35:6 ROTATE_EPOCH_MINT -> old tokens rejected!
    let alice_tail_e0_pk = [0x31u8; 32];
    let bob_tail_e0_pk = [0x32u8; 32];
    store.insert(
        to_pk(alice_tail_e0_pk),
        make_spl_token(rm_pks[1], alice_pk, 0),
    );
    store.insert(to_pk(bob_tail_e0_pk), make_spl_token(rm_pks[1], bob_pk, 0));

    let mut dep_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_a.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_a.tranche_kind = TRANCHE_MTAIL;
    dep_a.amount_or_shares = 800_000_000;
    let n_da = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_a,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Alice Deposit mTAIL($800)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (tv_pks[1], false, true),
            (alice_usdc_pk, false, true),
            (uv_pks[1], false, true),
            (rm_pks[1], false, true),
            (alice_tail_e0_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_da],
    );
    let alice_e0_shares = read_spl_amount(&store, alice_tail_e0_pk);
    assert!(alice_e0_shares > 3_000_000);

    // Alice queues half in Ticket #1, keeps half unqueued
    let (t1_pk, t1_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tv_pks[1], &alice_pk, &1u64.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(t1_pk), make_sys_acct(0));
    let mut rw_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw_a.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw_a.tranche_kind = TRANCHE_MTAIL;
    rw_a.ticket_id = 1;
    rw_a.amount_or_shares = alice_e0_shares / 2;
    rw_a.bump = t1_bump;
    let n_rwa = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw_a,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Alice RequestWithdraw mTAIL(#1)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (tv_pks[1], false, true),
            (t1_pk, false, true),
            (alice_tail_e0_pk, false, true),
            (qe_pks[1], false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_rwa],
    );

    // [P0-1] Alice ALSO pledges 1/4 of her epoch-0 mTAIL shares into CollateralExt BEFORE wipe & rotation!
    let (alice_m_pk, alice_m_b) =
        derive_pda(&[SEED_MARGIN, &alice_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    let mut alice_m_acct = make_prog_acct(
        to_pk(CLEARING_ID),
        meridian_core::MARGIN_ACCOUNT_SIZE,
        10_000_000,
    );
    {
        let m = bytemuck::from_bytes_mut::<MarginAccount>(&mut alice_m_acct.data);
        m.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
        m.owner = alice_pk;
        m.bump = alice_m_b;
    }
    store.insert(to_pk(alice_m_pk), alice_m_acct);
    let (alice_ce_pk, alice_ce_b) =
        derive_pda(&[SEED_COLLATERAL_EXT, &alice_m_pk], &CLEARING_ID).unwrap();
    let (tail_cv_pk, tail_cv_b) =
        derive_pda(&[SEED_COLLATERAL_VAULT, &rm_pks[1]], &CLEARING_ID).unwrap();
    store.insert(to_pk(alice_ce_pk), make_sys_acct(0));
    store.insert(to_pk(tail_cv_pk), make_sys_acct(0));
    let pledge_amt = alice_e0_shares / 4;
    let mut pl_e0 = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_e0.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_e0.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
    pl_e0.bump = alice_ce_b;
    pl_e0.vault_bump = tail_cv_b;
    pl_e0.haircut_bps_hint = 3_500;
    pl_e0.amount = pledge_amt;
    let n_ple0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &pl_e0,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x4B Alice Pledge epoch-0 mTAIL",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (alice_m_pk, false, true),
            (alice_ce_pk, false, true),
            (rm_pks[1], false, false),
            (tv_pks[1], false, false),
            (alice_tail_e0_pk, false, true),
            (tail_cv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_ple0],
    );
    assert!(
        bytemuck::from_bytes::<CollateralExt>(&store[&to_pk(alice_ce_pk)].data)
            .collateral_value_micro
            > 0
    );

    // Init Cluster 1 + Ledgers 1 & 2 (Market 2 for JELLY Sybil invariance!)
    let cluster_id = 1u64;
    let (cl_pk, cl_b) =
        derive_pda(&[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (lg1_pk, lg1_b) =
        derive_pda(&[SEED_MARKET_RISK_LEDGER, &1u64.to_le_bytes()], &CLEARING_ID).unwrap();
    let (lg2_pk, lg2_b) =
        derive_pda(&[SEED_MARKET_RISK_LEDGER, &2u64.to_le_bytes()], &CLEARING_ID).unwrap();
    store.insert(to_pk(cl_pk), make_sys_acct(0));
    store.insert(to_pk(lg1_pk), make_sys_acct(0));
    store.insert(to_pk(lg2_pk), make_sys_acct(0));

    let mut ca = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    ca.sub_op = RISK_SUBOP_INIT_CLUSTER;
    ca.cluster_id = cluster_id;
    ca.bump = cl_b;
    let n_ca = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitRiskLedgerOrCluster,
        &ca,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x0C InitCluster(1)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (cl_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_ca],
    );

    for (mid, lg_pk, lg_b, deff, tier) in [
        (1u64, lg1_pk, lg1_b, 50_000_000_000_000u64, MARKET_TIER_BLUE_CHIP),
        (2u64, lg2_pk, lg2_b, 2_000_000_000_000u64, MARKET_TIER_GRADUATED_CAP),
    ] {
        let mut la = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
        la.sub_op = RISK_SUBOP_INIT_LEDGER;
        la.market_id = mid;
        la.cluster_id = cluster_id;
        la.market_tier = tier;
        la.d_eff_micro = deff;
        la.bump = lg_b;
        let n_la = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitRiskLedgerOrCluster,
            &la,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            &format!("S3 0x0C InitLedger({mid})"),
            vec![
                (global_pk, false, false),
                (admin_pk, true, true),
                (mkt_pks[mid as usize], false, false),
                (lg_pk, false, true),
                (cl_pk, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_la],
        );
    }

    // Wipe mTAIL to $0 via 0x25 AbsorbBadDebt (verify real SPL transfer to insurance_vault!)
    {
        let sitg_m = bytemuck::from_bytes_mut::<TrancheVaultState>(
            &mut store.get_mut(&to_pk(tv_pks[0])).unwrap().data,
        );
        sitg_m.max_single_market_loss_bps = 0;
        let tail_m = bytemuck::from_bytes_mut::<TrancheVaultState>(
            &mut store.get_mut(&to_pk(tv_pks[1])).unwrap().data,
        );
        tail_m.max_single_market_loss_bps = 10_000;
        tail_m.max_cluster_loss_bps = 10_000;
        tail_m.global_dd_halt_bps = 10_000;
    }
    let ins_before_wipe = read_spl_amount(&store, ins_vault_pk);
    let mut bd_wipe = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd_wipe.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd_wipe.market_id = 1;
    bd_wipe.cluster_id = cluster_id;
    bd_wipe.amount_micro = 1_000_000_000; // $1,000 total in mTAIL
    let n_bw = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_wipe,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x25 AbsorbBadDebt(Wipe mTAIL + SPL)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (lg1_pk, false, true),
            (cl_pk, false, true),
            (tv_pks[0], false, true),
            (tv_pks[1], false, true),
            (tv_pks[2], false, true),
            (uv_pks[0], false, true),
            (uv_pks[1], false, true),
            (uv_pks[2], false, true),
            (ins_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_bw],
    );
    assert_eq!(read_spl_amount(&store, uv_pks[1]), 0);
    assert_eq!(
        read_spl_amount(&store, ins_vault_pk) - ins_before_wipe,
        1_000_000_000
    );
    let tail_wiped = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data);
    assert_eq!(tail_wiped.realized_equity_micro, 0);
    assert_eq!(tail_wiped.allow_deposit, 0);
    assert_eq!(tail_wiped.share_epoch, 1);

    // Bob's deposit into un-rotated wiped epoch MUST fail DepositsDisabled (6035)!
    let n_da_retry = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_a,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3 0x35 Deposit into wiped mTAIL blocked",
            vec![
                (global_pk, false, false),
                (bob_pk, true, true),
                (tv_pks[1], false, true),
                (bob_usdc_pk, false, true),
                (uv_pks[1], false, true),
                (rm_pks[1], false, true),
                (bob_tail_e0_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_da_retry],
        ),
        Err("Custom(6035)".to_string())
    );

    // [P0-2] Defense-in-depth: even if wiped mTAIL somehow had equity > 0 before rotation,
    //        0x35:1 RequestWithdraw MUST reject with DepositsDisabled (6035)!
    bytemuck::from_bytes_mut::<TrancheVaultState>(
        &mut store.get_mut(&to_pk(tv_pks[1])).unwrap().data,
    )
    .realized_equity_micro = 50_000_000;
    let (t_launder_pk, t_launder_b) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tv_pks[1], &alice_pk, &2u64.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(t_launder_pk), make_sys_acct(0));
    let mut rw_launder = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw_launder.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw_launder.tranche_kind = TRANCHE_MTAIL;
    rw_launder.ticket_id = 2;
    rw_launder.amount_or_shares = 5_000_000;
    rw_launder.bump = t_launder_b;
    let n_rwl = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw_launder,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3 0x35:1 Epoch-0 laundering blocked pre-rotation",
            vec![
                (global_pk, false, false),
                (alice_pk, true, true),
                (tv_pks[1], false, true),
                (t_launder_pk, false, true),
                (alice_tail_e0_pk, false, true),
                (qe_pks[1], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_rwl],
        ),
        Err("Custom(6035)".to_string())
    );
    bytemuck::from_bytes_mut::<TrancheVaultState>(
        &mut store.get_mut(&to_pk(tv_pks[1])).unwrap().data,
    )
    .realized_equity_micro = 0;

    // [P2-2] Prune stale Ticket #1 -> burns epoch-0 escrow, succeeds even with UNINITIALIZED a7_owner_usdc!
    let closed_ata_pk = [0xEEu8; 32];
    store.insert(to_pk(closed_ata_pk), make_sys_acct(0));
    let mut pr_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    pr_a.sub_op = TRANCHE_SUBOP_PRUNE_STALE_OR_DUST;
    pr_a.tranche_kind = TRANCHE_MTAIL;
    let n_pra = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &pr_a,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Prune stale Ticket #1 (closed ATA placeholder)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[1], false, true),
            (t1_pk, false, true),
            (qe_pks[1], false, true),
            (rm_pks[1], false, true),
            (uv_pks[1], false, true),
            (closed_ata_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_pra],
    );
    assert_eq!(read_spl_amount(&store, qe_pks[1]), 0);

    // 0x35:6 ROTATE_EPOCH_MINT creates fresh epoch-1 SPL receipt mint & queue escrow on SBF!
    let (rm_e1_pk, rm_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_RECEIPT_MINT,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &CLEARING_ID,
    )
    .unwrap();
    let (qe_e1_pk, qe_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_QUEUE_ESCROW,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(rm_e1_pk), make_sys_acct(0));
    store.insert(to_pk(qe_e1_pk), make_sys_acct(0));

    let mut rot = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rot.sub_op = TRANCHE_SUBOP_ROTATE_EPOCH_MINT;
    rot.tranche_kind = TRANCHE_MTAIL;
    rot.bump = rm_e1_b;
    rot._pad[0] = qe_e1_b;
    let n_rot = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rot,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35:6 RotateEpochMint(mTAIL -> epoch 1)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (tv_pks[1], false, true),
            (rm_e1_pk, false, true),
            (qe_e1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_rot],
    );

    // [P0-1] Post-rotation SBF check: Alice's epoch-0 CollateralExt refreshes to $0, unpledges cleanly,
    //        clears has_active_collateral_ext(), and rejects re-pledge with CollateralMintMismatch (6042)!
    let mut rf_e0 = zeroed_pod_struct::<ManageCollateralExtArgs>();
    rf_e0.sub_op = COLL_EXT_SUBOP_REFRESH_VALUATION;
    let n_rfe0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &rf_e0,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x4B:2 Post-rotation Refresh -> $0",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (alice_m_pk, false, true),
            (alice_ce_pk, false, true),
            (rm_pks[1], false, false),
            (tv_pks[1], false, false),
        ],
        &ix_buf[..n_rfe0],
    );
    assert_eq!(
        bytemuck::from_bytes::<CollateralExt>(&store[&to_pk(alice_ce_pk)].data)
            .collateral_value_micro,
        0
    );

    let mut unp_e0 = zeroed_pod_struct::<ManageCollateralExtArgs>();
    unp_e0.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
    unp_e0.amount = pledge_amt;
    let n_unpe0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &unp_e0,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x4B:1 Post-rotation Unpledge dead epoch-0 tokens",
        vec![
            (global_pk, false, false),
            (alice_pk, true, false),
            (alice_m_pk, false, true),
            (alice_ce_pk, false, true),
            (rm_pks[1], false, false),
            (tv_pks[1], false, false),
            (alice_tail_e0_pk, false, true),
            (tail_cv_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_unpe0],
    );
    assert!(
        !bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(alice_m_pk)].data)
            .has_active_collateral_ext()
    );
    let n_ple0_retry = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageCollateralExt,
        &pl_e0,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3 0x4B:0 Re-pledge dead epoch-0 rejected",
            vec![
                (global_pk, false, false),
                (alice_pk, true, true),
                (alice_m_pk, false, true),
                (alice_ce_pk, false, true),
                (rm_pks[1], false, false),
                (tv_pks[1], false, false),
                (alice_tail_e0_pk, false, true),
                (tail_cv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_ple0_retry],
        ),
        Err("Custom(6042)".to_string())
    );

    // Fresh depositor Bob mints exact 1:1 on epoch-1 mint!
    let bob_tail_e1_pk = [0x33u8; 32];
    store.insert(to_pk(bob_tail_e1_pk), make_spl_token(rm_e1_pk, bob_pk, 0));
    let mut dep_b = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_b.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_b.tranche_kind = TRANCHE_MTAIL;
    dep_b.amount_or_shares = 500_000_000;
    let n_db = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_b,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Bob Deposit mTAIL(epoch 1, 1:1)",
        vec![
            (global_pk, false, false),
            (bob_pk, true, true),
            (tv_pks[1], false, true),
            (bob_usdc_pk, false, true),
            (uv_pks[1], false, true),
            (rm_e1_pk, false, true),
            (bob_tail_e1_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_db],
    );
    assert_eq!(read_spl_amount(&store, bob_tail_e1_pk), 500_000_000);
    assert_eq!(read_spl_amount(&store, uv_pks[1]), 500_000_000);

    // Alice's old epoch-0 tokens are PERMANENTLY rejected (CollateralMintMismatch = 6042)!
    let (t2_pk, t2_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tv_pks[1], &alice_pk, &2u64.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(t2_pk), make_sys_acct(0));
    rw_a.ticket_id = 2;
    rw_a.bump = t2_bump;
    let n_rwa2 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw_a,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3 0x35 Old epoch-0 tokens permanently rejected",
            vec![
                (global_pk, false, false),
                (alice_pk, true, true),
                (tv_pks[1], false, true),
                (t2_pk, false, true),
                (alice_tail_e0_pk, false, true),
                (qe_e1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_rwa2],
        ),
        Err("Custom(6042)".to_string())
    );

    // 4. Blueprint §4 Senior 72h EMA T-Bill Switch + <=13.2% mLP Credit-Line & <=15% SOL Basis Covenants on SBF!
    let mut ema_arg = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    ema_arg.sub_op = TRANCHE_SUBOP_UPDATE_GATE_AND_IV;
    ema_arg.tranche_kind = TRANCHE_MUSD_SENIOR;
    ema_arg.ticket_id = 2;
    ema_arg.min_shares_or_assets_out = 250; // 2.50% < 4.20% -> T-bill mode ON
    let n_ema1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &ema_arg,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Senior 72h EMA < 4.2% -> T-Bill ON",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[3], false, true),
        ],
        &ix_buf[..n_ema1],
    );
    assert!(
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data)
            .is_senior_tbill_mode()
    );

    // New SOL basis deploy MUST fail SeniorCovenantBreached (6045) while T-bill mode is active!
    let mut basis_arg = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    basis_arg.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    basis_arg.tranche_kind = TRANCHE_MUSD_SENIOR;
    basis_arg.ticket_id = 4;
    basis_arg.amount_or_shares = 7_500_000_000_000; // 15% of $50M
    let n_b1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &basis_arg,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3 0x35 SOL basis blocked in T-Bill mode",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[3], false, true),
            ],
            &ix_buf[..n_b1],
        ),
        Err("Custom(6045)".to_string())
    );

    // Advance 72h & push EMA to 800 bps (>= 420) -> T-bill mode OFF -> 15% SOL basis & 13.2% mLP credit-line succeed!
    mollusk.sysvars.clock.unix_timestamp = now_ts + 259_200;
    ema_arg.min_shares_or_assets_out = 800;
    let n_ema2 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &ema_arg,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Senior 72h EMA >= 4.2% -> T-Bill OFF",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[3], false, true),
        ],
        &ix_buf[..n_ema2],
    );
    let n_b1_retry = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &basis_arg,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Senior SOL basis 15% restored",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[3], false, true),
        ],
        &ix_buf[..n_b1_retry],
    );

    // Set mLP instant cancelable CLOB cash to $8M (85% = $6.8M >= 13.2% * $50M = $6.6M)
    let mut clob_arg = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    clob_arg.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    clob_arg.tranche_kind = TRANCHE_MLP;
    clob_arg.ticket_id = 2;
    clob_arg.amount_or_shares = 8_000_000_000_000;
    let n_clob = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &clob_arg,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Set mLP CLOB cash ($8M)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[2], false, true),
        ],
        &ix_buf[..n_clob],
    );

    // 13.2% ($6.6M) succeeds; $6.6M + 1 fails SeniorCovenantBreached (6045)!
    let mut loan_arg = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    loan_arg.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    loan_arg.tranche_kind = TRANCHE_MUSD_SENIOR;
    loan_arg.ticket_id = 3;
    loan_arg.amount_or_shares = 6_600_000_000_000;
    let n_ln_ok = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &loan_arg,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Senior->mLP 13.2% credit line OK",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[3], false, true),
            (tv_pks[2], false, false),
        ],
        &ix_buf[..n_ln_ok],
    );
    loan_arg.amount_or_shares = 6_600_100_000_000; // > 13.2% of $50,000,100 ($6,600,013.20)
    let n_ln_bad = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &loan_arg,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3 0x35 Senior->mLP >13.2% rejected",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[3], false, true),
                (tv_pks[2], false, false),
            ],
            &ix_buf[..n_ln_bad],
        ),
        Err("Custom(6045)".to_string())
    );

    // 5. Blueprint §4.3 B: 80% Bank Run on mLP (IV = 110% <= 120%) -> 634 bps (6.35%) haircut on SBF!
    let alice_mlp_rec_pk = [0x34u8; 32];
    store.insert(
        to_pk(alice_mlp_rec_pk),
        make_spl_token(rm_pks[2], alice_pk, 0),
    );
    let mut dep_mlp = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_mlp.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_mlp.tranche_kind = TRANCHE_MLP;
    dep_mlp.amount_or_shares = 40_000_000_000_000; // $40M -> Alice owns 80% of $50M mLP!
    let n_dmlp = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_mlp,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Alice Deposit mLP($40M -> 80% share)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (tv_pks[2], false, true),
            (alice_usdc_pk, false, true),
            (uv_pks[2], false, true),
            (rm_pks[2], false, true),
            (alice_mlp_rec_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dmlp],
    );
    let alice_mlp_shares = read_spl_amount(&store, alice_mlp_rec_pk);
    let (tm1_pk, tm1_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tv_pks[2], &alice_pk, &1u64.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(tm1_pk), make_sys_acct(0));
    let mut rw_mlp = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw_mlp.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw_mlp.tranche_kind = TRANCHE_MLP;
    rw_mlp.ticket_id = 1;
    rw_mlp.amount_or_shares = alice_mlp_shares;
    rw_mlp.bump = tm1_bump;
    let n_rwm = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &rw_mlp,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 Alice RequestWithdraw 80% mLP",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (tv_pks[2], false, true),
            (tm1_pk, false, true),
            (alice_mlp_rec_pk, false, true),
            (qe_pks[2], false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_rwm],
    );
    // Set IV = 110% (11_000 <= 12_000), mature 72h notice, execute 1 epoch withdraw -> verify 634 bps haircut!
    let mut iv110 = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    iv110.sub_op = TRANCHE_SUBOP_UPDATE_GATE_AND_IV;
    iv110.tranche_kind = TRANCHE_MLP;
    iv110.extra_u64 = 11_000;
    let n_iv110 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &iv110,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 mLP IV=110%",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[2], false, true),
        ],
        &ix_buf[..n_iv110],
    );
    mollusk.sysvars.clock.unix_timestamp += 259_200;
    let mut ew_mlp = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    ew_mlp.sub_op = TRANCHE_SUBOP_EXECUTE_WITHDRAW;
    ew_mlp.tranche_kind = TRANCHE_MLP;
    let n_ewm = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &ew_mlp,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x35 ExecuteWithdraw 80% Bank Run (6.35% haircut)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, false),
            (tv_pks[2], false, true),
            (tm1_pk, false, true),
            (qe_pks[2], false, true),
            (rm_pks[2], false, true),
            (uv_pks[2], false, true),
            (alice_usdc_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_ewm],
    );
    let tm1_post = *bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(tm1_pk)].data);
    assert!(
        (630..=640).contains(&tm1_post.applied_haircut_bps),
        "expected ~634 bps (6.35%) queue haircut on 80% bank run, got {}",
        tm1_post.applied_haircut_bps
    );

    // 6. Blueprint §4.3 C: JELLY +400% Sybil Split on Market 2 (D_eff = $2M -> 8% = $160K):
    //    10x $410K split triggers anomaly fast-path on tx #1 -> mLP = $0, Senior = $0!
    let mlp_eq_pre_jelly =
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[2])].data)
            .realized_equity_micro;
    let mut bd_jelly = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd_jelly.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd_jelly.market_id = 2;
    bd_jelly.cluster_id = cluster_id;
    bd_jelly.amount_micro = 410_000_000_000; // $410K > 0.08 * $2M ($160K)
    let n_bj = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_jelly,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3 0x25 JELLY Sybil Fast-Path -> 100% ADL",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (lg2_pk, false, true),
            (cl_pk, false, true),
            (tv_pks[0], false, true),
            (tv_pks[1], false, true),
            (tv_pks[2], false, true),
            (mkt_pks[2], false, false),
        ],
        &ix_buf[..n_bj],
    );
    let lg2_post = *bytemuck::from_bytes::<MarketRiskLedger>(&store[&to_pk(lg2_pk)].data);
    assert_eq!(lg2_post.in_anomaly_cooldown, 1);
    assert_eq!(lg2_post.adl_extinguished_total_micro, 410_000_000_000);
    assert_eq!(
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[2])].data)
            .realized_equity_micro,
        mlp_eq_pre_jelly
    );
    assert_eq!(
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data)
            .realized_equity_micro,
        50_000_100_000_000
    );

    // 7. [S3R2-P0-1 + S3R2-P0-2 + S3R2-P2-2] SBF Mollusk proof:
    //    - Positive 0x25:2 with src_ata == ins_vault_pk MUST revert Custom(6013) even for admin;
    //    - Excess negative 0x25:2 spilling from SITG into Senior transfers BOTH sitg_covered & senior_loss
    //      into ins_vault_pk (0 stranded Senior USDC on partial loss AND full wipeout!);
    //    - Second negative 0x25:2 on already-wiped Senior keeps share_epoch == 1 (NOT 2!).
    let mut sb_pos_bad = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb_pos_bad.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb_pos_bad.basis_pnl_micro = 50_000_000;
    let n_spb = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_pos_bad,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S3R2 0x25:2+ Admin ins_vault blocked",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[0], false, true),
                (tv_pks[3], false, true),
                (uv_pks[0], false, true),
                (uv_pks[3], false, true),
                (ins_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_spb],
        ),
        Err("Custom(6013)".to_string())
    );

    let s0_pre_spill = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[0])].data);
    let s3_pre_spill = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data);
    let sitg_eq_s0 = s0_pre_spill.realized_equity_micro as u64;
    let sen_eq_s0 = s3_pre_spill.realized_equity_micro as u64;
    assert_eq!(read_spl_amount(&store, uv_pks[0]), sitg_eq_s0);
    assert_eq!(read_spl_amount(&store, uv_pks[3]), sen_eq_s0);
    let max_res_s = s0_pre_spill.sitg_basis_reserve_micro.min(sitg_eq_s0);
    let max_eq_s = (sitg_eq_s0 - max_res_s).saturating_sub(1_000_000);
    let expected_sitg_cov = max_res_s + max_eq_s;
    let partial_sen_loss = 10_000_000_000_000u64; // $10M spill into Senior

    let ins_pre_s1 = read_spl_amount(&store, ins_vault_pk);
    let mut sb_spill = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb_spill.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb_spill.basis_pnl_micro = -((expected_sitg_cov + partial_sen_loss) as i64);
    let n_sp1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_spill,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3R2 0x25:2- Excess Spill into Senior ($10M)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[0], false, true),
            (tv_pks[3], false, true),
            (uv_pks[0], false, true),
            (uv_pks[3], false, true),
            (ins_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_sp1],
    );
    let s0_post_s1 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[0])].data);
    let s3_post_s1 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data);
    assert_eq!(sitg_eq_s0 - read_spl_amount(&store, uv_pks[0]), expected_sitg_cov);
    assert_eq!(
        read_spl_amount(&store, uv_pks[0]),
        s0_post_s1.realized_equity_micro as u64
    );
    assert_eq!(sen_eq_s0 - read_spl_amount(&store, uv_pks[3]), partial_sen_loss);
    assert_eq!(
        read_spl_amount(&store, uv_pks[3]),
        s3_post_s1.realized_equity_micro as u64
    );
    assert_eq!(
        read_spl_amount(&store, ins_vault_pk) - ins_pre_s1,
        expected_sitg_cov + partial_sen_loss
    );
    assert_eq!(s3_post_s1.share_epoch, 0);

    // Wipe remaining Senior equity to exact $0 SPL & $0 accounting -> share_epoch == 1
    let sen_rem_s = s3_post_s1.realized_equity_micro as u64;
    let ins_pre_s2 = read_spl_amount(&store, ins_vault_pk);
    sb_spill.basis_pnl_micro = -((sen_rem_s + 1_000_000_000) as i64);
    let n_sp2 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_spill,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3R2 0x25:2- Senior Full Wipeout (Zero Stranded USDC)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[0], false, true),
            (tv_pks[3], false, true),
            (uv_pks[0], false, true),
            (uv_pks[3], false, true),
            (ins_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_sp2],
    );
    let s3_post_s2 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data);
    assert_eq!(s3_post_s2.realized_equity_micro, 0);
    assert_eq!(read_spl_amount(&store, uv_pks[3]), 0);
    assert_eq!(s3_post_s2.allow_deposit, 0);
    assert_eq!(s3_post_s2.share_epoch, 1);
    assert_eq!(read_spl_amount(&store, ins_vault_pk) - ins_pre_s2, sen_rem_s);

    // Repeat negative shock on already-wiped Senior MUST keep share_epoch == 1 (NOT 2!)
    sb_spill.basis_pnl_micro = -500_000_000;
    let n_sp3 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_spill,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S3R2 0x25:2- Already-Wiped Senior Double-Epoch Guard",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (tv_pks[0], false, true),
            (tv_pks[3], false, true),
            (uv_pks[0], false, true),
            (uv_pks[3], false, true),
            (ins_vault_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_sp3],
    );
    let s3_post_s3 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data);
    assert_eq!(s3_post_s3.share_epoch, 1);
    assert_eq!(s3_post_s3.realized_equity_micro, 0);
    assert_eq!(read_spl_amount(&store, uv_pks[3]), 0);
}

// ============================================================================
// STAGE 4: REAL COMPILED-SBF CONSERVATION & ABI INVARIANT FUZZING SUITE
// ============================================================================

struct Stage4XorShift64(u64);

impl Stage4XorShift64 {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn range_u64(&mut self, lo: u64, hi_inclusive: u64) -> u64 {
        if hi_inclusive <= lo {
            return lo;
        }
        let span = hi_inclusive - lo + 1;
        lo + (self.next_u64() % span)
    }
}

fn read_spl_mint_supply(store: &BTreeMap<SbfPubkey, Account>, pk: [u8; 32]) -> u64 {
    let acc = &store[&to_pk(pk)];
    u64::from_le_bytes(acc.data[36..44].try_into().unwrap())
}

#[derive(Copy, Clone)]
struct Stage4GenesisBid {
    seq: u32,
    b_idx: usize,
    br_pk: [u8; 32],
    max_px: u64,
    esc: u64,
    salt: [u8; 32],
    commit: [u8; 32],
    cancelled: bool,
}

fn stage4_build_sum_tree_root(leaves: &[([u8; 32], u32, u64)]) -> [u8; 32] {
    if leaves.is_empty() {
        return [0u8; 32];
    }
    if leaves.len() == 1 {
        return leaves[0].0;
    }
    let width = leaves.len().next_power_of_two();
    let mut level: Vec<([u8; 32], u32, u64)> = Vec::with_capacity(width);
    level.extend_from_slice(leaves);
    while level.len() < width {
        level.push(([0u8; 32], 0, 0));
    }
    while level.len() > 1 {
        let mut next = Vec::with_capacity(level.len() / 2);
        for pair in level.chunks_exact(2) {
            let l = pair[0];
            let r = pair[1];
            let h = sum_tree_node_hash(&l.0, l.1, l.2, &r.0, r.1, r.2);
            next.push((h, l.1 + r.1, l.2 + r.2));
        }
        level = next;
    }
    level[0].0
}

#[test]
fn mollusk_stage4_sbf_abi_layout_and_size_locks() {
    use meridian_core::stage2_state::{
        CorrelationClusterState, STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET,
        STRUCTURED_SERIES_RECEIPT_MINT_OFFSET, STRUCTURED_SERIES_SETTLED_PAYOUT_OFFSET,
        STRUCTURED_SERIES_STATUS_OFFSET,
    };
    use meridian_core::state::MarketState;

    // 1. Exact footprint and 8-byte alignment locks across meridian-core PDAs
    assert_eq!(core::mem::size_of::<MarginAccount>(), 1_280);
    assert_eq!(core::mem::align_of::<MarginAccount>(), 8);
    assert_eq!(core::mem::size_of::<MarketState>(), 1_024);
    assert_eq!(core::mem::align_of::<MarketState>(), 8);
    assert_eq!(core::mem::size_of::<GlobalConfig>(), 512);
    assert_eq!(core::mem::align_of::<GlobalConfig>(), 8);
    assert_eq!(core::mem::size_of::<TrancheVaultState>(), 1_024);
    assert_eq!(core::mem::align_of::<TrancheVaultState>(), 8);
    assert_eq!(core::mem::size_of::<MarketRiskLedger>(), 128);
    assert_eq!(core::mem::align_of::<MarketRiskLedger>(), 8);
    assert_eq!(core::mem::size_of::<CorrelationClusterState>(), 128);
    assert_eq!(core::mem::align_of::<CorrelationClusterState>(), 8);
    assert_eq!(core::mem::size_of::<CollateralExt>(), 128);
    assert_eq!(core::mem::align_of::<CollateralExt>(), 8);
    assert_eq!(core::mem::size_of::<WithdrawNoticeTicket>(), 128);
    assert_eq!(core::mem::align_of::<WithdrawNoticeTicket>(), 8);
    assert_eq!(core::mem::size_of::<OptionSeriesState>(), 1_024);
    assert_eq!(core::mem::align_of::<OptionSeriesState>(), 8);

    // 2. Exact footprint and 8-byte alignment locks across meridian-structured-core PDAs
    assert_eq!(core::mem::size_of::<StructuredNoteSeries>(), 512);
    assert_eq!(core::mem::align_of::<StructuredNoteSeries>(), 8);
    assert_eq!(core::mem::size_of::<NoteReceiptAccount>(), 256);
    assert_eq!(core::mem::align_of::<NoteReceiptAccount>(), 8);
    assert_eq!(core::mem::size_of::<OpAmmPoolState>(), 512);
    assert_eq!(core::mem::align_of::<OpAmmPoolState>(), 8);
    assert_eq!(core::mem::size_of::<FairGenesisAuction>(), 8_192);
    assert_eq!(core::mem::align_of::<FairGenesisAuction>(), 8);
    assert_eq!(core::mem::size_of::<GenesisBidReceipt>(), 128);
    assert_eq!(core::mem::align_of::<GenesisBidReceipt>(), 8);
    assert_eq!(
        core::mem::size_of::<SeriesPoolBinding>(),
        SERIES_POOL_BINDING_SIZE
    );
    assert_eq!(core::mem::size_of::<SeriesPoolBinding>(), 32);
    assert_eq!(core::mem::align_of::<SeriesPoolBinding>(), 8);
    assert_eq!(core::mem::offset_of!(SeriesPoolBinding, discriminator), 0x00);
    assert_eq!(core::mem::offset_of!(SeriesPoolBinding, series_id), 0x08);
    assert_eq!(core::mem::offset_of!(SeriesPoolBinding, bound_pool_id), 0x10);
    assert_eq!(core::mem::offset_of!(SeriesPoolBinding, flags), 0x12);
    assert_eq!(core::mem::offset_of!(SeriesPoolBinding, bump), 0x13);
    assert_eq!(core::mem::offset_of!(SeriesPoolBinding, _pad), 0x14);
    assert_eq!(
        core::mem::offset_of!(SeriesPoolBinding, active_principal_micro),
        0x18
    );

    // 3. Stage 1-3 byte-offset locks on MarketState, TrancheVaultState, StructuredNoteSeries & FairGenesis
    assert_eq!(core::mem::offset_of!(MarketState, _reserved), 696);
    assert_eq!(
        <MarketState as bytemuck::Zeroable>::zeroed()._reserved.len(),
        41
    );

    assert_eq!(core::mem::offset_of!(TrancheVaultState, flags), 179);
    assert_eq!(core::mem::offset_of!(TrancheVaultState, total_shares), 184);
    assert_eq!(
        core::mem::offset_of!(TrancheVaultState, realized_equity_micro),
        232
    );
    assert_eq!(core::mem::offset_of!(TrancheVaultState, share_epoch), 272);
    assert_eq!(
        core::mem::offset_of!(TrancheVaultState, sitg_basis_reserve_micro),
        328
    );
    assert_eq!(
        core::mem::offset_of!(TrancheVaultState, queue_escrow_ata),
        400
    );
    assert_eq!(
        core::mem::offset_of!(TrancheVaultState, active_mint_epoch),
        432
    );
    assert_eq!(
        core::mem::offset_of!(TrancheVaultState, senior_basis_ema_last_ts_s),
        440
    );
    assert_eq!(
        core::mem::offset_of!(TrancheVaultState, senior_basis_ema_apr_bps),
        448
    );
    assert_eq!(
        core::mem::offset_of!(TrancheVaultState, deposit_tvl_cap_micro),
        456
    );
    assert_eq!(core::mem::offset_of!(TrancheVaultState, _reserved), 464);

    assert_eq!(core::mem::offset_of!(NoteReceiptAccount, bound_pool_flags), 0xB3);
    assert_eq!(core::mem::offset_of!(NoteReceiptAccount, bound_pool_id), 0xB4);
    assert_eq!(core::mem::offset_of!(NoteReceiptAccount, _reserved), 0xB8);

    assert_eq!(
        core::mem::offset_of!(OpAmmPoolState, max_pool_tvl_cap_micro),
        0x170
    );
    assert_eq!(
        core::mem::offset_of!(OpAmmPoolState, active_underwritten_principal_micro),
        0x178
    );
    assert_eq!(core::mem::offset_of!(OpAmmPoolState, _reserved), 0x180);
    assert_eq!(
        core::mem::size_of::<meridian_structured_core::OpAmmPoolTvlCapExt>(),
        8
    );
    assert_eq!(
        core::mem::size_of::<meridian_core::state::GovernanceTimelock>(),
        256
    );
    assert_eq!(
        core::mem::offset_of!(meridian_core::state::GovernanceTimelock, _reserved),
        136
    );

    assert_eq!(core::mem::offset_of!(StructuredNoteSeries, discriminator), 0);
    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, early_exit_fee_bps),
        0x0F4
    );
    {
        let mut s_probe: StructuredNoteSeries = bytemuck::Zeroable::zeroed();
        s_probe.early_exit_fee_bps =
            50 | SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED;
        assert_eq!(s_probe.early_exit_fee_bps_val(), 50);
        assert!(s_probe.is_pool_bound());
        assert!(s_probe.is_cap_tracked());
    }
    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, receipt_mint),
        STRUCTURED_SERIES_RECEIPT_MINT_OFFSET
    );
    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, nav_per_share_micro),
        STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET
    );
    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, status),
        STRUCTURED_SERIES_STATUS_OFFSET
    );
    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, settled_payout_per_share_micro),
        STRUCTURED_SERIES_SETTLED_PAYOUT_OFFSET
    );

    assert_eq!(core::mem::offset_of!(FairGenesisAuction, cancelled_count), 0x1AC);
    assert_eq!(core::mem::offset_of!(FairGenesisAuction, p1_cleared_lots), 0x1B0);
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, p2_reveal_end_slot),
        0x1B8
    );
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, pol_reserve_lots),
        0x1C0
    );
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, treasury_usdc_micro),
        0x1D0
    );
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, p2_clearing_locked),
        0x1F2
    );
    assert_eq!(core::mem::offset_of!(FairGenesisAuction, p1_end_bid_seq), 0x1F4);
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, p2_revealed_pending_settle),
        0x1F8
    );
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, price_histogram_usdc),
        0x200
    );

    assert_eq!(core::mem::size_of::<FinalizeP1Args>(), 64);
    assert_eq!(
        core::mem::offset_of!(FinalizeP1Args, below_floor_escrow_micro),
        56
    );
}

#[test]
fn mollusk_stage4_sbf_mtuve_conservation_invariant_fuzz() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let base_ts = 1_772_000_000i64;
    mollusk.sysvars.clock.unix_timestamp = base_ts;

    let admin_pk = [0x41u8; 32];
    let user_pks: [[u8; 32]; 3] = [[0x42u8; 32], [0x43u8; 32], [0x44u8; 32]];
    let usdc_mint_pk = [0x45u8; 32];
    let jito_mint_pk = [0x46u8; 32];
    let jito_pool_pk = [0x47u8; 32];
    let ins_vault_pk = [0x48u8; 32];
    let admin_usdc_pk = [0x51u8; 32];
    let user_usdc_pks: [[u8; 32]; 3] = [[0x52u8; 32], [0x53u8; 32], [0x54u8; 32]];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(500_000_000_000));
    for upk in user_pks {
        store.insert(to_pk(upk), make_sys_acct(100_000_000_000));
    }
    store.insert(to_pk(global_pk), make_sys_acct(0));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 500_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 10_000_000_000),
    );
    store.insert(
        to_pk(admin_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 200_000_000_000_000),
    );
    for (upk, uata) in user_pks.iter().zip(user_usdc_pks.iter()) {
        store.insert(
            to_pk(*uata),
            make_spl_token(usdc_mint_pk, *upk, 50_000_000_000_000),
        );
    }

    let initial_total_usdc: u64 = read_spl_amount(&store, ins_vault_pk)
        + read_spl_amount(&store, admin_usdc_pk)
        + user_usdc_pks
            .iter()
            .map(|pk| read_spl_amount(&store, *pk))
            .sum::<u64>();

    let mut ix_buf = [0u8; 1024];

    // 0x00 InitGlobalConfig
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x19u8; 32],
            group_spot_micro_usdc: [150_000_000, 90_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S4-MTUVE 0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );

    // 0x01 InitMarketAndSlab (Market 1, Blue-Chip)
    let market_id = 1u16;
    let (mkt_pk, mkt_bump) =
        derive_pda(&[SEED_MARKET_STATE, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (mkt_v_pk, mkt_v_bump) =
        derive_pda(&[SEED_MARKET_VAULT, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    let (slab_pk, slab_bump) =
        derive_pda(&[SEED_SLAB, &market_id.to_le_bytes()], &CLEARING_ID).unwrap();
    store.insert(to_pk(mkt_pk), make_sys_acct(0));
    store.insert(to_pk(mkt_v_pk), make_sys_acct(0));
    store.insert(
        to_pk(slab_pk),
        make_prog_acct(to_pk(CLEARING_ID), ORDERBOOK_SLAB_SIZE, 200_000_000),
    );
    let n1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: mkt_bump,
            vault_bump: mkt_v_bump,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: -2,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 10_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 100_000_000_000_000,
            resolution_spec_hash: [0u8; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S4-MTUVE 0x01 InitMarket(1)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (mkt_pk, false, true),
            (slab_pk, false, true),
            (mkt_v_pk, false, true),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n1],
    );

    // 0x0B Seeded Init for ALL 4 MTUVE tranches (including real SBF InitializeAccount3 + MintTo on mTAIL, mLP, Senior!)
    let mut tv_pks = [[0u8; 32]; 4];
    let mut uv_pks = [[0u8; 32]; 4];
    let mut rm_pks = [[0u8; 32]; 4];
    let mut qe_pks = [[0u8; 32]; 4];
    let seeds_micro: [u64; 4] = [
        5_000_000_000_000,  // SITG: $5M ($1.5M basis reserve)
        1_000_000_000_000,  // mTAIL: $1M seeded
        10_000_000_000_000, // mLP: $10M seeded
        50_000_000_000_000, // mUSD-Senior: $50M seeded
    ];
    for kind in [
        TRANCHE_SITG,
        TRANCHE_MTAIL,
        TRANCHE_MLP,
        TRANCHE_MUSD_SENIOR,
    ] {
        let (tv_pk, tv_bump) = derive_pda(&[SEED_TRANCHE_VAULT, &[kind]], &CLEARING_ID).unwrap();
        let (uv_pk, uv_bump) =
            derive_pda(&[SEED_TRANCHE_TOKEN_VAULT, &[kind]], &CLEARING_ID).unwrap();
        tv_pks[kind as usize] = tv_pk;
        uv_pks[kind as usize] = uv_pk;
        store.insert(to_pk(tv_pk), make_sys_acct(0));
        store.insert(to_pk(uv_pk), make_sys_acct(0));

        let mut tv_args = zeroed_pod_struct::<InitTrancheVaultArgs>();
        tv_args.tranche_kind = kind;
        tv_args.allow_deposit = if kind == TRANCHE_SITG { 0 } else { 1 };
        tv_args.bump = tv_bump;
        tv_args.token_vault_bump = uv_bump;
        tv_args.initial_seed_usdc_micro = seeds_micro[kind as usize];

        let mut accts = vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (tv_pk, false, true),
            (usdc_mint_pk, false, false),
            (uv_pk, false, true),
        ];
        if kind != TRANCHE_SITG {
            let (rm_pk, rm_bump) =
                derive_pda(&[SEED_TRANCHE_RECEIPT_MINT, &[kind]], &CLEARING_ID).unwrap();
            let (qe_pk, qe_bump) =
                derive_pda(&[SEED_TRANCHE_QUEUE_ESCROW, &[kind]], &CLEARING_ID).unwrap();
            rm_pks[kind as usize] = rm_pk;
            qe_pks[kind as usize] = qe_pk;
            store.insert(to_pk(rm_pk), make_sys_acct(0));
            store.insert(to_pk(qe_pk), make_sys_acct(0));
            tv_args.receipt_mint_bump = rm_bump;
            tv_args.queue_escrow_bump = qe_bump;
            accts.push((rm_pk, false, true));
            accts.push((qe_pk, false, true));
        }
        accts.push((SPL_TOKEN_PROGRAM_ID, false, false));
        accts.push((SYSTEM_PROGRAM_ID, false, false));
        accts.push((admin_usdc_pk, false, true));
        if kind != TRANCHE_SITG {
            let mut admin_rec_pk = [0xD9u8; 32];
            admin_rec_pk[31] = kind;
            store.insert(
                to_pk(admin_rec_pk),
                make_prog_acct(to_pk(SPL_TOKEN_PROGRAM_ID), SPL_TOKEN_ACCOUNT_LEN, 2_039_280),
            );
            accts.push((admin_rec_pk, false, true));
        }
        let n_tv = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitTrancheVault,
            &tv_args,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            &format!("S4-MTUVE 0x0B InitTranche({kind})"),
            accts,
            &ix_buf[..n_tv],
        );
    }

    // Strict post-tx conservation & parity invariant checker
    let assert_mtuve_invariants = |store: &BTreeMap<SbfPubkey, Account>, label: &str| {
        let mut vaults_usdc_sum = 0u64;
        for k in 0..4usize {
            let v = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[k])].data);
            assert!(
                v.realized_equity_micro >= 0,
                "negative realized_equity_micro on tranche {k} at {label}"
            );
            let uv_bal = read_spl_amount(store, uv_pks[k]);
            assert_eq!(
                v.realized_equity_micro as u64, uv_bal,
                "1:1 SPL-to-accounting drift on tranche {k} at {label}"
            );
            vaults_usdc_sum = vaults_usdc_sum.checked_add(uv_bal).unwrap();
            if k == 0 {
                assert!(
                    v.sitg_basis_reserve_micro <= v.realized_equity_micro as u64,
                    "SITG basis reserve exceeds equity at {label}"
                );
            } else if v.share_epoch == v.active_mint_epoch {
                let mint_sup = read_spl_mint_supply(store, v.receipt_mint) as u128;
                assert_eq!(
                    v.total_shares.to_u128(),
                    mint_sup,
                    "1:1 share-to-SPL-mint supply drift on tranche {k} at {label}"
                );
            }
        }
        let total_usdc = vaults_usdc_sum
            + read_spl_amount(store, ins_vault_pk)
            + read_spl_amount(store, admin_usdc_pk)
            + user_usdc_pks
                .iter()
                .map(|pk| read_spl_amount(store, *pk))
                .sum::<u64>();
        assert_eq!(
            total_usdc, initial_total_usdc,
            "Global USDC conservation violation at {label}"
        );
    };

    assert_mtuve_invariants(&store, "post 0x0B seeded init");

    // 0x0C InitCluster(1) + InitLedger(1, Blue-Chip, d_eff = $100M)
    let cluster_id = 1u64;
    let (cl_pk, cl_b) = derive_pda(
        &[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    let (lg_pk, lg_b) =
        derive_pda(&[SEED_MARKET_RISK_LEDGER, &1u64.to_le_bytes()], &CLEARING_ID).unwrap();
    store.insert(to_pk(cl_pk), make_sys_acct(0));
    store.insert(to_pk(lg_pk), make_sys_acct(0));

    let mut ca = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    ca.sub_op = RISK_SUBOP_INIT_CLUSTER;
    ca.cluster_id = cluster_id;
    ca.bump = cl_b;
    let n_ca = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitRiskLedgerOrCluster,
        &ca,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S4-MTUVE 0x0C InitCluster",
        vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (cl_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_ca],
    );

    let mut la = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    la.sub_op = RISK_SUBOP_INIT_LEDGER;
    la.market_id = 1;
    la.cluster_id = cluster_id;
    la.market_tier = MARKET_TIER_BLUE_CHIP;
    la.d_eff_micro = 100_000_000_000_000;
    la.bump = lg_b;
    let n_la = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitRiskLedgerOrCluster,
        &la,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S4-MTUVE 0x0C InitLedger",
        vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (mkt_pk, false, false),
            (lg_pk, false, true),
            (cl_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_la],
    );

    // Pre-create epoch-0 SPL receipt ATAs for all 3 users across mTAIL(1), mLP(2), Senior(3)
    let mut user_rec_pks = [[[0u8; 32]; 4]; 3];
    for (u_idx, upk) in user_pks.iter().enumerate() {
        for (k, rm_pk) in rm_pks.iter().enumerate().skip(1) {
            let mut rec_pk = [0x60u8; 32];
            rec_pk[30] = u_idx as u8;
            rec_pk[31] = k as u8;
            user_rec_pks[u_idx][k] = rec_pk;
            store.insert(to_pk(rec_pk), make_spl_token(*rm_pk, *upk, 0));
        }
    }

    let mut pending_tickets: Vec<(u8, usize, [u8; 32])> = Vec::new();
    let mut rng = Stage4XorShift64::new(0x54A6_E4D1_CAFE_BABEu64);
    let mut basis_flip = false;

    // Phase A: 16 deterministic-PRNG multi-actor SBF operations across all 4 tranches
    for step in 0..16usize {
        let mut op = rng.range_u64(0, 6);
        if op == 2 {
            // RequestWithdraw requires at least one user holding > 10_000_000 shares
            let has_holder = user_rec_pks.iter().any(|u_recs| {
                u_recs
                    .iter()
                    .skip(1)
                    .any(|&pk| read_spl_amount(&store, pk) > 10_000_000)
            });
            if !has_holder {
                op = 0;
            }
        } else if op == 3 && pending_tickets.is_empty() {
            op = 5;
        }

        match op {
            0 | 1 => {
                // 0x35:0 Deposit into randomized non-SITG tranche
                let u_idx = rng.range_u64(0, 2) as usize;
                let k = rng.range_u64(1, 3) as usize;
                let amt = rng.range_u64(10_000, 120_000) * 1_000_000;
                let v = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[k])].data);
                let mut d_args = zeroed_pod_struct::<ManageTrancheVaultArgs>();
                d_args.sub_op = TRANCHE_SUBOP_DEPOSIT;
                d_args.tranche_kind = k as u8;
                d_args.amount_or_shares = amt;
                let n = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ManageTrancheVault,
                    &d_args,
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    CLEARING_ID,
                    &format!("S4-MTUVE step {step} 0x35:0 Deposit(u={u_idx},k={k})"),
                    vec![
                        (global_pk, false, false),
                        (user_pks[u_idx], true, true),
                        (tv_pks[k], false, true),
                        (user_usdc_pks[u_idx], false, true),
                        (uv_pks[k], false, true),
                        (v.receipt_mint, false, true),
                        (user_rec_pks[u_idx][k], false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n],
                );
            }
            2 => {
                // 0x35:1 RequestWithdraw from a randomized share holder
                let mut candidates = Vec::new();
                for (u_idx, u_recs) in user_rec_pks.iter().enumerate() {
                    for (k, &rec_pk) in u_recs.iter().enumerate().skip(1) {
                        let bal = read_spl_amount(&store, rec_pk);
                        if bal > 10_000_000 {
                            candidates.push((u_idx, k, bal));
                        }
                    }
                }
                let pick = (rng.next_u64() as usize) % candidates.len();
                let (u_idx, k, bal) = candidates[pick];
                let pct = rng.range_u64(15, 35);
                let req_shares = ((bal as u128 * pct as u128) / 100) as u64;
                let v = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[k])].data);
                let tid = v.next_ticket_id;
                let (t_pk, t_b) = derive_pda(
                    &[
                        SEED_WITHDRAW_TICKET,
                        &tv_pks[k],
                        &user_pks[u_idx],
                        &tid.to_le_bytes(),
                    ],
                    &CLEARING_ID,
                )
                .unwrap();
                store.insert(to_pk(t_pk), make_sys_acct(0));
                let mut rw = zeroed_pod_struct::<ManageTrancheVaultArgs>();
                rw.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
                rw.tranche_kind = k as u8;
                rw.ticket_id = tid;
                rw.amount_or_shares = req_shares;
                rw.bump = t_b;
                let n = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ManageTrancheVault,
                    &rw,
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    CLEARING_ID,
                    &format!("S4-MTUVE step {step} 0x35:1 RequestWithdraw(u={u_idx},k={k})"),
                    vec![
                        (global_pk, false, false),
                        (user_pks[u_idx], true, true),
                        (tv_pks[k], false, true),
                        (t_pk, false, true),
                        (user_rec_pks[u_idx][k], false, true),
                        (v.queue_escrow_ata, false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                        (SYSTEM_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n],
                );
                pending_tickets.push((k as u8, u_idx, t_pk));
            }
            3 => {
                // 0x35:2 ExecuteWithdraw on a matured pending ticket
                let (kind, u_idx, t_pk) = pending_tickets.remove(0);
                let k = kind as usize;
                let v = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[k])].data);
                let tk = *bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t_pk)].data);
                let target_ts = tk
                    .earliest_settle_ts_s
                    .max(v.last_epoch_settle_ts_s.saturating_add(v.epoch_sec as i64))
                    .saturating_add(60);
                if mollusk.sysvars.clock.unix_timestamp < target_ts {
                    mollusk.sysvars.clock.unix_timestamp = target_ts;
                }
                let mut ew = zeroed_pod_struct::<ManageTrancheVaultArgs>();
                ew.sub_op = TRANCHE_SUBOP_EXECUTE_WITHDRAW;
                ew.tranche_kind = kind;
                let n = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ManageTrancheVault,
                    &ew,
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    CLEARING_ID,
                    &format!("S4-MTUVE step {step} 0x35:2 ExecuteWithdraw(u={u_idx},k={k})"),
                    vec![
                        (global_pk, false, false),
                        (user_pks[u_idx], true, false),
                        (tv_pks[k], false, true),
                        (t_pk, false, true),
                        (v.queue_escrow_ata, false, true),
                        (v.receipt_mint, false, true),
                        (uv_pks[k], false, true),
                        (user_usdc_pks[u_idx], false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n],
                );
                let tk_post =
                    *bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t_pk)].data);
                if tk_post.status == TICKET_STATUS_PENDING {
                    pending_tickets.push((kind, u_idx, t_pk));
                } else {
                    assert_eq!(tk_post.status, TICKET_STATUS_SETTLED);
                }
            }
            4 => {
                // 0x25:0 AbsorbBadDebt partial shock (strictly verifying Senior ADL-exempt wall!)
                let sen_loss_pre = bytemuck::from_bytes::<TrancheVaultState>(
                    &store[&to_pk(tv_pks[3])].data,
                )
                .cum_losses_absorbed_micro;
                let debt_amt = rng.range_u64(5_000, 60_000) * 1_000_000;
                let mut bd = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
                bd.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
                bd.market_id = 1;
                bd.cluster_id = cluster_id;
                bd.amount_micro = debt_amt;
                let n = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
                    &bd,
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    CLEARING_ID,
                    &format!("S4-MTUVE step {step} 0x25:0 AbsorbBadDebt({debt_amt})"),
                    vec![
                        (global_pk, false, false),
                        (admin_pk, true, false),
                        (lg_pk, false, true),
                        (cl_pk, false, true),
                        (tv_pks[0], false, true),
                        (tv_pks[1], false, true),
                        (tv_pks[2], false, true),
                        (uv_pks[0], false, true),
                        (uv_pks[1], false, true),
                        (uv_pks[2], false, true),
                        (ins_vault_pk, false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n],
                );
                let sen_loss_post = bytemuck::from_bytes::<TrancheVaultState>(
                    &store[&to_pk(tv_pks[3])].data,
                )
                .cum_losses_absorbed_micro;
                assert_eq!(
                    sen_loss_post, sen_loss_pre,
                    "Senior cum_losses_absorbed_micro MUST NEVER increase from 0x25:0 CLOB bad debt"
                );
            }
            5 => {
                // 0x25:1 4-Tranche External-ATA Yield Routing
                let yield_amt = rng.range_u64(10_000, 80_000) * 1_000_000;
                let mut ry = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
                ry.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
                ry.amount_micro = yield_amt;
                let n = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
                    &ry,
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    CLEARING_ID,
                    &format!("S4-MTUVE step {step} 0x25:1 RouteYield({yield_amt})"),
                    vec![
                        (global_pk, false, false),
                        (admin_pk, true, false),
                        (tv_pks[0], false, true),
                        (tv_pks[1], false, true),
                        (tv_pks[2], false, true),
                        (tv_pks[3], false, true),
                        (admin_usdc_pk, false, true),
                        (uv_pks[0], false, true),
                        (uv_pks[1], false, true),
                        (uv_pks[2], false, true),
                        (uv_pks[3], false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n],
                );
            }
            _ => {
                // 0x25:2 Senior Basis positive/negative shock + 0x35:5 Senior 72h EMA T-bill toggle
                let mag = rng.range_u64(10_000, 75_000) * 1_000_000;
                basis_flip = !basis_flip;
                let mut sb = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
                sb.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
                if basis_flip {
                    sb.basis_pnl_micro = mag as i64;
                    let n = encode_instruction_with_opcode(
                        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
                        &sb,
                        &mut ix_buf,
                    )
                    .unwrap();
                    let _ = exec_sbf(
                        &mollusk,
                        &mut store,
                        CLEARING_ID,
                        &format!("S4-MTUVE step {step} 0x25:2+ SeniorBasis(+{mag})"),
                        vec![
                            (global_pk, false, false),
                            (admin_pk, true, false),
                            (tv_pks[0], false, true),
                            (tv_pks[3], false, true),
                            (admin_usdc_pk, false, true),
                            (uv_pks[3], false, true),
                            (SPL_TOKEN_PROGRAM_ID, false, false),
                        ],
                        &ix_buf[..n],
                    );
                } else {
                    let sen_loss_pre = bytemuck::from_bytes::<TrancheVaultState>(
                        &store[&to_pk(tv_pks[3])].data,
                    )
                    .cum_losses_absorbed_micro;
                    sb.basis_pnl_micro = -(mag as i64);
                    let n = encode_instruction_with_opcode(
                        meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
                        &sb,
                        &mut ix_buf,
                    )
                    .unwrap();
                    let _ = exec_sbf(
                        &mollusk,
                        &mut store,
                        CLEARING_ID,
                        &format!("S4-MTUVE step {step} 0x25:2- SeniorBasis(-{mag})"),
                        vec![
                            (global_pk, false, false),
                            (admin_pk, true, false),
                            (tv_pks[0], false, true),
                            (tv_pks[3], false, true),
                            (uv_pks[0], false, true),
                            (uv_pks[3], false, true),
                            (ins_vault_pk, false, true),
                            (SPL_TOKEN_PROGRAM_ID, false, false),
                        ],
                        &ix_buf[..n],
                    );
                    // SITG 30% basis reserve ($1.5M) fully shields this shock -> Senior untouched!
                    let sen_loss_post = bytemuck::from_bytes::<TrancheVaultState>(
                        &store[&to_pk(tv_pks[3])].data,
                    )
                    .cum_losses_absorbed_micro;
                    assert_eq!(sen_loss_post, sen_loss_pre);
                }

                // Exercise 0x35:5 Senior 72h EMA T-bill switch
                mollusk.sysvars.clock.unix_timestamp += 259_200;
                let obs_apr_bps = if basis_flip { 210 } else { 780 };
                let mut ema_arg = zeroed_pod_struct::<ManageTrancheVaultArgs>();
                ema_arg.sub_op = TRANCHE_SUBOP_UPDATE_GATE_AND_IV;
                ema_arg.tranche_kind = TRANCHE_MUSD_SENIOR;
                ema_arg.ticket_id = 2;
                ema_arg.min_shares_or_assets_out = obs_apr_bps;
                let n_ema = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ManageTrancheVault,
                    &ema_arg,
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    CLEARING_ID,
                    &format!("S4-MTUVE step {step} 0x35:5 SeniorEMA({obs_apr_bps})"),
                    vec![
                        (global_pk, false, false),
                        (admin_pk, true, false),
                        (tv_pks[3], false, true),
                    ],
                    &ix_buf[..n_ema],
                );
                let is_tbill = bytemuck::from_bytes::<TrancheVaultState>(
                    &store[&to_pk(tv_pks[3])].data,
                )
                .is_senior_tbill_mode();
                assert_eq!(is_tbill, obs_apr_bps < 420);
            }
        }
        assert_mtuve_invariants(&store, &format!("Phase A step {step}"));
    }

    // Phase B: Full mTAIL wipeout + un-rotated yield redirect to SITG + stale ticket prune
    //          + 0x35:6 epoch-1 mint rotation + 0x4B CollateralExt post-rotation $0 unpledge!
    // Step 17: Ensure Alice holds epoch-0 mTAIL shares
    {
        let mut dep_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        dep_a.sub_op = TRANCHE_SUBOP_DEPOSIT;
        dep_a.tranche_kind = TRANCHE_MTAIL;
        dep_a.amount_or_shares = 50_000_000_000; // $50k
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &dep_a,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 17 Alice Deposit mTAIL",
            vec![
                (global_pk, false, false),
                (user_pks[0], true, true),
                (tv_pks[1], false, true),
                (user_usdc_pks[0], false, true),
                (uv_pks[1], false, true),
                (rm_pks[1], false, true),
                (user_rec_pks[0][1], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        assert_mtuve_invariants(&store, "Phase B step 17 Alice deposit mTAIL");
    }

    // Step 18: Alice queues 1/3 of her epoch-0 mTAIL shares in a withdraw ticket
    let alice_tail_bal = read_spl_amount(&store, user_rec_pks[0][1]);
    {
        let v1 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data);
        let tid = v1.next_ticket_id;
        let (t_pk, t_b) = derive_pda(
            &[
                SEED_WITHDRAW_TICKET,
                &tv_pks[1],
                &user_pks[0],
                &tid.to_le_bytes(),
            ],
            &CLEARING_ID,
        )
        .unwrap();
        store.insert(to_pk(t_pk), make_sys_acct(0));
        let mut rw = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        rw.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
        rw.tranche_kind = TRANCHE_MTAIL;
        rw.ticket_id = tid;
        rw.amount_or_shares = alice_tail_bal / 3;
        rw.bump = t_b;
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &rw,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 18 Alice RequestWithdraw mTAIL",
            vec![
                (global_pk, false, false),
                (user_pks[0], true, true),
                (tv_pks[1], false, true),
                (t_pk, false, true),
                (user_rec_pks[0][1], false, true),
                (qe_pks[1], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        pending_tickets.push((TRANCHE_MTAIL, 0, t_pk));
        assert_mtuve_invariants(&store, "Phase B step 18 Alice queue mTAIL");
    }

    // Step 19: Alice pledges 1/4 of her remaining epoch-0 mTAIL shares into CollateralExt (0x4B:0)
    let (alice_m_pk, alice_m_b) = derive_pda(
        &[SEED_MARGIN, &user_pks[0], &0u16.to_le_bytes()],
        &CLEARING_ID,
    )
    .unwrap();
    let mut alice_m_acct = make_prog_acct(
        to_pk(CLEARING_ID),
        meridian_core::MARGIN_ACCOUNT_SIZE,
        10_000_000,
    );
    {
        let m = bytemuck::from_bytes_mut::<MarginAccount>(&mut alice_m_acct.data);
        m.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
        m.owner = user_pks[0];
        m.bump = alice_m_b;
    }
    store.insert(to_pk(alice_m_pk), alice_m_acct);
    let (alice_ce_pk, alice_ce_b) =
        derive_pda(&[SEED_COLLATERAL_EXT, &alice_m_pk], &CLEARING_ID).unwrap();
    let (tail_cv_pk, tail_cv_b) =
        derive_pda(&[SEED_COLLATERAL_VAULT, &rm_pks[1]], &CLEARING_ID).unwrap();
    store.insert(to_pk(alice_ce_pk), make_sys_acct(0));
    store.insert(to_pk(tail_cv_pk), make_sys_acct(0));
    let pledge_amt = read_spl_amount(&store, user_rec_pks[0][1]) / 4;
    {
        let mut pl = zeroed_pod_struct::<ManageCollateralExtArgs>();
        pl.sub_op = COLL_EXT_SUBOP_PLEDGE;
        pl.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
        pl.bump = alice_ce_b;
        pl.vault_bump = tail_cv_b;
        pl.haircut_bps_hint = 3_500;
        pl.amount = pledge_amt;
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageCollateralExt,
            &pl,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 19 0x4B:0 Alice Pledge mTAIL",
            vec![
                (global_pk, false, false),
                (user_pks[0], true, true),
                (alice_m_pk, false, true),
                (alice_ce_pk, false, true),
                (rm_pks[1], false, false),
                (tv_pks[1], false, false),
                (user_rec_pks[0][1], false, true),
                (tail_cv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        assert!(
            bytemuck::from_bytes::<CollateralExt>(&store[&to_pk(alice_ce_pk)].data)
                .collateral_value_micro
                > 0
        );
        assert_mtuve_invariants(&store, "Phase B step 19 Alice pledge CollateralExt");
    }

    // Step 20: Full wipeout of mTAIL via 0x25:0 (verify Senior ADL-exempt wall + exact $0 SPL parity!)
    mollusk.sysvars.clock.unix_timestamp += 86_401;
    {
        let sitg_m = bytemuck::from_bytes_mut::<TrancheVaultState>(
            &mut store.get_mut(&to_pk(tv_pks[0])).unwrap().data,
        );
        sitg_m.max_single_market_loss_bps = 0;
        let tail_m = bytemuck::from_bytes_mut::<TrancheVaultState>(
            &mut store.get_mut(&to_pk(tv_pks[1])).unwrap().data,
        );
        tail_m.max_single_market_loss_bps = 10_000;
        tail_m.max_cluster_loss_bps = 10_000;
        tail_m.global_dd_halt_bps = 10_000;
    }
    let tail_eq_pre_wipe =
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data)
            .realized_equity_micro as u64;
    let sen_loss_pre_wipe =
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data)
            .cum_losses_absorbed_micro;
    {
        let mut bd_wipe = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
        bd_wipe.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
        bd_wipe.market_id = 1;
        bd_wipe.cluster_id = cluster_id;
        bd_wipe.amount_micro = tail_eq_pre_wipe;
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
            &bd_wipe,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 20 0x25:0 Wipe mTAIL",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (lg_pk, false, true),
                (cl_pk, false, true),
                (tv_pks[0], false, true),
                (tv_pks[1], false, true),
                (tv_pks[2], false, true),
                (uv_pks[0], false, true),
                (uv_pks[1], false, true),
                (uv_pks[2], false, true),
                (ins_vault_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        let tail_post = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data);
        assert_eq!(tail_post.realized_equity_micro, 0);
        assert_eq!(tail_post.allow_deposit, 0);
        assert_eq!(tail_post.share_epoch, 1);
        assert_eq!(tail_post.active_mint_epoch, 0);
        assert_eq!(
            bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[3])].data)
                .cum_losses_absorbed_micro,
            sen_loss_pre_wipe
        );
        bytemuck::from_bytes_mut::<TrancheVaultState>(
            &mut store.get_mut(&to_pk(tv_pks[0])).unwrap().data,
        )
        .max_single_market_loss_bps = 1_000;
        assert_mtuve_invariants(&store, "Phase B step 20 full mTAIL wipeout");
    }

    // Step 21: 0x25:1 Yield routing while mTAIL is wiped & un-rotated -> mTAIL's 20% redirects to SITG!
    {
        let sitg_pre = read_spl_amount(&store, uv_pks[0]);
        let mut ry_redir = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
        ry_redir.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
        ry_redir.amount_micro = 10_000_000_000; // $10k -> 35% ($3.5k) SITG, 0% mTAIL, 55% mLP, 10% Senior
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
            &ry_redir,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 21 0x25:1 Yield redirect to SITG",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[0], false, true),
                (tv_pks[1], false, true),
                (tv_pks[2], false, true),
                (tv_pks[3], false, true),
                (admin_usdc_pk, false, true),
                (uv_pks[0], false, true),
                (uv_pks[1], false, true),
                (uv_pks[2], false, true),
                (uv_pks[3], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        assert_eq!(read_spl_amount(&store, uv_pks[0]) - sitg_pre, 3_500_000_000);
        assert_eq!(read_spl_amount(&store, uv_pks[1]), 0);
        assert_mtuve_invariants(&store, "Phase B step 21 wiped yield redirect");
    }

    // Step 22: 0x35:3 Prune ALL stale epoch-0 mTAIL withdraw tickets
    let placeholder_ata_pk = [0xEFu8; 32];
    store.insert(to_pk(placeholder_ata_pk), make_sys_acct(0));
    let mut remaining_non_tail = Vec::new();
    for (kind, u_idx, t_pk) in pending_tickets.drain(..) {
        if kind != TRANCHE_MTAIL {
            remaining_non_tail.push((kind, u_idx, t_pk));
            continue;
        }
        let mut pr = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        pr.sub_op = TRANCHE_SUBOP_PRUNE_STALE_OR_DUST;
        pr.tranche_kind = TRANCHE_MTAIL;
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &pr,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 22 0x35:3 Prune stale mTAIL ticket",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[1], false, true),
                (t_pk, false, true),
                (qe_pks[1], false, true),
                (rm_pks[1], false, true),
                (uv_pks[1], false, true),
                (placeholder_ata_pk, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        assert_eq!(
            bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t_pk)].data).status,
            TICKET_STATUS_SWEPT_STALE_OR_DUST
        );
        assert_mtuve_invariants(&store, "Phase B step 22 prune stale mTAIL ticket");
    }
    pending_tickets = remaining_non_tail;
    assert_eq!(
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data)
            .total_tickets_active,
        0
    );

    // Step 23: 0x35:6 RotateEpochMint(mTAIL -> epoch 1)
    let (rm_e1_pk, rm_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_RECEIPT_MINT,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &CLEARING_ID,
    )
    .unwrap();
    let (qe_e1_pk, qe_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_QUEUE_ESCROW,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(rm_e1_pk), make_sys_acct(0));
    store.insert(to_pk(qe_e1_pk), make_sys_acct(0));
    {
        let mut rot = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        rot.sub_op = TRANCHE_SUBOP_ROTATE_EPOCH_MINT;
        rot.tranche_kind = TRANCHE_MTAIL;
        rot.bump = rm_e1_b;
        rot._pad[0] = qe_e1_b;
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &rot,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 23 0x35:6 RotateEpochMint(mTAIL -> epoch 1)",
            vec![
                (global_pk, false, false),
                (admin_pk, true, true),
                (tv_pks[1], false, true),
                (rm_e1_pk, false, true),
                (qe_e1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        let v1_rot = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data);
        assert_eq!(v1_rot.share_epoch, 1);
        assert_eq!(v1_rot.active_mint_epoch, 1);
        assert_eq!(v1_rot.allow_deposit, 1);
        assert_mtuve_invariants(&store, "Phase B step 23 epoch-1 rotation");
    }

    // Step 24: Post-rotation 0x4B:2 Refresh -> $0 MTM valuation + 0x4B:1 Unpledge
    {
        let mut rf = zeroed_pod_struct::<ManageCollateralExtArgs>();
        rf.sub_op = COLL_EXT_SUBOP_REFRESH_VALUATION;
        let n_rf = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageCollateralExt,
            &rf,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 24a 0x4B:2 Post-rotation Refresh -> $0",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (alice_m_pk, false, true),
                (alice_ce_pk, false, true),
                (rm_pks[1], false, false),
                (tv_pks[1], false, false),
            ],
            &ix_buf[..n_rf],
        );
        assert_eq!(
            bytemuck::from_bytes::<CollateralExt>(&store[&to_pk(alice_ce_pk)].data)
                .collateral_value_micro,
            0
        );

        let mut unp = zeroed_pod_struct::<ManageCollateralExtArgs>();
        unp.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
        unp.amount = pledge_amt;
        let n_unp = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageCollateralExt,
            &unp,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Step 24b 0x4B:1 Post-rotation Unpledge",
            vec![
                (global_pk, false, false),
                (user_pks[0], true, false),
                (alice_m_pk, false, true),
                (alice_ce_pk, false, true),
                (rm_pks[1], false, false),
                (tv_pks[1], false, false),
                (user_rec_pks[0][1], false, true),
                (tail_cv_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_unp],
        );
        assert!(
            !bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(alice_m_pk)].data)
                .has_active_collateral_ext()
        );
        assert_mtuve_invariants(&store, "Phase B step 24 post-rotation CollateralExt unpledge");
    }

    // Steps 25..29: Post-rotation epoch-1 deposits, yield routing, withdraw request & execute!
    let bob_tail_e1_pk = [0x71u8; 32];
    let carol_tail_e1_pk = [0x72u8; 32];
    store.insert(to_pk(bob_tail_e1_pk), make_spl_token(rm_e1_pk, user_pks[1], 0));
    store.insert(
        to_pk(carol_tail_e1_pk),
        make_spl_token(rm_e1_pk, user_pks[2], 0),
    );
    for (u_idx, rec_pk) in [(1usize, bob_tail_e1_pk), (2usize, carol_tail_e1_pk)] {
        let amt = rng.range_u64(40_000, 120_000) * 1_000_000;
        let mut dep = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        dep.sub_op = TRANCHE_SUBOP_DEPOSIT;
        dep.tranche_kind = TRANCHE_MTAIL;
        dep.amount_or_shares = amt;
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &dep,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            &format!("S4-MTUVE Post-Rot 0x35:0 Deposit(u={u_idx})"),
            vec![
                (global_pk, false, false),
                (user_pks[u_idx], true, true),
                (tv_pks[1], false, true),
                (user_usdc_pks[u_idx], false, true),
                (uv_pks[1], false, true),
                (rm_e1_pk, false, true),
                (rec_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        assert_mtuve_invariants(&store, &format!("Post-rot deposit u={u_idx}"));
    }

    // Yield routing now resumes flowing 20% to rotated epoch-1 mTAIL!
    let tail_pre_ry = read_spl_amount(&store, uv_pks[1]);
    {
        let mut ry = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
        ry.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
        ry.amount_micro = 20_000_000_000; // $20k -> $4k to epoch-1 mTAIL
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteSafetyWaterfall,
            &ry,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Post-Rot 0x25:1 RouteYield(epoch-1 mTAIL restored)",
            vec![
                (global_pk, false, false),
                (admin_pk, true, false),
                (tv_pks[0], false, true),
                (tv_pks[1], false, true),
                (tv_pks[2], false, true),
                (tv_pks[3], false, true),
                (admin_usdc_pk, false, true),
                (uv_pks[0], false, true),
                (uv_pks[1], false, true),
                (uv_pks[2], false, true),
                (uv_pks[3], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n],
        );
        assert_eq!(read_spl_amount(&store, uv_pks[1]) - tail_pre_ry, 4_000_000_000);
        assert_mtuve_invariants(&store, "Post-rot yield route");
    }

    // Bob requests + executes an epoch-1 mTAIL withdrawal cleanly
    {
        let v1 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[1])].data);
        let tid = v1.next_ticket_id;
        let (t_pk, t_b) = derive_pda(
            &[
                SEED_WITHDRAW_TICKET,
                &tv_pks[1],
                &user_pks[1],
                &tid.to_le_bytes(),
            ],
            &CLEARING_ID,
        )
        .unwrap();
        store.insert(to_pk(t_pk), make_sys_acct(0));
        let bob_shares = read_spl_amount(&store, bob_tail_e1_pk) / 10;
        let mut rw = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        rw.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
        rw.tranche_kind = TRANCHE_MTAIL;
        rw.ticket_id = tid;
        rw.amount_or_shares = bob_shares;
        rw.bump = t_b;
        let n_rw = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &rw,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Post-Rot 0x35:1 Bob RequestWithdraw(epoch-1)",
            vec![
                (global_pk, false, false),
                (user_pks[1], true, true),
                (tv_pks[1], false, true),
                (t_pk, false, true),
                (bob_tail_e1_pk, false, true),
                (qe_e1_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_rw],
        );
        assert_mtuve_invariants(&store, "Post-rot Bob request withdraw");

        mollusk.sysvars.clock.unix_timestamp += 604_800 + 86_400 + 60;
        let mut ew = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        ew.sub_op = TRANCHE_SUBOP_EXECUTE_WITHDRAW;
        ew.tranche_kind = TRANCHE_MTAIL;
        let n_ew = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &ew,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Post-Rot 0x35:2 Bob ExecuteWithdraw(epoch-1)",
            vec![
                (global_pk, false, false),
                (user_pks[1], true, false),
                (tv_pks[1], false, true),
                (t_pk, false, true),
                (qe_e1_pk, false, true),
                (rm_e1_pk, false, true),
                (uv_pks[1], false, true),
                (user_usdc_pks[1], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_ew],
        );
        assert_mtuve_invariants(&store, "Post-rot Bob execute withdraw");
    }

    // Drain any remaining Phase A non-mTAIL tickets to verify zero residual drift
    for (kind, u_idx, t_pk) in pending_tickets {
        let k = kind as usize;
        let v = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(tv_pks[k])].data);
        let tk = *bytemuck::from_bytes::<WithdrawNoticeTicket>(&store[&to_pk(t_pk)].data);
        let target_ts = tk
            .earliest_settle_ts_s
            .max(v.last_epoch_settle_ts_s.saturating_add(v.epoch_sec as i64))
            .saturating_add(60);
        if mollusk.sysvars.clock.unix_timestamp < target_ts {
            mollusk.sysvars.clock.unix_timestamp = target_ts;
        }
        let mut ew = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        ew.sub_op = TRANCHE_SUBOP_EXECUTE_WITHDRAW;
        ew.tranche_kind = kind;
        let n_ew = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageTrancheVault,
            &ew,
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "S4-MTUVE Final Drain 0x35:2",
            vec![
                (global_pk, false, false),
                (user_pks[u_idx], true, false),
                (tv_pks[k], false, true),
                (t_pk, false, true),
                (v.queue_escrow_ata, false, true),
                (v.receipt_mint, false, true),
                (uv_pks[k], false, true),
                (user_usdc_pks[u_idx], false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_ew],
        );
        assert_mtuve_invariants(&store, "Final drain 0x35:2");
    }
}

#[test]
fn mollusk_stage4_sbf_fair_genesis_conservation_invariant_fuzz() {
    let (mut mollusk, mut store) = setup_dual_mollusk();
    let admin_pk = [0x81u8; 32];
    let bidders: [[u8; 32]; 4] = [[0x82u8; 32], [0x83u8; 32], [0x84u8; 32], [0x85u8; 32]];
    let usdc_mint_pk = [0x86u8; 32];
    let launch_mint_a = [0x87u8; 32];
    let launch_mint_b = [0x88u8; 32];
    let jito_mint_pk = [0x89u8; 32];
    let jito_pool_pk = [0x8Au8; 32];
    let ins_vault_pk = [0x8Bu8; 32];
    let tee_signers = [
        [0xB1u8; 32],
        [0xB2u8; 32],
        [0xB3u8; 32],
        [0xB4u8; 32],
        [0xB5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(500_000_000_000));
    for bpk in bidders {
        store.insert(to_pk(bpk), make_sys_acct(100_000_000_000));
    }
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(launch_mint_a),
        make_spl_mint(admin_pk, 6, 1_000_000),
    );
    store.insert(
        to_pk(launch_mint_b),
        make_spl_mint(admin_pk, 6, 500_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0x91u8; 32];
    let creator_tok_a_pk = [0x92u8; 32];
    let creator_tok_b_pk = [0x93u8; 32];
    let bidder_usdc_pks: [[u8; 32]; 4] = [[0x94u8; 32], [0x95u8; 32], [0x96u8; 32], [0x97u8; 32]];
    let bidder_tok_a_pks: [[u8; 32]; 4] = [[0x98u8; 32], [0x99u8; 32], [0x9Au8; 32], [0x9Bu8; 32]];
    let bidder_tok_b_pks: [[u8; 32]; 4] = [[0x9Cu8; 32], [0x9Du8; 32], [0x9Eu8; 32], [0x9Fu8; 32]];

    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 2_000_000_000_000),
    );
    store.insert(
        to_pk(creator_tok_a_pk),
        make_spl_token(launch_mint_a, admin_pk, 1_000_000),
    );
    store.insert(
        to_pk(creator_tok_b_pk),
        make_spl_token(launch_mint_b, admin_pk, 500_000),
    );
    for idx in 0..4usize {
        store.insert(
            to_pk(bidder_usdc_pks[idx]),
            make_spl_token(usdc_mint_pk, bidders[idx], 500_000_000_000),
        );
        store.insert(
            to_pk(bidder_tok_a_pks[idx]),
            make_spl_token(launch_mint_a, bidders[idx], 0),
        );
        store.insert(
            to_pk(bidder_tok_b_pks[idx]),
            make_spl_token(launch_mint_b, bidders[idx], 0),
        );
    }

    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    let mut ix_buf = [0u8; 4096];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x22u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S4-GEN 0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    bytemuck::from_bytes_mut::<GlobalConfig>(
        &mut store.get_mut(&to_pk(global_pk)).unwrap().data,
    )
    .tee_enclave_signers = tee_signers;

    let mut rng = Stage4XorShift64::new(0xFA12_6E4E_5150_4444u64);
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let it_sz = core::mem::size_of::<RevealBidItem>();

    // ========================================================================
    // AUCTION A: GRADUATING RANDOMIZED MULTI-BIDDER AUCTION (0x88..=0x90)
    // ========================================================================
    let init_usdc_a: u64 = read_spl_amount(&store, creator_usdc_pk)
        + read_spl_amount(&store, ins_vault_pk)
        + bidder_usdc_pks
            .iter()
            .map(|pk| read_spl_amount(&store, *pk))
            .sum::<u64>();
    let supply_a = 1_000_000u64;

    mollusk.sysvars.clock.slot = 1_000;
    let id_a = 9_401u64;
    let id_a_le = id_a.to_le_bytes();
    let (auc_a, auc_a_b) = derive_pda(&[SEED_FAIR_GENESIS, &id_a_le], &STRUCTURED_ID).unwrap();
    let (auth_a, auth_a_b) = derive_pda(&[SEED_AUCTION_AUTH, &id_a_le], &STRUCTURED_ID).unwrap();
    let (uv_a, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_a_le], &STRUCTURED_ID).unwrap();
    let (tv_a, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_a_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_a), make_sys_acct(0));
    store.insert(to_pk(auth_a), make_sys_acct(1));
    store.insert(to_pk(uv_a), make_sys_acct(0));
    store.insert(to_pk(tv_a), make_sys_acct(0));

    let assert_gen_a = |store: &BTreeMap<SbfPubkey, Account>, label: &str| {
        let a = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data);
        let uv_bal = read_spl_amount(store, uv_a);
        let tracked = a
            .total_escrowed_usdc_micro
            .checked_add(a.pol_usdc_micro)
            .unwrap()
            .checked_add(a.treasury_usdc_micro)
            .unwrap()
            .checked_add(a.tee_bond_micro)
            .unwrap();
        assert_eq!(tracked, uv_bal, "Auction A tracked USDC != vault at {label}");
        assert!(a.total_escrowed_usdc_micro <= uv_bal);
        assert!(a.allocated_supply_lots <= a.total_supply_lots);

        let total_usdc = uv_bal
            + read_spl_amount(store, creator_usdc_pk)
            + read_spl_amount(store, ins_vault_pk)
            + bidder_usdc_pks
                .iter()
                .map(|pk| read_spl_amount(store, *pk))
                .sum::<u64>();
        assert_eq!(
            total_usdc, init_usdc_a,
            "Auction A global USDC conservation drift at {label}"
        );

        let total_tok = read_spl_amount(store, tv_a)
            + read_spl_amount(store, creator_tok_a_pk)
            + bidder_tok_a_pks
                .iter()
                .map(|pk| read_spl_amount(store, *pk))
                .sum::<u64>();
        assert_eq!(
            total_tok, supply_a,
            "Auction A global token conservation drift at {label}"
        );
    };

    let n88_a = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id_a,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_a_b,
            auth_bump: auth_a_b,
            _pad: [0; 5],
            total_supply_lots: supply_a,
            anchor_floor_price_micro: 100_000,
            organic_quorum_micro: 25_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 400,
            tee_bond_micro: 5_000_000_000,
            target_mint_or_market: launch_mint_a,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-GEN-A 0x88 Init",
        vec![
            (admin_pk, true, true),
            (auc_a, false, true),
            (auth_a, false, false),
            (uv_a, false, true),
            (tv_a, false, true),
            (creator_tok_a_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_a, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_a],
    );
    assert_gen_a(&store, "0x88 Init");

    let ticks_a =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data).bucket_tick_prices_micro;

    let mut bids_a: Vec<Stage4GenesisBid> = Vec::new();
    mollusk.sysvars.clock.slot = 1_010;
    for seq in 0u32..6u32 {
        let b_idx = (rng.next_u64() as usize) & 3;
        let max_px = if seq == 5 {
            50_000 // intentional below-floor bid to exercise below_floor_escrow_micro
        } else {
            let tick_i = rng.range_u64(8, 48) as usize;
            ticks_a[tick_i]
        };
        let esc = rng.range_u64(8_000, 18_000) * 1_000_000;
        let mut salt = [0u8; 32];
        salt[0..8].copy_from_slice(&rng.next_u64().to_le_bytes());
        salt[8..16].copy_from_slice(&rng.next_u64().to_le_bytes());
        let commit = compute_bid_commit_hash(&auc_a, &bidders[b_idx], seq, max_px, esc, &salt);
        let (br_pk, br_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_a, &bidders[b_idx], &seq.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        store.insert(to_pk(br_pk), make_sys_acct(0));
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: br_b,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("S4-GEN-A 0x89 P1 Commit({seq})"),
            vec![
                (bidders[b_idx], true, true),
                (bidder_usdc_pks[b_idx], false, true),
                (auc_a, false, true),
                (br_pk, false, true),
                (uv_a, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
        bids_a.push(Stage4GenesisBid {
            seq,
            b_idx,
            br_pk,
            max_px,
            esc,
            salt,
            commit,
            cancelled: false,
        });
        assert_gen_a(&store, &format!("0x89 P1 commit {seq}"));
    }

    // Cancel bid #4 via 0x8A during P1
    {
        let b4 = bids_a[4];
        let n8a = encode_structured_ix(
            StructuredOpcode::CancelGenesisBid,
            &CancelBidArgs { bid_seq: b4.seq },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "S4-GEN-A 0x8A Cancel P1 bid #4",
            vec![
                (bidders[b4.b_idx], true, false),
                (bidder_usdc_pks[b4.b_idx], false, true),
                (auc_a, false, true),
                (auth_a, false, false),
                (b4.br_pk, false, true),
                (uv_a, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8a],
        );
        bids_a[4].cancelled = true;
        assert_eq!(
            bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(b4.br_pk)].data).status,
            BID_STATUS_CANCELLED
        );
        assert_gen_a(&store, "0x8A cancel bid 4");
    }

    // 0x8B FinalizeP1VrfClose (176 B VRF close message with sparse histogram + below_floor_escrow_micro)
    let mut bucket_map_a: BTreeMap<u8, u64> = BTreeMap::new();
    let mut leaves_a: Vec<([u8; 32], u32, u64)> = Vec::new();
    let mut active_escrow_a = 0u64;
    let mut below_floor_a = 0u64;
    for b in &bids_a {
        if b.cancelled {
            continue;
        }
        active_escrow_a += b.esc;
        let b_idx_u8 = match find_bucket_idx(&ticks_a, b.max_px) {
            Some(bi) => {
                *bucket_map_a.entry(bi).or_insert(0) += b.esc;
                bi
            }
            None => {
                below_floor_a += b.esc;
                BUCKET_IDX_BELOW_FLOOR
            }
        };
        let leaf = sum_tree_leaf_hash(&bidders[b.b_idx], b.seq, b_idx_u8, b.esc, &b.commit);
        leaves_a.push((leaf, 1, b.esc));
    }
    let root_a = stage4_build_sum_tree_root(&leaves_a);
    let sparse_a: Vec<(u8, u64)> = bucket_map_a.into_iter().collect();

    mollusk.sysvars.clock.slot = 1_200;
    write_genesis_vrf_sysvar_with_below_floor(
        &mut store,
        &auc_a,
        1_200,
        &root_a,
        &sparse_a,
        leaves_a.len() as u64,
        active_escrow_a,
        below_floor_a,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_a = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: root_a,
            root_total_escrow_micro: active_escrow_a,
            vrf_close_slot: 1_200,
            root_bid_count: leaves_a.len() as u32,
            ed25519_ix: 0,
            num_nonzero_buckets: sparse_a.len() as u8,
            _pad: [0; 2],
            below_floor_escrow_micro: below_floor_a,
        },
        &mut ix_buf,
    );
    for (i, &(bi, amt)) in sparse_a.iter().enumerate() {
        let entry = FinalizeP1BucketEntry {
            bucket_idx: bi,
            _pad: [0; 7],
            amount_usdc_micro: amt,
        };
        // SAFETY: `ix_buf` has capacity 4096.
        unsafe {
            core::ptr::copy_nonoverlapping(
                &entry as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b_a + i * e_sz),
                e_sz,
            );
        }
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-GEN-A 0x8B FinalizeP1VrfClose",
        vec![
            (admin_pk, true, false),
            (auc_a, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_a + sparse_a.len() * e_sz],
    );
    assert_gen_a(&store, "0x8B FinalizeP1");

    // 0x8D(1) Reveal & Clear P1 batch -> transition to P2_CCA
    let ch_end_a =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data).challenge_end_slot;
    mollusk.sysvars.clock.slot = ch_end_a + 10;
    {
        let active_p1: Vec<Stage4GenesisBid> =
            bids_a.iter().copied().filter(|b| !b.cancelled).collect();
        let n8d = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: active_p1.len() as u16,
                finalize_epoch: 1,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        let mut accts = vec![
            (admin_pk, true, false),
            (auc_a, false, true),
            (auth_a, false, false),
            (uv_a, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ];
        for (i, b) in active_p1.iter().enumerate() {
            let it = RevealBidItem {
                bid_seq: b.seq,
                _pad: [0; 4],
                max_price_micro: b.max_px,
                salt: b.salt,
            };
            // SAFETY: `ix_buf` has capacity 4096.
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &it as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d + i * it_sz),
                    it_sz,
                );
            }
            accts.push((b.br_pk, false, true));
            accts.push((bidder_usdc_pks[b.b_idx], false, true));
        }
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "S4-GEN-A 0x8D(1) P1 Clear -> P2_CCA",
            accts,
            &ix_buf[..n8d + active_p1.len() * it_sz],
        );
        assert_eq!(
            bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data).phase,
            GENESIS_PHASE_P2_CCA
        );
        assert_eq!(
            bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(bids_a[5].br_pk)].data).status,
            BID_STATUS_REFUNDED
        );
        assert_gen_a(&store, "0x8D(1) P1 Clear");
    }

    // Randomized P2 commits (seq 6, 7, 8)
    mollusk.sysvars.clock.slot = ch_end_a + 40;
    for seq in 6u32..9u32 {
        let b_idx = (rng.next_u64() as usize) & 3;
        let tick_i = rng.range_u64(5, 45) as usize;
        let max_px = ticks_a[tick_i];
        let esc = rng.range_u64(6_000, 14_000) * 1_000_000;
        let mut salt = [0u8; 32];
        salt[0..8].copy_from_slice(&rng.next_u64().to_le_bytes());
        salt[8..16].copy_from_slice(&rng.next_u64().to_le_bytes());
        let commit = compute_bid_commit_hash(&auc_a, &bidders[b_idx], seq, max_px, esc, &salt);
        let (br_pk, br_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_a, &bidders[b_idx], &seq.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        store.insert(to_pk(br_pk), make_sys_acct(0));
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: br_b,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("S4-GEN-A 0x89 P2 Commit({seq})"),
            vec![
                (bidders[b_idx], true, true),
                (bidder_usdc_pks[b_idx], false, true),
                (auc_a, false, true),
                (br_pk, false, true),
                (uv_a, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
        bids_a.push(Stage4GenesisBid {
            seq,
            b_idx,
            br_pk,
            max_px,
            esc,
            salt,
            commit,
            cancelled: false,
        });
        assert_gen_a(&store, &format!("0x89 P2 commit {seq}"));
    }

    // 0x8D(2) Settle all remaining committed/rolled-over P2 bids -> GENESIS_PHASE_SETTLED
    let p2_end_a =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data).p2_end_slot;
    mollusk.sysvars.clock.slot = p2_end_a;
    {
        let p2_pending: Vec<Stage4GenesisBid> = bids_a
            .iter()
            .copied()
            .filter(|b| {
                let st =
                    bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(b.br_pk)].data).status;
                st == BID_STATUS_COMMITTED || st == BID_STATUS_REVEALED
            })
            .collect();
        let n8d2 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: p2_pending.len() as u16,
                finalize_epoch: 2,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        let mut accts = vec![
            (admin_pk, true, false),
            (auc_a, false, true),
            (auth_a, false, false),
            (uv_a, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ];
        for (i, b) in p2_pending.iter().enumerate() {
            let it = RevealBidItem {
                bid_seq: b.seq,
                _pad: [0; 4],
                max_price_micro: b.max_px,
                salt: b.salt,
            };
            // SAFETY: `ix_buf` has capacity 4096.
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &it as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d2 + i * it_sz),
                    it_sz,
                );
            }
            accts.push((b.br_pk, false, true));
            accts.push((bidder_usdc_pks[b.b_idx], false, true));
        }
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "S4-GEN-A 0x8D(2) Global P2 Settle",
            accts,
            &ix_buf[..n8d2 + p2_pending.len() * it_sz],
        );
        let a_post = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data);
        assert_eq!(a_post.phase, GENESIS_PHASE_SETTLED);
        assert_eq!(a_post.total_escrowed_usdc_micro, 0);
        assert_gen_a(&store, "0x8D(2) P2 Settle");
    }

    // 0x8E EarlySellGenesisAllocation on first winning receipt before vest_end_slot
    mollusk.sysvars.clock.slot = p2_end_a + 5;
    if let Some(&b) = bids_a.iter().find(|b| {
        let r = bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(b.br_pk)].data);
        r.status == BID_STATUS_CUSTODY_LOCKED && r.allocated_lots >= 2
    }) {
        let a_pre = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data);
        let k_pre = (a_pre.pol_usdc_micro as u128) * (a_pre.pol_token_lots as u128);
        let r_pre = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(b.br_pk)].data);
        let sell_lots = r_pre.allocated_lots / 2;
        let n8e = encode_structured_ix(
            StructuredOpcode::EarlySellGenesisAllocation,
            &EarlySellArgs {
                bid_seq: b.seq,
                _pad: [0; 4],
                lots_to_sell: sell_lots,
                min_usdc_out_micro: 1,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "S4-GEN-A 0x8E EarlySell",
            vec![
                (bidders[b.b_idx], true, true),
                (bidder_usdc_pks[b.b_idx], false, true),
                (auc_a, false, true),
                (auth_a, false, false),
                (b.br_pk, false, true),
                (uv_a, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8e],
        );
        let a_post = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data);
        let k_post = (a_post.pol_usdc_micro as u128) * (a_post.pol_token_lots as u128);
        assert!(k_post >= k_pre, "POL constant-product k decreased on 0x8E");
        assert_gen_a(&store, "0x8E EarlySell");
    }

    // 0x8F ClaimVestedGenesisTokens for ALL remaining custody-locked winners after vest_end_slot
    let vest_end_a =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data).vest_end_slot;
    mollusk.sysvars.clock.slot = vest_end_a;
    for b in &bids_a {
        let r = *bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(b.br_pk)].data);
        if r.status != BID_STATUS_CUSTODY_LOCKED || r.allocated_lots == 0 {
            continue;
        }
        let n8f = encode_structured_ix(
            StructuredOpcode::ClaimVestedGenesisTokens,
            &ClaimGenesisArgs { bid_seq: b.seq },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("S4-GEN-A 0x8F ClaimVested({})", b.seq),
            vec![
                (bidders[b.b_idx], true, true),
                (bidder_tok_a_pks[b.b_idx], false, true),
                (auc_a, false, true),
                (auth_a, false, false),
                (b.br_pk, false, true),
                (tv_a, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8f],
        );
        assert_eq!(
            bytemuck::from_bytes::<GenesisBidReceipt>(&store[&to_pk(b.br_pk)].data).status,
            BID_STATUS_CLAIMED
        );
        assert_gen_a(&store, &format!("0x8F Claim({})", b.seq));
    }

    // 0x90 Creator reclaims unslashed tee_bond_micro + post-vesting treasury_usdc_micro
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-GEN-A 0x90 ClaimTeeBond + Treasury",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc_a, false, true),
            (auth_a, false, false),
            (uv_a, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    let a_final = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_a)].data);
    assert_eq!(a_final.tee_bond_micro, 0);
    assert_eq!(a_final.treasury_usdc_micro, 0);
    assert_eq!(read_spl_amount(&store, uv_a), a_final.pol_usdc_micro);
    assert_gen_a(&store, "0x90 Final ClaimTeeBond");

    // ========================================================================
    // AUCTION B: ABORTED BELOW QUORUM -> REFUNDS + 0x90 TOKEN/BOND/POL RECLAIM
    // ========================================================================
    let init_usdc_b: u64 = read_spl_amount(&store, creator_usdc_pk)
        + read_spl_amount(&store, ins_vault_pk)
        + bidder_usdc_pks
            .iter()
            .map(|pk| read_spl_amount(&store, *pk))
            .sum::<u64>();
    let supply_b = 500_000u64;

    mollusk.sysvars.clock.slot = 1_000;
    let id_b = 9_402u64;
    let id_b_le = id_b.to_le_bytes();
    let (auc_b, auc_b_b) = derive_pda(&[SEED_FAIR_GENESIS, &id_b_le], &STRUCTURED_ID).unwrap();
    let (auth_b, auth_b_b) = derive_pda(&[SEED_AUCTION_AUTH, &id_b_le], &STRUCTURED_ID).unwrap();
    let (uv_b, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_b_le], &STRUCTURED_ID).unwrap();
    let (tv_b, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_b_le], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(auc_b), make_sys_acct(0));
    store.insert(to_pk(auth_b), make_sys_acct(1));
    store.insert(to_pk(uv_b), make_sys_acct(0));
    store.insert(to_pk(tv_b), make_sys_acct(0));

    let assert_gen_b = |store: &BTreeMap<SbfPubkey, Account>, label: &str| {
        let a = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b)].data);
        let uv_bal = read_spl_amount(store, uv_b);
        let tracked = a
            .total_escrowed_usdc_micro
            .checked_add(a.pol_usdc_micro)
            .unwrap()
            .checked_add(a.treasury_usdc_micro)
            .unwrap()
            .checked_add(a.tee_bond_micro)
            .unwrap();
        assert_eq!(tracked, uv_bal, "Auction B tracked USDC != vault at {label}");
        assert!(a.total_escrowed_usdc_micro <= uv_bal);
        assert!(a.allocated_supply_lots <= a.total_supply_lots);

        let total_usdc = uv_bal
            + read_spl_amount(store, creator_usdc_pk)
            + read_spl_amount(store, ins_vault_pk)
            + bidder_usdc_pks
                .iter()
                .map(|pk| read_spl_amount(store, *pk))
                .sum::<u64>();
        assert_eq!(
            total_usdc, init_usdc_b,
            "Auction B global USDC conservation drift at {label}"
        );

        let total_tok = read_spl_amount(store, tv_b)
            + read_spl_amount(store, creator_tok_b_pk)
            + bidder_tok_b_pks
                .iter()
                .map(|pk| read_spl_amount(store, *pk))
                .sum::<u64>();
        assert_eq!(
            total_tok, supply_b,
            "Auction B global token conservation drift at {label}"
        );
    };

    let n88_b = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &InitGenesisArgs {
            auction_id: id_b,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_b_b,
            auth_bump: auth_b_b,
            _pad: [0; 5],
            total_supply_lots: supply_b,
            anchor_floor_price_micro: 100_000,
            organic_quorum_micro: 200_000_000_000, // $200k unreachable quorum -> abort
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 400,
            tee_bond_micro: 4_000_000_000,
            target_mint_or_market: launch_mint_b,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-GEN-B 0x88 Init(BelowQuorum)",
        vec![
            (admin_pk, true, true),
            (auc_b, false, true),
            (auth_b, false, false),
            (uv_b, false, true),
            (tv_b, false, true),
            (creator_tok_b_pk, false, true),
            (creator_usdc_pk, false, true),
            (launch_mint_b, false, false),
            (usdc_mint_pk, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n88_b],
    );
    assert_gen_b(&store, "0x88 Init");

    let ticks_b =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b)].data).bucket_tick_prices_micro;
    let mut bids_b: Vec<Stage4GenesisBid> = Vec::new();
    mollusk.sysvars.clock.slot = 1_010;
    for seq in 0u32..4u32 {
        let b_idx = (rng.next_u64() as usize) & 3;
        let tick_i = rng.range_u64(4, 30) as usize;
        let max_px = ticks_b[tick_i];
        let esc = rng.range_u64(5_000, 12_000) * 1_000_000;
        let mut salt = [0u8; 32];
        salt[0..8].copy_from_slice(&rng.next_u64().to_le_bytes());
        salt[8..16].copy_from_slice(&rng.next_u64().to_le_bytes());
        let commit = compute_bid_commit_hash(&auc_b, &bidders[b_idx], seq, max_px, esc, &salt);
        let (br_pk, br_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_b, &bidders[b_idx], &seq.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        store.insert(to_pk(br_pk), make_sys_acct(0));
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: seq,
                receipt_bump: br_b,
                _pad: [0; 3],
                escrow_usdc_micro: esc,
                bid_commit: commit,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("S4-GEN-B 0x89 P1 Commit({seq})"),
            vec![
                (bidders[b_idx], true, true),
                (bidder_usdc_pks[b_idx], false, true),
                (auc_b, false, true),
                (br_pk, false, true),
                (uv_b, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n89],
        );
        bids_b.push(Stage4GenesisBid {
            seq,
            b_idx,
            br_pk,
            max_px,
            esc,
            salt,
            commit,
            cancelled: false,
        });
        assert_gen_b(&store, &format!("0x89 commit {seq}"));
    }

    // Cancel bid #3 via 0x8A
    {
        let b3 = bids_b[3];
        let n8a = encode_structured_ix(
            StructuredOpcode::CancelGenesisBid,
            &CancelBidArgs { bid_seq: b3.seq },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "S4-GEN-B 0x8A Cancel bid #3",
            vec![
                (bidders[b3.b_idx], true, false),
                (bidder_usdc_pks[b3.b_idx], false, true),
                (auc_b, false, true),
                (auth_b, false, false),
                (b3.br_pk, false, true),
                (uv_b, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n8a],
        );
        bids_b[3].cancelled = true;
        assert_gen_b(&store, "0x8A cancel bid 3");
    }

    // 0x8B FinalizeP1VrfClose (below quorum -> p1_quorum_met == 0)
    let mut bucket_map_b: BTreeMap<u8, u64> = BTreeMap::new();
    let mut leaves_b: Vec<([u8; 32], u32, u64)> = Vec::new();
    let mut active_escrow_b = 0u64;
    for b in &bids_b {
        if b.cancelled {
            continue;
        }
        active_escrow_b += b.esc;
        let bi = find_bucket_idx(&ticks_b, b.max_px).unwrap();
        *bucket_map_b.entry(bi).or_insert(0) += b.esc;
        leaves_b.push((
            sum_tree_leaf_hash(&bidders[b.b_idx], b.seq, bi, b.esc, &b.commit),
            1,
            b.esc,
        ));
    }
    let root_b = stage4_build_sum_tree_root(&leaves_b);
    let sparse_b: Vec<(u8, u64)> = bucket_map_b.into_iter().collect();

    mollusk.sysvars.clock.slot = 1_200;
    write_genesis_vrf_sysvar(
        &mut store,
        &auc_b,
        1_200,
        &root_b,
        &sparse_b,
        leaves_b.len() as u64,
        active_escrow_b,
        &[tee_signers[0], tee_signers[1], tee_signers[2]],
    );
    let n8b_b = encode_structured_ix(
        StructuredOpcode::FinalizeP1VrfClose,
        &FinalizeP1Args {
            sum_tree_root: root_b,
            root_total_escrow_micro: active_escrow_b,
            vrf_close_slot: 1_200,
            root_bid_count: leaves_b.len() as u32,
            ed25519_ix: 0,
            num_nonzero_buckets: sparse_b.len() as u8,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        },
        &mut ix_buf,
    );
    for (i, &(bi, amt)) in sparse_b.iter().enumerate() {
        let entry = FinalizeP1BucketEntry {
            bucket_idx: bi,
            _pad: [0; 7],
            amount_usdc_micro: amt,
        };
        // SAFETY: `ix_buf` has capacity 4096.
        unsafe {
            core::ptr::copy_nonoverlapping(
                &entry as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b_b + i * e_sz),
                e_sz,
            );
        }
    }
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-GEN-B 0x8B FinalizeP1(BelowQuorum)",
        vec![
            (admin_pk, true, false),
            (auc_b, false, true),
            (global_pk, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
        ],
        &ix_buf[..n8b_b + sparse_b.len() * e_sz],
    );
    assert_eq!(
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b)].data).p1_quorum_met,
        0
    );
    assert_gen_b(&store, "0x8B FinalizeP1");

    // 0x8D(1, 0 items) transitions P1_CHALLENGE -> P2_CCA when p1_quorum_met == 0
    let ch_end_b =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b)].data).challenge_end_slot;
    mollusk.sysvars.clock.slot = ch_end_b + 5;
    let n8d_b1 = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &RevealClearArgs {
            item_count: 0,
            finalize_epoch: 1,
            _pad: [0; 5],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-GEN-B 0x8D(1) -> P2_CCA",
        vec![
            (admin_pk, true, false),
            (auc_b, false, true),
            (auth_b, false, false),
            (uv_b, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n8d_b1],
    );
    assert_gen_b(&store, "0x8D(1) -> P2_CCA");

    // Settle the 3 active bids in P2 (still < $200k quorum), then abort via 0x8D(0xFF)
    let p2_end_b =
        bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b)].data).p2_end_slot;
    mollusk.sysvars.clock.slot = p2_end_b;
    let active_b: Vec<Stage4GenesisBid> = bids_b.iter().copied().filter(|b| !b.cancelled).collect();
    for (fin_mode, lbl) in [(0u8, "S4-GEN-B 0x8D(0) P2 Settle"), (0xFFu8, "S4-GEN-B 0x8D(0xFF) Abort")] {
        let n8d = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: active_b.len() as u16,
                finalize_epoch: fin_mode,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        let mut accts = vec![
            (admin_pk, true, false),
            (auc_b, false, true),
            (auth_b, false, false),
            (uv_b, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ];
        for (i, b) in active_b.iter().enumerate() {
            let it = RevealBidItem {
                bid_seq: b.seq,
                _pad: [0; 4],
                max_price_micro: b.max_px,
                salt: b.salt,
            };
            // SAFETY: `ix_buf` has capacity 4096.
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &it as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d + i * it_sz),
                    it_sz,
                );
            }
            accts.push((b.br_pk, false, true));
            accts.push((bidder_usdc_pks[b.b_idx], false, true));
        }
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            lbl,
            accts,
            &ix_buf[..n8d + active_b.len() * it_sz],
        );
        assert_gen_b(&store, lbl);
    }
    let b_aborted = *bytemuck::from_bytes::<FairGenesisAuction>(&store[&to_pk(auc_b)].data);
    assert_eq!(b_aborted.phase, GENESIS_PHASE_ABORTED);
    assert_eq!(b_aborted.allocated_supply_lots, 0);
    assert_eq!(b_aborted.total_escrowed_usdc_micro, 0);

    // 0x90 Aborted Reclaim: creator reclaims 100% launch tokens + unslashed tee_bond,
    // AND aborted POL sweeps strictly to global.insurance_vault -> exact $0 vault & 0 tokens left!
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-GEN-B 0x90 Aborted Token + Bond + POL Sweep",
        vec![
            (admin_pk, true, false),
            (creator_usdc_pk, false, true),
            (auc_b, false, true),
            (auth_b, false, false),
            (uv_b, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (tv_b, false, true),
            (creator_tok_b_pk, false, true),
            (global_pk, false, false),
            (ins_vault_pk, false, true),
        ],
        &[StructuredOpcode::ClaimTeeBond as u8],
    );
    assert_eq!(read_spl_amount(&store, uv_b), 0);
    assert_eq!(read_spl_amount(&store, tv_b), 0);
    assert_eq!(read_spl_amount(&store, creator_tok_b_pk), supply_b);
    assert_gen_b(&store, "0x90 Aborted Reclaim");
}

#[test]
fn mollusk_stage4_sbf_all_14_templates_opamm_solvency_fuzz() {
    use meridian_structured_core::{
        TEMPLATE_COUNT, TEMPLATE_DCI, TEMPLATE_FIXED_YIELD,
    };
    use meridian_structured_svm::{is_terminal_series_status, OBSERVE_ACTION_MBASIS_BREAKER};

    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = 1_773_000_000i64;
    let day = 86_400i64;
    mollusk.sysvars.clock.unix_timestamp = t0;

    let admin_pk = [0xC1u8; 32];
    let alice_pk = [0xC2u8; 32];
    let usdc_mint_pk = [0xC3u8; 32];
    let jito_mint_pk = [0xC4u8; 32];
    let jito_pool_pk = [0xC5u8; 32];
    let ins_vault_pk = [0xC6u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_signers = [
        [0xE1u8; 32],
        [0xE2u8; 32],
        [0xE3u8; 32],
        [0xE4u8; 32],
        [0xE5u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    store.insert(to_pk(admin_pk), make_sys_acct(500_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(200_000_000_000));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 50_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 0),
    );

    let creator_usdc_pk = [0xD1u8; 32];
    let alice_usdc_pk = [0xD2u8; 32];
    store.insert(
        to_pk(creator_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 10_000_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 10_000_000_000_000),
    );

    let initial_total_usdc = read_spl_amount(&store, creator_usdc_pk)
        + read_spl_amount(&store, alice_usdc_pk)
        + read_spl_amount(&store, ins_vault_pk);

    store.insert(
        to_pk(global_pk),
        make_prog_acct(to_pk(CLEARING_ID), GLOBAL_CONFIG_SIZE, 10_000_000),
    );
    let mut ix_buf = [0u8; 1024];
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x33u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "S4-14TPL 0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );
    bytemuck::from_bytes_mut::<GlobalConfig>(
        &mut store.get_mut(&to_pk(global_pk)).unwrap().data,
    )
    .tee_enclave_signers = tee_signers;

    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 100_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    // 0x80 InitOpAmmPool
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let mlp_dummy_pk = [0xC9u8; 32];
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    let n80 = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 1,
            risk_group_id: 0,
            bump: pool_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 25_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "S4-14TPL 0x80 InitOpAmmPool",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80],
    );

    let set_lazer = |mollusk: &mut Mollusk,
                     store: &mut BTreeMap<SbfPubkey, Account>,
                     ts_s: i64,
                     spot: u64| {
        mollusk.sysvars.clock.unix_timestamp = ts_s;
        let msg = build_lazer_message((ts_s as u64) * 1_000_000, 6, spot, 10);
        let mut ed = [0u8; 256];
        let len = write_ed25519_ix_data(
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let mut sys_acct = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..len],
            &mut sys_acct.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_acct);
    };

    let mut all_series_vaults: Vec<[u8; 32]> = Vec::with_capacity(TEMPLATE_COUNT as usize);
    let assert_global_usdc_conserved =
        |store: &BTreeMap<SbfPubkey, Account>, vaults: &[[u8; 32]], label: &str| {
            let sum_vaults: u64 = vaults.iter().map(|pk| read_spl_amount(store, *pk)).sum();
            let total = read_spl_amount(store, creator_usdc_pk)
                + read_spl_amount(store, alice_usdc_pk)
                + read_spl_amount(store, ins_vault_pk)
                + sum_vaults;
            assert_eq!(
                total, initial_total_usdc,
                "14-Template global USDC conservation drift at {label}"
            );
        };

    let mut rng = Stage4XorShift64::new(0x1414_09AA_501B_E4C7u64);
    let seed = 20_000_000_000u64;
    let shares = 5_000_000_000u64;

    for tpl in 0..TEMPLATE_COUNT {
        mollusk.sysvars.clock.unix_timestamp = t0;
        let sid = 9_500u64 + (tpl as u64);
        let id_le = sid.to_le_bytes();
        let (s_pk, s_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_bump) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let (nr_pk, nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
        let mut alice_rec_pk = [0xF0u8; 32];
        alice_rec_pk[31] = tpl;

        store.insert(to_pk(s_pk), make_sys_acct(0));
        store.insert(to_pk(a_pk), make_sys_acct(0));
        store.insert(to_pk(m_pk), make_sys_acct(0));
        store.insert(to_pk(v_pk), make_sys_acct(0));
        store.insert(to_pk(mg_pk), make_sys_acct(0));
        store.insert(to_pk(nr_pk), make_sys_acct(0));

        // Canonical parameters for each of the 14 structured product templates (0..=13)
        let (expiry_days, obs_count, strike, barrier, coupon) = match tpl {
            TEMPLATE_MBASIS_SOL => (90i64, 0u8, 0u64, 0u64, 0u32),
            TEMPLATE_SOL_AUTOCALLABLE => (60, 2, 150_000_000, 115_000_000, 750),
            TEMPLATE_SOL_COVERED_CALL => (30, 1, 175_000_000, 0, 0),
            TEMPLATE_BASIS_TRADE => (30, 1, 0, 0, 450),
            TEMPLATE_REVERSE_CONVERTIBLE => (30, 1, 140_000_000, 120_000_000, 800),
            TEMPLATE_PPN => (90, 1, 195_000_000, 150_000_000, 4_500),
            TEMPLATE_DCI => (30, 1, 165_000_000, 0, 600),
            TEMPLATE_SHARK_FIN => (60, 2, 150_000_000, 185_000_000, 400),
            TEMPLATE_LEVERAGED_BOOSTER => (30, 1, 180_000_000, 120_000_000, 0),
            TEMPLATE_CLN => (90, 1, 350, 2_000, 1_000),
            TEMPLATE_ETN => (30, 0, 0, 0, 0),
            TEMPLATE_RANGE_ACCRUAL => (60, 2, 175_000_000, 125_000_000, 1_000),
            TEMPLATE_FIXED_YIELD => (90, 1, 0, 0, 600),
            TEMPLATE_DELTA_NEUTRAL_YIELD => (30, 1, 175_000_000, 125_000_000, 500),
            _ => unreachable!(),
        };

        // 1. 0x81 CreateStructuredSeries
        let n81 = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: sid,
                template_kind: tpl,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_bump,
                auth_bump: a_bump,
                mint_bump: m_bump,
                obs_count,
                expiry_ts_s: t0 + expiry_days * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: strike,
                barrier_ki_micro: barrier,
                coupon_bps: coupon,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: seed,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("S4-14TPL 0x81 Create(tpl={tpl})"),
            vec![
                (admin_pk, true, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (creator_usdc_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (mg_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (usdc_mint_pk, false, false),
            ],
            &ix_buf[..n81],
        );
        all_series_vaults.push(v_pk);
        assert_eq!(read_spl_amount(&store, v_pk), 0);
        assert_eq!(
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(mg_pk)].data).usdc_balance_micro,
            seed as i64
        );
        assert_global_usdc_conserved(&store, &all_series_vaults, &format!("tpl={tpl} 0x81"));

        // 2. 0x82 MintStructuredNote via OP-AMM DP
        store.insert(to_pk(alice_rec_pk), make_spl_token(m_pk, alice_pk, 0));
        set_lazer(&mut mollusk, &mut store, t0, 150_000_000);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 4,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("S4-14TPL 0x82 Mint(tpl={tpl})"),
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82],
        );

        let s_minted = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
        let mg_minted =
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(mg_pk)].data).usdc_balance_micro
                as u64;
        assert_eq!(s_minted.total_shares_minted, shares);
        assert_eq!(read_spl_mint_supply(&store, m_pk), shares);
        assert_eq!(read_spl_amount(&store, alice_rec_pk), shares);
        // Exact OP-AMM + reserve buffer + margin principal conservation:
        assert_eq!(
            read_spl_amount(&store, v_pk),
            s_minted.reserve_buffer_usdc_micro + s_minted.accrued_spread_usdc_micro,
            "vault != reserve + accrued_spread on tpl={tpl}"
        );
        assert_eq!(
            read_spl_amount(&store, v_pk) + (mg_minted - seed),
            s_minted.total_principal_usdc_micro + s_minted.accrued_spread_usdc_micro,
            "principal + spread conservation mismatch on tpl={tpl}"
        );
        assert_global_usdc_conserved(&store, &all_series_vaults, &format!("tpl={tpl} 0x82"));

        // 3. 0x83 Observation / Settlement under deterministic PRNG spot regimes
        //    (cycling crash, range-bound, rally, barrier breach!)
        let regime = tpl & 3;
        let prng_spot = match regime {
            0 => rng.range_u64(100, 114) * 1_000_000, // crash
            1 => rng.range_u64(142, 158) * 1_000_000, // range-bound
            2 => rng.range_u64(182, 205) * 1_000_000, // rally
            _ => rng.range_u64(190, 212) * 1_000_000, // barrier breach
        };

        match tpl {
            TEMPLATE_MBASIS_SOL => {
                // Two 8h negative funding checks (-55% APR) -> 16h breaker trips & unwinds margin
                mollusk.sysvars.clock.unix_timestamp = t0 + 28_800;
                let n83_1 = encode_structured_ix(
                    StructuredOpcode::ObserveAutocallOrBreaker,
                    &ObserveArgs {
                        lazer_ed25519_ix: NO_ED25519_IX,
                        action: OBSERVE_ACTION_MBASIS_BREAKER,
                        _pad: [0; 6],
                        funding_apr_bps: -5_500,
                    },
                    &mut ix_buf,
                );
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "S4-14TPL 0x83 mBASIS streak 1",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                    ],
                    &ix_buf[..n83_1],
                );
                mollusk.sysvars.clock.unix_timestamp = t0 + 57_600;
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "S4-14TPL 0x83 mBASIS streak 2 -> Breaker Unwind",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (mg_pk, false, true),
                        (v_pk, false, true),
                        (ins_vault_pk, false, true),
                        (CLEARING_ID, false, false),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n83_1],
                );
                assert_eq!(
                    bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data).status,
                    SERIES_STATUS_BREAKER_UNWOUND
                );
            }
            TEMPLATE_SOL_AUTOCALLABLE => {
                // Q1 observation: spot >= strike -> early autocall + margin unwind!
                let q1_ts = t0 + 30 * day;
                let ac_spot = rng.range_u64(155, 185) * 1_000_000;
                set_lazer(&mut mollusk, &mut store, q1_ts, ac_spot);
                let n83 = encode_structured_ix(
                    StructuredOpcode::ObserveAutocallOrBreaker,
                    &ObserveArgs {
                        lazer_ed25519_ix: 0,
                        action: OBSERVE_ACTION_AUTOCALL,
                        _pad: [0; 6],
                        funding_apr_bps: 0,
                    },
                    &mut ix_buf,
                );
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "S4-14TPL 0x83 Autocallable Q1 Autocall",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (PYTH_LAZER_STORAGE_ID, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                        (mg_pk, false, true),
                        (v_pk, false, true),
                        (ins_vault_pk, false, true),
                        (CLEARING_ID, false, false),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n83],
                );
                assert_eq!(
                    bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data).status,
                    SERIES_STATUS_AUTOCALLED_EARLY
                );
            }
            TEMPLATE_SHARK_FIN => {
                // Barrier breach -> Shark-Fin Knock-Out rebate + margin unwind!
                let ko_ts = t0 + 15 * day;
                let ko_spot = rng.range_u64(188, 215) * 1_000_000;
                set_lazer(&mut mollusk, &mut store, ko_ts, ko_spot);
                let n83 = encode_structured_ix(
                    StructuredOpcode::ObserveAutocallOrBreaker,
                    &ObserveArgs {
                        lazer_ed25519_ix: 0,
                        action: OBSERVE_ACTION_SHARK_FIN_KO,
                        _pad: [0; 6],
                        funding_apr_bps: 0,
                    },
                    &mut ix_buf,
                );
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "S4-14TPL 0x83 Shark-Fin KO",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (PYTH_LAZER_STORAGE_ID, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                        (mg_pk, false, true),
                        (v_pk, false, true),
                        (ins_vault_pk, false, true),
                        (CLEARING_ID, false, false),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n83],
                );
                assert_eq!(
                    bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data).status,
                    SERIES_STATUS_KNOCKED_OUT
                );
            }
            TEMPLATE_CLN => {
                // 3-of-5 TEE DCR credit default attestation + margin unwind!
                let t_def = t0 + 10 * day;
                mollusk.sysvars.clock.unix_timestamp = t_def;
                let mut dcr_msg = [0u8; CLN_DCR_MSG_LEN];
                dcr_msg[0..16].copy_from_slice(CLN_DCR_DOMAIN_PREFIX);
                dcr_msg[16..48].copy_from_slice(&STRUCTURED_ID);
                dcr_msg[48..80].copy_from_slice(&s_pk);
                dcr_msg[80..88].copy_from_slice(&t_def.to_le_bytes());
                dcr_msg[88] = 1;
                let mut ed = [0u8; 512];
                let ed_len = write_ed25519_ix_data(
                    &[tee_signers[0], tee_signers[1], tee_signers[2]],
                    &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
                    &dcr_msg,
                    SELF_INSTRUCTION_INDEX,
                    &mut ed,
                )
                .unwrap();
                let mut sys_dcr = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
                let _ = write_single_sysvar_instructions(
                    &ED25519_PROGRAM_ID,
                    &ed[..ed_len],
                    &mut sys_dcr.data,
                );
                store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_dcr);
                let n83 = encode_structured_ix(
                    StructuredOpcode::ObserveAutocallOrBreaker,
                    &ObserveArgs {
                        lazer_ed25519_ix: 0,
                        action: OBSERVE_ACTION_CLN_DCR,
                        _pad: [0; 6],
                        funding_apr_bps: 0,
                    },
                    &mut ix_buf,
                );
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "S4-14TPL 0x83 CLN 3/5 DCR",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                        (mg_pk, false, true),
                        (v_pk, false, true),
                        (ins_vault_pk, false, true),
                        (CLEARING_ID, false, false),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n83],
                );
                assert_eq!(
                    bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data).status,
                    SERIES_STATUS_CREDIT_DEFAULT
                );
            }
            TEMPLATE_RANGE_ACCRUAL => {
                // Midpoint in-range coupon accrual + maturity settle + margin unwind!
                let mid_spot = rng.range_u64(135, 165) * 1_000_000;
                set_lazer(&mut mollusk, &mut store, t0 + 30 * day, mid_spot);
                let n83 = encode_structured_ix(
                    StructuredOpcode::ObserveAutocallOrBreaker,
                    &ObserveArgs {
                        lazer_ed25519_ix: 0,
                        action: OBSERVE_ACTION_AUTOCALL,
                        _pad: [0; 6],
                        funding_apr_bps: 0,
                    },
                    &mut ix_buf,
                );
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "S4-14TPL 0x83 RangeAccrual Obs #1",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (PYTH_LAZER_STORAGE_ID, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                    ],
                    &ix_buf[..n83],
                );
                assert_eq!(
                    bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data)
                        .coupons_paid_count,
                    1
                );

                set_lazer(&mut mollusk, &mut store, t0 + 60 * day, prng_spot);
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    "S4-14TPL 0x83 RangeAccrual Final Settle",
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (PYTH_LAZER_STORAGE_ID, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                        (mg_pk, false, true),
                        (v_pk, false, true),
                        (ins_vault_pk, false, true),
                        (CLEARING_ID, false, false),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n83],
                );
                assert_eq!(
                    bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data).status,
                    SERIES_STATUS_MATURED_PAR
                );
            }
            _ => {
                // Maturity settlement (action == 4) under PRNG spot regime + margin unwind!
                set_lazer(&mut mollusk, &mut store, t0 + expiry_days * day, prng_spot);
                let n83 = encode_structured_ix(
                    StructuredOpcode::ObserveAutocallOrBreaker,
                    &ObserveArgs {
                        lazer_ed25519_ix: 0,
                        action: OBSERVE_ACTION_MATURITY_SETTLE,
                        _pad: [0; 6],
                        funding_apr_bps: 0,
                    },
                    &mut ix_buf,
                );
                let _ = exec_sbf(
                    &mollusk,
                    &mut store,
                    STRUCTURED_ID,
                    &format!("S4-14TPL 0x83 MaturitySettle(tpl={tpl})"),
                    vec![
                        (admin_pk, true, false),
                        (s_pk, false, true),
                        (a_pk, false, true),
                        (global_pk, false, true),
                        (PYTH_LAZER_STORAGE_ID, false, false),
                        (SYSVAR_INSTRUCTIONS_ID, false, false),
                        (mg_pk, false, true),
                        (v_pk, false, true),
                        (ins_vault_pk, false, true),
                        (CLEARING_ID, false, false),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n83],
                );
            }
        }

        let s_settled = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
        assert!(
            is_terminal_series_status(s_settled.status),
            "tpl={tpl} did not reach terminal status: {}",
            s_settled.status
        );
        assert_global_usdc_conserved(&store, &all_series_vaults, &format!("tpl={tpl} 0x83"));

        // 4. 0x85 RedeemStructuredNote -> verify exact payout & zero over-payout / underflow!
        let alice_pre = read_spl_amount(&store, alice_usdc_pk);
        let vault_pre = read_spl_amount(&store, v_pk);
        let n85 = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        let _ = exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            &format!("S4-14TPL 0x85 Redeem(tpl={tpl})"),
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85],
        );

        let payout = read_spl_amount(&store, alice_usdc_pk) - alice_pre;
        let max_theoretical =
            ((shares as u128 * s_settled.settled_payout_per_share_micro as u128) / 1_000_000)
                as u64;
        assert!(
            payout > 0 && payout <= max_theoretical && payout <= vault_pre,
            "payout bounds violated on tpl={tpl}: payout={payout}, max={max_theoretical}, vault_pre={vault_pre}"
        );
        assert_eq!(read_spl_mint_supply(&store, m_pk), 0);
        assert_eq!(read_spl_amount(&store, alice_rec_pk), 0);
        assert!(
            read_spl_amount(&store, v_pk) >= s_settled.accrued_spread_usdc_micro,
            "protocol accrued_spread eroded on tpl={tpl}"
        );
        assert_global_usdc_conserved(&store, &all_series_vaults, &format!("tpl={tpl} 0x85"));
    }

    assert_eq!(all_series_vaults.len(), TEMPLATE_COUNT as usize);
}

#[test]
fn mollusk_phase2_tvl_caps_dollar_scale_and_bam_ace_sbf() {
    use meridian_core::{
        payloads::{
            UpdateGlobalConfigArgs, GOV_ACTION_ENABLE_DOLLAR_SCALE, GOV_ACTION_SET_BAM_ACE_CONFIG,
        },
        stage2_payloads::TRANCHE_ADMIN_SET_TVL_CAP,
        state::{
            GovernanceTimelock, BAM_FLAG_ENABLED, BAM_FLAG_PRIORITY_REBATE,
            BAM_FLAG_REQUIRE_TIP_FLOOR, USDC_CENT_MICRO, USDC_DOLLAR_MICRO,
        },
        SEED_GOV_TIMELOCK,
    };

    let (mut mollusk, mut store) = setup_dual_mollusk();
    let t0 = 1_772_000_000i64;
    let day = 86_400i64;
    mollusk.sysvars.clock.unix_timestamp = t0;

    let admin_pk = [0x61u8; 32];
    let alice_pk = [0x62u8; 32];
    let rogue_pk = [0x63u8; 32];
    let usdc_mint_pk = [0x64u8; 32];
    let jito_mint_pk = [0x65u8; 32];
    let jito_pool_pk = [0x66u8; 32];
    let ins_vault_pk = [0x67u8; 32];
    let admin_usdc_pk = [0x68u8; 32];
    let alice_usdc_pk = [0x69u8; 32];
    let admin_sen_rec_pk = [0x6Au8; 32];
    let alice_sen_rec_pk = [0x6Bu8; 32];
    let alice_note_rec_pk = [0x6Cu8; 32];
    let mlp_dummy_pk = [0x6Du8; 32];
    let lazer_signer = [0x6Eu8; 32];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    let (timelock_pk, timelock_bump) = derive_pda(&[SEED_GOV_TIMELOCK], &CLEARING_ID).unwrap();

    store.insert(to_pk(admin_pk), make_sys_acct(500_000_000_000));
    store.insert(to_pk(alice_pk), make_sys_acct(100_000_000_000));
    store.insert(to_pk(rogue_pk), make_sys_acct(50_000_000_000));
    store.insert(to_pk(global_pk), make_sys_acct(0));
    store.insert(to_pk(timelock_pk), make_sys_acct(0));
    store.insert(to_pk(mlp_dummy_pk), make_sys_acct(1));
    store.insert(
        to_pk(usdc_mint_pk),
        make_spl_mint(admin_pk, 6, 500_000_000_000_000),
    );
    store.insert(
        to_pk(ins_vault_pk),
        make_spl_token(usdc_mint_pk, global_pk, 10_000_000_000),
    );
    store.insert(
        to_pk(admin_usdc_pk),
        make_spl_token(usdc_mint_pk, admin_pk, 100_000_000_000),
    );
    store.insert(
        to_pk(alice_usdc_pk),
        make_spl_token(usdc_mint_pk, alice_pk, 100_000_000_000),
    );

    let initial_total_usdc = read_spl_amount(&store, ins_vault_pk)
        + read_spl_amount(&store, admin_usdc_pk)
        + read_spl_amount(&store, alice_usdc_pk);

    let mut ix_buf = [0u8; 1024];

    // 0x00 InitGlobalConfig
    let n0 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: jito_mint_pk,
            jito_stake_pool: jito_pool_pk,
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [0x22u8; 32],
            group_spot_micro_usdc: [150_000_000, 95_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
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
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x00 InitGlobalConfig",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n0],
    );

    // Seed Pyth Lazer storage for 0x82 OP-AMM mints
    let mut lazer_acct = make_prog_acct(to_pk(PYTH_LAZER_PROGRAM_ID), 381, 3_000_000);
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    lazer_acct.data[slot0 - 1] = 1;
    lazer_acct.data[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
    lazer_acct.data[slot0 + 32..slot0 + 40].copy_from_slice(&(t0 + 100_000_000).to_le_bytes());
    store.insert(to_pk(PYTH_LAZER_STORAGE_ID), lazer_acct);

    let set_lazer = |mollusk: &mut Mollusk,
                     store: &mut BTreeMap<SbfPubkey, Account>,
                     ts_s: i64,
                     spot: u64| {
        mollusk.sysvars.clock.unix_timestamp = ts_s;
        let msg = build_lazer_message((ts_s as u64) * 1_000_000, 6, spot, 10);
        let mut ed = [0u8; 256];
        let len = write_ed25519_ix_data(
            &[lazer_signer],
            &[[0xDDu8; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let mut sys_acct = make_prog_acct(solana_sdk_ids::sysvar::id(), 1024, 1);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..len],
            &mut sys_acct.data,
        );
        store.insert(to_pk(SYSVAR_INSTRUCTIONS_ID), sys_acct);
    };

    // =========================================================================
    // PART A: `mUSD-Senior` Progressive TVL Cap (`0x35:5 ticket_id=3` & `0x35:0`)
    // =========================================================================
    let (sen_tv_pk, sen_tv_bump) =
        derive_pda(&[SEED_TRANCHE_VAULT, &[TRANCHE_MUSD_SENIOR]], &CLEARING_ID).unwrap();
    let (sen_uv_pk, sen_uv_bump) = derive_pda(
        &[SEED_TRANCHE_TOKEN_VAULT, &[TRANCHE_MUSD_SENIOR]],
        &CLEARING_ID,
    )
    .unwrap();
    let (sen_rm_pk, sen_rm_bump) = derive_pda(
        &[SEED_TRANCHE_RECEIPT_MINT, &[TRANCHE_MUSD_SENIOR]],
        &CLEARING_ID,
    )
    .unwrap();
    let (sen_qe_pk, sen_qe_bump) = derive_pda(
        &[SEED_TRANCHE_QUEUE_ESCROW, &[TRANCHE_MUSD_SENIOR]],
        &CLEARING_ID,
    )
    .unwrap();
    store.insert(to_pk(sen_tv_pk), make_sys_acct(0));
    store.insert(to_pk(sen_uv_pk), make_sys_acct(0));
    store.insert(to_pk(sen_rm_pk), make_sys_acct(0));
    store.insert(to_pk(sen_qe_pk), make_sys_acct(0));
    store.insert(
        to_pk(admin_sen_rec_pk),
        make_prog_acct(to_pk(SPL_TOKEN_PROGRAM_ID), SPL_TOKEN_ACCOUNT_LEN, 2_039_280),
    );

    let mut init_sen = zeroed_pod_struct::<InitTrancheVaultArgs>();
    init_sen.tranche_kind = TRANCHE_MUSD_SENIOR;
    init_sen.allow_deposit = 1;
    init_sen.bump = sen_tv_bump;
    init_sen.token_vault_bump = sen_uv_bump;
    init_sen.receipt_mint_bump = sen_rm_bump;
    init_sen.queue_escrow_bump = sen_qe_bump;
    init_sen.initial_seed_usdc_micro = 10_000_000_000; // $10,000 seed
    let n_sen = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitTrancheVault,
        &init_sen,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x0B InitTranche(mUSD-Senior)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, true),
            (sen_tv_pk, false, true),
            (usdc_mint_pk, false, false),
            (sen_uv_pk, false, true),
            (sen_rm_pk, false, true),
            (sen_qe_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (admin_usdc_pk, false, true),
            (admin_sen_rec_pk, false, true),
        ],
        &ix_buf[..n_sen],
    );

    // Non-admin attempting `0x35:5 ticket_id=3` MUST reject with UnauthorizedCaller (6013)
    let mut set_cap = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    set_cap.sub_op = TRANCHE_SUBOP_UPDATE_GATE_AND_IV;
    set_cap.tranche_kind = TRANCHE_MUSD_SENIOR;
    set_cap.ticket_id = TRANCHE_ADMIN_SET_TVL_CAP;
    set_cap.amount_or_shares = 15_000_000_000; // $15,000 progressive cap
    let n_cap = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &set_cap,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "Phase2 0x35:5 SetTvlCap(non-admin rejected)",
            vec![
                (global_pk, false, false),
                (rogue_pk, true, false),
                (sen_tv_pk, false, true),
            ],
            &ix_buf[..n_cap],
        ),
        Err("Custom(6013)".to_string())
    );

    // Admin sets progressive TVL cap = $15,000 on `mUSD-Senior`
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x35:5 SetTvlCap($15k)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (sen_tv_pk, false, true),
        ],
        &ix_buf[..n_cap],
    );
    assert_eq!(
        bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(sen_tv_pk)].data)
            .deposit_tvl_cap_micro,
        15_000_000_000
    );

    // Alice deposits $4,000 -> total $14,000 <= $15,000 cap -> PASSES
    store.insert(
        to_pk(alice_sen_rec_pk),
        make_spl_token(sen_rm_pk, alice_pk, 0),
    );
    let mut dep_ok = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_ok.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_ok.tranche_kind = TRANCHE_MUSD_SENIOR;
    dep_ok.amount_or_shares = 4_000_000_000;
    let n_dep_ok = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_ok,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x35:0 Deposit($4k within $15k cap)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (sen_tv_pk, false, true),
            (alice_usdc_pk, false, true),
            (sen_uv_pk, false, true),
            (sen_rm_pk, false, true),
            (alice_sen_rec_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dep_ok],
    );
    let sen_v1 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(sen_tv_pk)].data);
    assert_eq!(sen_v1.realized_equity_micro, 14_000_000_000);
    assert_eq!(read_spl_amount(&store, sen_uv_pk), 14_000_000_000);
    assert_eq!(
        read_spl_mint_supply(&store, sen_rm_pk) as u128,
        sen_v1.total_shares.to_u128()
    );

    // Alice deposits $2,000 -> $16,000 > $15,000 cap -> REJECTS with OiCapExceeded (6003)
    let mut dep_over = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_over.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_over.tranche_kind = TRANCHE_MUSD_SENIOR;
    dep_over.amount_or_shares = 2_000_000_000;
    let n_dep_over = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_over,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "Phase2 0x35:0 Deposit($2k breaches $15k cap)",
            vec![
                (global_pk, false, false),
                (alice_pk, true, true),
                (sen_tv_pk, false, true),
                (alice_usdc_pk, false, true),
                (sen_uv_pk, false, true),
                (sen_rm_pk, false, true),
                (alice_sen_rec_pk, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_dep_over],
        ),
        Err("Custom(6003)".to_string())
    );
    assert_eq!(read_spl_amount(&store, sen_uv_pk), 14_000_000_000);

    // Admin raises cap to $25,000 -> Alice retries $2,000 deposit -> PASSES with 1:1 SPL conservation!
    set_cap.amount_or_shares = 25_000_000_000;
    let n_cap2 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &set_cap,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x35:5 RaiseTvlCap($25k)",
        vec![
            (global_pk, false, false),
            (admin_pk, true, false),
            (sen_tv_pk, false, true),
        ],
        &ix_buf[..n_cap2],
    );
    let n_dep_retry = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ManageTrancheVault,
        &dep_over,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x35:0 Deposit($2k unlocked after cap raise)",
        vec![
            (global_pk, false, false),
            (alice_pk, true, true),
            (sen_tv_pk, false, true),
            (alice_usdc_pk, false, true),
            (sen_uv_pk, false, true),
            (sen_rm_pk, false, true),
            (alice_sen_rec_pk, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dep_retry],
    );
    let sen_v2 = *bytemuck::from_bytes::<TrancheVaultState>(&store[&to_pk(sen_tv_pk)].data);
    assert_eq!(sen_v2.realized_equity_micro, 16_000_000_000);
    assert_eq!(read_spl_amount(&store, sen_uv_pk), 16_000_000_000);
    assert_eq!(
        read_spl_mint_supply(&store, sen_rm_pk) as u128,
        sen_v2.total_shares.to_u128()
    );

    // =========================================================================
    // PART B: `OpAmmPoolState` Progressive TVL Cap (`0x80` + `0x82` + `0x85` + `0x86`)
    // =========================================================================
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &2u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(pool_pk), make_sys_acct(0));
    let n80_base = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 2,
            risk_group_id: 0,
            bump: pool_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 25_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    // `[Adv P2-1]`: Truncated trailing cap payload (`base_sz + 4`) on `0x80` MUST reject with `PayloadTooShort` (7004)
    ix_buf[n80_base..n80_base + 4].copy_from_slice(&8_000_000_000u64.to_le_bytes()[..4]);
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x80 InitOpAmmPool(truncated +4B ext rejected)",
            vec![
                (admin_pk, true, true),
                (pool_pk, false, true),
                (mlp_dummy_pk, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (global_pk, false, false),
            ],
            &ix_buf[..n80_base + 4],
        ),
        Err(format!("Custom({})", StructuredError::PayloadTooShort.code()))
    );

    // Append optional trailing 8-byte `OpAmmPoolTvlCapExt` ($8,000 progressive cap)
    ix_buf[n80_base..n80_base + 8].copy_from_slice(&8_000_000_000u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x80 InitOpAmmPool(with $8k TVL cap ext)",
        vec![
            (admin_pk, true, true),
            (pool_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80_base + 8],
    );
    let pool0 = *bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data);
    assert_eq!(pool0.max_pool_tvl_cap_micro, 8_000_000_000);
    assert_eq!(pool0.active_underwritten_principal_micro, 0);

    // Secondary UNCAPPED pool in the same risk group (`pool_id = 3`, 128 B base payload)
    // to verify `[Adv P1-1 / CR P1-1]` cross-pool isolation & Exploit A immunity
    let (pool_alt_pk, pool_alt_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &3u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(pool_alt_pk), make_sys_acct(0));
    let n80_alt_base = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &InitOpAmmPoolArgs {
            pool_id: 3,
            risk_group_id: 0,
            bump: pool_alt_bump,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 3],
            e_mlp_micro: 25_000_000_000_000,
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x80 InitOpAmmPool(uncapped alt pool_id=3)",
        vec![
            (admin_pk, true, true),
            (pool_alt_pk, false, true),
            (mlp_dummy_pk, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (global_pk, false, false),
        ],
        &ix_buf[..n80_alt_base],
    );
    let pool_alt0 = *bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data);
    assert_eq!(pool_alt0.max_pool_tvl_cap_micro, 0);
    assert_eq!(pool_alt0.active_underwritten_principal_micro, 0);

    // 0x81 CreateStructuredSeries (`TEMPLATE_MBASIS_SOL` open-ended vault)
    let sid = 9_901u64;
    let sid_le = sid.to_le_bytes();
    let (s_pk, s_bump) = derive_pda(&[SEED_NOTE_SERIES, &sid_le], &STRUCTURED_ID).unwrap();
    let (a_pk, a_bump) = derive_pda(&[SEED_SERIES_AUTH, &sid_le], &STRUCTURED_ID).unwrap();
    let (m_pk, m_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &sid_le], &STRUCTURED_ID).unwrap();
    let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &sid_le], &STRUCTURED_ID).unwrap();
    let (mg_pk, _) =
        derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    let (nr_pk, nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let (spb_pk, spb_bump) =
        derive_pda(&[SEED_SERIES_POOL, &s_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(s_pk), make_sys_acct(0));
    store.insert(to_pk(a_pk), make_sys_acct(0));
    store.insert(to_pk(m_pk), make_sys_acct(0));
    store.insert(to_pk(v_pk), make_sys_acct(0));
    store.insert(to_pk(mg_pk), make_sys_acct(0));
    store.insert(to_pk(nr_pk), make_sys_acct(0));
    store.insert(to_pk(spb_pk), make_sys_acct(0));

    let n81 = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &CreateSeriesArgs {
            series_id: sid,
            template_kind: TEMPLATE_MBASIS_SOL,
            series_type: 0,
            leg_count: 0,
            risk_group_id: 0,
            bump: s_bump,
            auth_bump: a_bump,
            mint_bump: m_bump,
            obs_count: 0,
            expiry_ts_s: t0 + 90 * day,
            cliff_vest_s: 0,
            strike_price_micro: 0,
            barrier_ki_micro: 0,
            coupon_bps: 0,
            pyth_lazer_feed_id: 6,
            seed_usdc_micro: 20_000_000_000,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x81 CreateStructuredSeries(mBASIS)",
        vec![
            (admin_pk, true, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (admin_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mg_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81],
    );

    // 0x82 Mint #1: $5,000 <= $8,000 cap -> PASSES (`active_underwritten_principal_micro == $5,000`)
    store.insert(
        to_pk(alice_note_rec_pk),
        make_spl_token(m_pk, alice_pk, 0),
    );
    set_lazer(&mut mollusk, &mut store, t0, 150_000_000);
    let n82_1 = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 5_000_000_000,
            max_total_debit_micro: 10_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    // Omitting `SeriesPoolBinding` on a capped pool `0x82` mint MUST reject (7010)
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x82 Mint(missing SeriesPoolBinding rejected)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_note_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82_1],
        ),
        Err("Custom(7010)".to_string())
    );

    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x82 Mint($5k within $8k OP-AMM cap)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (pool_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (spb_pk, false, true),
        ],
        &ix_buf[..n82_1],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        5_000_000_000
    );
    let spb_after_mint1 = *bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data);
    assert_eq!(spb_after_mint1.series_id, sid);
    assert_eq!(spb_after_mint1.bound_pool_id, 2);
    assert_eq!(spb_after_mint1.bump, spb_bump);
    assert_eq!(
        spb_after_mint1.flags,
        RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED
    );
    assert_eq!(spb_after_mint1.active_principal_micro, 5_000_000_000);
    let s_after_mint1 = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
    assert!(s_after_mint1.is_pool_bound());
    assert!(s_after_mint1.is_cap_tracked());
    assert_eq!(
        s_after_mint1.early_exit_fee_bps_val(),
        meridian_structured_core::templates::MBASIS_INSTANT_EXIT_FEE_BPS
    );
    let nr_after_mint1 = *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(nr_pk)].data);
    assert_eq!(nr_after_mint1.bound_pool_id, 2);
    assert_eq!(
        nr_after_mint1.bound_pool_flags,
        RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED
    );

    // 0x82 Mint #2: $4,000 -> $9,000 > $8,000 cap -> REJECTS with BidCapExceeded (7026)
    let n82_2 = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 4_000_000_000,
            max_total_debit_micro: 10_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x82 Mint($4k breaches $8k OP-AMM cap)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_note_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (spb_pk, false, true),
            ],
            &ix_buf[..n82_2],
        ),
        Err("Custom(7026)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        5_000_000_000
    );

    // `[Adv P1-1]`: A pool-bound series cannot straddle two distinct OP-AMM pools in the same risk group
    let n82_alt = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 1_000_000_000,
            max_total_debit_micro: 5_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x82 Mint(cross-pool receipt straddle rejected)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_note_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_alt_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (spb_pk, false, true),
            ],
            &ix_buf[..n82_alt],
        ),
        Err("Custom(7010)".to_string())
    );

    // 0x85 Redeem $3,000:
    // 1) `[Adv P1-1]` Omitting OpAmmPoolState after minting against a capped pool MUST reject (7010),
    //    preventing TVL-cap exhaustion DoS!
    let n85 = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 3_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x85 Redeem(omitted capped OpAmmPoolState rejected)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_note_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85],
        ),
        Err("Custom(7010)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        5_000_000_000
    );

    // 2) `[Adv P1-1]` Passing a wrong pool_id (pool_alt_pk = 3 != 2) on 0x85 MUST reject (7010),
    //    preventing cross-pool cap bypass!
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x85 Redeem(wrong pool_id rejected)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_note_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (spb_pk, false, true),
                (pool_alt_pk, false, true),
            ],
            &ix_buf[..n85],
        ),
        Err("Custom(7010)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        5_000_000_000
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .active_underwritten_principal_micro,
        0
    );

    // 3) Passing exact matching SeriesPoolBinding + OpAmmPoolState succeeds and frees $3,000 headroom!
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x85 Redeem($3k with trailing SeriesPoolBinding + OpAmmPoolState)",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (spb_pk, false, true),
            (pool_pk, false, true),
        ],
        &ix_buf[..n85],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        2_000_000_000
    );
    assert_eq!(
        bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data)
            .active_principal_micro,
        2_000_000_000
    );

    // 0x82 Mint #3: retry $4,000 -> $2,000 + $4,000 = $6,000 <= $8,000 cap -> NOW PASSES!
    let n82_3 = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 4_000_000_000,
            max_total_debit_micro: 10_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x82 Mint($4k unlocked after 0x85 redeem)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (pool_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (spb_pk, false, true),
        ],
        &ix_buf[..n82_3],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        6_000_000_000
    );
    assert_eq!(
        bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data)
            .active_principal_micro,
        6_000_000_000
    );

    // 0x86 UpdateOpAmmPool with trailing 8-byte cap ext raises cap to $20,000 without resetting active principal
    let n86_base = encode_structured_ix(
        StructuredOpcode::UpdateOpAmmPool,
        &UpdateOpAmmArgs {
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
            e_mlp_micro: 25_000_000_000_000,
            is_paused: 0,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    ix_buf[n86_base..n86_base + 8].copy_from_slice(&20_000_000_000u64.to_le_bytes());
    ix_buf[n86_base + 8..n86_base + 12].copy_from_slice(&[0u8; 4]);
    // `[Adv P2-1]`: Truncated trailing payload (`base_sz + 12`) on `0x86` MUST reject with `PayloadTooShort` (7004)
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x86 UpdateOpAmmPool(truncated +12B ext rejected)",
            vec![(admin_pk, true, false), (pool_pk, false, true)],
            &ix_buf[..n86_base + 12],
        ),
        Err(format!("Custom({})", StructuredError::PayloadTooShort.code()))
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x86 UpdateOpAmmPool(raise cap to $20k)",
        vec![(admin_pk, true, false), (pool_pk, false, true)],
        &ix_buf[..n86_base + 8],
    );
    let pool_after_86 = *bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data);
    assert_eq!(pool_after_86.max_pool_tvl_cap_micro, 20_000_000_000);
    assert_eq!(
        pool_after_86.active_underwritten_principal_micro,
        6_000_000_000
    );

    // Verify exact global SPL USDC conservation across ALL vaults & wallets!
    let final_total_usdc = read_spl_amount(&store, ins_vault_pk)
        + read_spl_amount(&store, admin_usdc_pk)
        + read_spl_amount(&store, alice_usdc_pk)
        + read_spl_amount(&store, sen_uv_pk)
        + read_spl_amount(&store, v_pk);
    assert_eq!(
        final_total_usdc, initial_total_usdc,
        "Phase2 global SPL USDC conservation drift"
    );

    // =========================================================================
    // PART C: `0x04` BAM ACE Config (`10`) & Dollar-Scale Upgrade (`8`)
    // =========================================================================
    let bam_flags = BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR;
    let bam_args = UpdateGlobalConfigArgs {
        action: GOV_ACTION_SET_BAM_ACE_CONFIG,
        slot_idx: 8, // 8 bps boost (<= 10 bps cap)
        u8_arg: bam_flags,
        timelock_bump,
        _pad: [0; 4],
        amount_or_delay: 125, // 125k lamports min tip floor
        pubkey_arg: [0; 32],
    };
    let n04_bam = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::UpdateGlobalConfig,
        &bam_args,
        &mut ix_buf,
    )
    .unwrap();

    // Non-admin rejected (6013)
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "Phase2 0x04 BAM ACE(non-admin rejected)",
            vec![
                (rogue_pk, true, true),
                (global_pk, false, true),
                (timelock_pk, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n04_bam],
        ),
        Err("Custom(6013)".to_string())
    );

    // >10 bps maker rebate boost rejected (6029)
    let mut bam_bad = bam_args;
    bam_bad.slot_idx = 11;
    let n04_bam_bad = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::UpdateGlobalConfig,
        &bam_bad,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "Phase2 0x04 BAM ACE(>10 bps boost rejected)",
            vec![
                (admin_pk, true, true),
                (global_pk, false, true),
                (timelock_pk, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n04_bam_bad],
        ),
        Err("Custom(6029)".to_string())
    );

    // Valid admin BAM ACE config persists cleanly on SBF
    let n04_bam_ok = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::UpdateGlobalConfig,
        &bam_args,
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x04 BAM ACE(valid admin config)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (timelock_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n04_bam_ok],
    );
    let tl_post = *bytemuck::from_bytes::<GovernanceTimelock>(&store[&to_pk(timelock_pk)].data);
    let g_post_bam = *bytemuck::from_bytes::<GlobalConfig>(&store[&to_pk(global_pk)].data);
    assert_eq!(tl_post.bam_ace_tier_flags(), bam_flags);
    assert_eq!(tl_post.bam_ace_maker_rebate_boost_bps(), 8);
    assert_eq!(tl_post.bam_ace_min_tip_lamports_k(), 125);
    assert_eq!(tl_post.bam_ace_min_tip_lamports(), 125_000);
    assert_eq!(g_post_bam.bam_ace_tier_flags(), bam_flags);
    assert!(!g_post_bam.is_dollar_float_scale());
    assert_eq!(g_post_bam.usdc_float_unit_micro(), USDC_CENT_MICRO);

    // 0x04 GOV_ACTION_ENABLE_DOLLAR_SCALE (8): non-admin rejected, admin upgrades to $4.295B scale
    let dollar_args = UpdateGlobalConfigArgs {
        action: GOV_ACTION_ENABLE_DOLLAR_SCALE,
        slot_idx: 0,
        u8_arg: 0,
        timelock_bump,
        _pad: [0; 4],
        amount_or_delay: 0,
        pubkey_arg: [0; 32],
    };
    let n04_dollar = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::UpdateGlobalConfig,
        &dollar_args,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            CLEARING_ID,
            "Phase2 0x04 EnableDollarScale(non-admin rejected)",
            vec![
                (rogue_pk, true, true),
                (global_pk, false, true),
                (timelock_pk, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n04_dollar],
        ),
        Err("Custom(6013)".to_string())
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        CLEARING_ID,
        "Phase2 0x04 EnableDollarScale($4.295B upgrade)",
        vec![
            (admin_pk, true, true),
            (global_pk, false, true),
            (timelock_pk, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n04_dollar],
    );
    let g_final = *bytemuck::from_bytes::<GlobalConfig>(&store[&to_pk(global_pk)].data);
    assert!(g_final.is_dollar_float_scale());
    assert_eq!(g_final.usdc_float_unit_micro(), USDC_DOLLAR_MICRO);
    assert_eq!(g_final.bam_ace_tier_flags(), bam_flags);

    // =========================================================================
    // PART D: `[Adv P1-2]` `0x86 UpdateOpAmmPool` Under `GlobalConfig::admin_authority` Rotation
    // + `[Adv P1-1]` Full-Exit Receipt Unbinding Verification
    // =========================================================================
    let new_admin_pk = [0x6Fu8; 32];
    store.insert(to_pk(new_admin_pk), make_sys_acct(50_000_000_000));
    {
        let mut g_acc = store[&to_pk(global_pk)].clone();
        let g: &mut GlobalConfig = bytemuck::from_bytes_mut(&mut g_acc.data);
        g.admin_authority = new_admin_pk;
        store.insert(to_pk(global_pk), g_acc);
    }

    // Before syncing `pool.authority`, `0x85` against `pool_pk` fails (7005) due to stale authority
    let n85_full = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 6_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x85 Redeem(stale pool.authority rejected before 0x86 sync)",
            vec![
                (alice_pk, true, false),
                (alice_usdc_pk, false, true),
                (alice_note_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (spb_pk, false, true),
                (pool_pk, false, true),
            ],
            &ix_buf[..n85_full],
        ),
        Err("Custom(7005)".to_string())
    );

    let n86_rot = encode_structured_ix(
        StructuredOpcode::UpdateOpAmmPool,
        &UpdateOpAmmArgs {
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
            e_mlp_micro: 25_000_000_000_000,
            is_paused: 0,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    // 2-account `0x86` by rotated new_admin rejects (7005) while `pool.authority` is still old admin
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x86 UpdateOpAmmPool(new_admin without GlobalConfig rejected)",
            vec![(new_admin_pk, true, false), (pool_pk, false, true)],
            &ix_buf[..n86_rot],
        ),
        Err("Custom(7005)".to_string())
    );
    // Non-admin with trailing `GlobalConfig` rejects with UnauthorizedCaller (7005)
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x86 UpdateOpAmmPool(non-admin with GlobalConfig rejected)",
            vec![
                (rogue_pk, true, false),
                (pool_pk, false, true),
                (global_pk, false, false),
            ],
            &ix_buf[..n86_rot],
        ),
        Err("Custom(7005)".to_string())
    );
    // Stale previous admin with trailing `GlobalConfig` also rejects (7005)
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 0x86 UpdateOpAmmPool(stale admin with GlobalConfig rejected)",
            vec![
                (admin_pk, true, false),
                (pool_pk, false, true),
                (global_pk, false, false),
            ],
            &ix_buf[..n86_rot],
        ),
        Err("Custom(7005)".to_string())
    );
    // Rotated `new_admin` with trailing `GlobalConfig` cleanly syncs `pool.authority = new_admin`!
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x86 UpdateOpAmmPool(rotated admin syncs pool.authority)",
        vec![
            (new_admin_pk, true, false),
            (pool_pk, false, true),
            (global_pk, false, false),
        ],
        &ix_buf[..n86_rot],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data).authority,
        new_admin_pk
    );

    // `0x85` immediately resumes working post-rotation AND full exit clears receipt pool binding!
    let n85_full_ok = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 6_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x85 Full Redeem(unbricked post-rotation & clears binding)",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (spb_pk, false, true),
            (pool_pk, false, true),
        ],
        &ix_buf[..n85_full_ok],
    );
    let pool_after_full = *bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data);
    assert_eq!(pool_after_full.active_underwritten_principal_micro, 0);
    let spb_after_full = *bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data);
    assert_eq!(spb_after_full.active_principal_micro, 0);
    let nr_after_full = *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(nr_pk)].data);
    assert_eq!(nr_after_full.shares_active, 0);
    assert_eq!(nr_after_full.notice_shares, 0);
    assert_eq!(nr_after_full.bound_pool_flags, 0);
    assert_eq!(nr_after_full.bound_pool_id, 0);

    let post_exit_total_usdc = read_spl_amount(&store, ins_vault_pk)
        + read_spl_amount(&store, admin_usdc_pk)
        + read_spl_amount(&store, alice_usdc_pk)
        + read_spl_amount(&store, sen_uv_pk)
        + read_spl_amount(&store, v_pk);
    assert_eq!(
        post_exit_total_usdc, initial_total_usdc,
        "Phase2 post-full-exit global SPL USDC conservation drift"
    );

    // =========================================================================
    // PART E: `[Adv P1-1 / CR P1-1]` Secondary Classic SPL Transfer (`Alice -> Bob`,
    // `has_user_receipt == false`) + Exploit A Uncapped->Capped Pool Isolation Proof
    // =========================================================================
    // Sync uncapped `pool_alt_pk` (`pool_id = 3`) authority to rotated `new_admin_pk`
    let n86_sync_alt = encode_structured_ix(
        StructuredOpcode::UpdateOpAmmPool,
        &UpdateOpAmmArgs {
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
            e_mlp_micro: 25_000_000_000_000,
            is_paused: 0,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 0x86 UpdateOpAmmPool(sync uncapped pool_id=3 authority)",
        vec![
            (new_admin_pk, true, false),
            (pool_alt_pk, false, true),
            (global_pk, false, false),
        ],
        &ix_buf[..n86_sync_alt],
    );

    let bob_pk = [0x70u8; 32];
    let bob_usdc_pk = [0x71u8; 32];
    let bob_note_rec_pk = [0x72u8; 32];
    let (bob_nr_pk, bob_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &s_pk, &bob_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(bob_pk), make_sys_acct(50_000_000_000));
    store.insert(to_pk(bob_usdc_pk), make_spl_token(usdc_mint_pk, bob_pk, 0));
    store.insert(to_pk(bob_note_rec_pk), make_spl_token(m_pk, bob_pk, 0));
    store.insert(to_pk(bob_nr_pk), make_sys_acct(0)); // Uninitialized 0 B SystemProgram PDA (`has_user_receipt == false`)

    // 1) Alice mints $3,000 against capped `pool_id = 2` (with `SeriesPoolBinding`)
    let n82_sec = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 3_000_000_000,
            max_total_debit_micro: 6_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartE 0x82 Mint($3k on capped pool_id=2 for Alice->Bob transfer)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (pool_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (spb_pk, false, true),
        ],
        &ix_buf[..n82_sec],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        3_000_000_000
    );
    assert_eq!(
        bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data)
            .active_principal_micro,
        3_000_000_000
    );

    // 2) Real Classic SPL `Tokenkeg` transfer of all $3,000 receipt tokens Alice -> Bob
    let mut spl_xfer_3k = [0u8; 9];
    spl_xfer_3k[0] = 3; // Tokenkeg Transfer
    spl_xfer_3k[1..9].copy_from_slice(&3_000_000_000u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        SPL_TOKEN_PROGRAM_ID,
        "Phase2 PartE Tokenkeg Transfer(Alice -> Bob capped note)",
        vec![
            (alice_note_rec_pk, false, true),
            (bob_note_rec_pk, false, true),
            (alice_pk, true, false),
        ],
        &spl_xfer_3k,
    );
    assert_eq!(read_spl_amount(&store, alice_note_rec_pk), 0);
    assert_eq!(read_spl_amount(&store, bob_note_rec_pk), 3_000_000_000);

    // 3) Secondary holder Bob omitting `SeriesPoolBinding` / `OpAmmPoolState` MUST reject (7010)
    let n85_bob = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 3_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartE 0x85 Bob(omitted SeriesPoolBinding & pool rejected)",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (bob_note_rec_pk, false, true),
                (bob_nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n85_bob],
        ),
        Err("Custom(7010)".to_string())
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartE 0x85 Bob(omitted SeriesPoolBinding with pool rejected)",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (bob_note_rec_pk, false, true),
                (bob_nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (pool_pk, false, true),
            ],
            &ix_buf[..n85_bob],
        ),
        Err("Custom(7010)".to_string())
    );

    // 4) Secondary holder Bob passing wrong `pool_id = 3 != 2` MUST reject (7010)
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartE 0x85 Bob(wrong pool_id=3 != 2 rejected)",
            vec![
                (bob_pk, true, false),
                (bob_usdc_pk, false, true),
                (bob_note_rec_pk, false, true),
                (bob_nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (spb_pk, false, true),
                (pool_alt_pk, false, true),
            ],
            &ix_buf[..n85_bob],
        ),
        Err("Custom(7010)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        3_000_000_000
    );

    // 5) Exploit A Proof: Alice mints on uncapped `pool_id = 3` (separate series `sid_uncap = 9_902`,
    //    zero extra accounts needed), transfers SPL receipt to Bob, Bob calls `0x85` passing capped
    //    `pool_id = 2` -> `pool_id = 2.active_underwritten_principal_micro` MUST NOT be decremented!
    let sid_uncap = 9_902u64;
    let sid_uncap_le = sid_uncap.to_le_bytes();
    let (su_pk, su_bump) =
        derive_pda(&[SEED_NOTE_SERIES, &sid_uncap_le], &STRUCTURED_ID).unwrap();
    let (au_pk, au_bump) =
        derive_pda(&[SEED_SERIES_AUTH, &sid_uncap_le], &STRUCTURED_ID).unwrap();
    let (mu_pk, mu_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &sid_uncap_le], &STRUCTURED_ID).unwrap();
    let (vu_pk, _) =
        derive_pda(&[SEED_SERIES_USDC_VAULT, &sid_uncap_le], &STRUCTURED_ID).unwrap();
    let (mgu_pk, _) =
        derive_pda(&[SEED_MARGIN, &au_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
    let (alice_nru_pk, alice_nru_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &su_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let (bob_nru_pk, bob_nru_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &su_pk, &bob_pk], &STRUCTURED_ID).unwrap();
    let alice_uncap_rec_pk = [0x73u8; 32];
    let bob_uncap_rec_pk = [0x74u8; 32];
    store.insert(to_pk(su_pk), make_sys_acct(0));
    store.insert(to_pk(au_pk), make_sys_acct(0));
    store.insert(to_pk(mu_pk), make_sys_acct(0));
    store.insert(to_pk(vu_pk), make_sys_acct(0));
    store.insert(to_pk(mgu_pk), make_sys_acct(0));
    store.insert(to_pk(alice_nru_pk), make_sys_acct(0));
    store.insert(to_pk(bob_nru_pk), make_sys_acct(0));

    let n81_uncap = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &CreateSeriesArgs {
            series_id: sid_uncap,
            template_kind: TEMPLATE_MBASIS_SOL,
            series_type: 0,
            leg_count: 0,
            risk_group_id: 0,
            bump: su_bump,
            auth_bump: au_bump,
            mint_bump: mu_bump,
            obs_count: 0,
            expiry_ts_s: t0 + 90 * day,
            cliff_vest_s: 0,
            strike_price_micro: 0,
            barrier_ki_micro: 0,
            coupon_bps: 0,
            pyth_lazer_feed_id: 6,
            seed_usdc_micro: 5_000_000_000,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartE 0x81 CreateStructuredSeries(uncapped sid_uncap=9902)",
        vec![
            (admin_pk, true, true),
            (su_pk, false, true),
            (au_pk, false, true),
            (mu_pk, false, true),
            (vu_pk, false, true),
            (admin_usdc_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (mgu_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (usdc_mint_pk, false, false),
        ],
        &ix_buf[..n81_uncap],
    );
    store.insert(
        to_pk(alice_uncap_rec_pk),
        make_spl_token(mu_pk, alice_pk, 0),
    );
    store.insert(to_pk(bob_uncap_rec_pk), make_spl_token(mu_pk, bob_pk, 0));

    let n82_uncap = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 2_000_000_000,
            max_total_debit_micro: 5_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: alice_nru_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartE 0x82 Mint($2k on uncapped pool_id=3, zero extra accounts)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_uncap_rec_pk, false, true),
            (alice_nru_pk, false, true),
            (su_pk, false, true),
            (au_pk, false, true),
            (mu_pk, false, true),
            (vu_pk, false, true),
            (pool_alt_pk, false, true),
            (mgu_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n82_uncap],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .active_underwritten_principal_micro,
        0
    );
    let su_state = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(su_pk)].data);
    assert!(!su_state.is_pool_bound());
    assert!(!su_state.is_cap_tracked());

    // `[P0-1]` Retroactive capped mint (`pool_id = 2`) onto a non-empty uncapped series
    // (`sid_uncap` while Alice holds 2,000,000,000 active shares) MUST REJECT with
    // `Custom(7010 InvalidTemplateConfig)` for BOTH a fresh minter (Bob) AND existing holder (Alice)!
    let (spbu_pk, _spbu_bump) =
        derive_pda(&[SEED_SERIES_POOL, &su_pk], &STRUCTURED_ID).unwrap();
    store.insert(to_pk(spbu_pk), make_sys_acct(0));
    let n82_retro_bob = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 1_000_000_000,
            max_total_debit_micro: 3_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: bob_nru_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartE 0x82 Retroactive capped mint(Bob on non-empty uncapped sid_uncap rejected)",
            vec![
                (bob_pk, true, true),
                (bob_usdc_pk, false, true),
                (bob_uncap_rec_pk, false, true),
                (bob_nru_pk, false, true),
                (su_pk, false, true),
                (au_pk, false, true),
                (mu_pk, false, true),
                (vu_pk, false, true),
                (pool_pk, false, true),
                (mgu_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (spbu_pk, false, true),
            ],
            &ix_buf[..n82_retro_bob],
        ),
        Err("Custom(7010)".to_string())
    );
    let n82_retro_alice = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 1_000_000_000,
            max_total_debit_micro: 3_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: alice_nru_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartE 0x82 Retroactive capped mint(Alice on non-empty uncapped sid_uncap rejected)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_uncap_rec_pk, false, true),
                (alice_nru_pk, false, true),
                (su_pk, false, true),
                (au_pk, false, true),
                (mu_pk, false, true),
                (vu_pk, false, true),
                (pool_pk, false, true),
                (mgu_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (spbu_pk, false, true),
            ],
            &ix_buf[..n82_retro_alice],
        ),
        Err("Custom(7010)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        3_000_000_000
    );
    let su_state_after_retro =
        *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(su_pk)].data);
    assert!(!su_state_after_retro.is_pool_bound());
    assert!(!su_state_after_retro.is_cap_tracked());
    assert!(store[&to_pk(spbu_pk)].data.is_empty());

    let mut spl_xfer_2k = [0u8; 9];
    spl_xfer_2k[0] = 3; // Tokenkeg Transfer
    spl_xfer_2k[1..9].copy_from_slice(&2_000_000_000u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        SPL_TOKEN_PROGRAM_ID,
        "Phase2 PartE Tokenkeg Transfer(Alice -> Bob uncapped note)",
        vec![
            (alice_uncap_rec_pk, false, true),
            (bob_uncap_rec_pk, false, true),
            (alice_pk, true, false),
        ],
        &spl_xfer_2k,
    );

    let n85_exploit_a = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 2_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartE 0x85 Exploit A(Bob uncapped redeem passing capped pool_id=2)",
        vec![
            (bob_pk, true, false),
            (bob_usdc_pk, false, true),
            (bob_uncap_rec_pk, false, true),
            (bob_nru_pk, false, true),
            (su_pk, false, true),
            (au_pk, false, true),
            (mu_pk, false, true),
            (vu_pk, false, true),
            (mgu_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (pool_pk, false, true),
        ],
        &ix_buf[..n85_exploit_a],
    );
    // Capped `pool_id = 2` MUST NOT have its active principal decremented by uncapped `sid_uncap`!
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        3_000_000_000
    );
    assert_eq!(
        bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data)
            .active_principal_micro,
        3_000_000_000
    );

    // 6) Secondary holder Bob passes `SeriesPoolBinding` + matching `pool_id = 2` -> SUCCEEDS,
    //    draining both `binding.active_principal_micro` and `pool_id = 2` down to exact `0`
    //    and verifying `SERIES_FEE_FLAG_*` bits `14..=15` do NOT inflate the 10 bps exit fee!
    let bob_usdc_before_capped_exit = read_spl_amount(&store, bob_usdc_pk);
    let n85_bob_ok = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 3_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartE 0x85 Bob(secondary holder matching SeriesPoolBinding + pool_id=2)",
        vec![
            (bob_pk, true, false),
            (bob_usdc_pk, false, true),
            (bob_note_rec_pk, false, true),
            (bob_nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (spb_pk, false, true),
            (pool_pk, false, true),
        ],
        &ix_buf[..n85_bob_ok],
    );
    assert_eq!(
        bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data)
            .active_principal_micro,
        0
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        0
    );
    assert_eq!(read_spl_amount(&store, bob_note_rec_pk), 0);
    let bob_net_payout = read_spl_amount(&store, bob_usdc_pk) - bob_usdc_before_capped_exit;
    let expected_10bps_fee = (3_000_000_000u64
        * u64::from(meridian_structured_core::templates::MBASIS_INSTANT_EXIT_FEE_BPS))
        / 10_000;
    assert_eq!(bob_net_payout, 3_000_000_000u64 - expected_10bps_fee);
    assert_eq!(bob_net_payout, 2_997_000_000);

    // Verify exact global SPL USDC conservation across ALL wallets & vaults including Bob & sid_uncap!
    let post_part_e_total_usdc = read_spl_amount(&store, ins_vault_pk)
        + read_spl_amount(&store, admin_usdc_pk)
        + read_spl_amount(&store, alice_usdc_pk)
        + read_spl_amount(&store, bob_usdc_pk)
        + read_spl_amount(&store, sen_uv_pk)
        + read_spl_amount(&store, v_pk)
        + read_spl_amount(&store, vu_pk);
    assert_eq!(
        post_part_e_total_usdc, initial_total_usdc,
        "Phase2 PartE global SPL USDC conservation drift"
    );

    // =========================================================================
    // PART F: `[P0-1]` Post-Drain Series Rebind (`sid` -> Uncapped `pool_id = 3` -> Capped `pool_id = 2`)
    // & Stale `NoteReceiptAccount::bound_pool_id` Non-Lockup Proof on Compiled SBF
    // =========================================================================
    // Verify preconditions after Bob drained `sid` (`total_shares_minted == 0`, `binding == 0`):
    // Alice's `NoteReceiptAccount` (`nr_pk`) STILL holds stale `bound_pool_id == 2` & `shares_active == 3k`
    // because Alice transferred her SPL tokens to Bob instead of redeeming directly.
    let s_pre_rebind = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
    assert_eq!(s_pre_rebind.total_shares_minted, 0);
    assert!(s_pre_rebind.is_pool_bound());
    assert!(s_pre_rebind.is_cap_tracked());
    let spb_pre_rebind = *bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data);
    assert_eq!(spb_pre_rebind.bound_pool_id, 2);
    assert_eq!(
        spb_pre_rebind.flags,
        RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED
    );
    assert_eq!(spb_pre_rebind.active_principal_micro, 0);
    let nr_pre_rebind = *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(nr_pk)].data);
    assert_eq!(nr_pre_rebind.bound_pool_id, 2);
    assert_eq!(
        nr_pre_rebind.bound_pool_flags,
        RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED
    );
    assert_eq!(nr_pre_rebind.shares_active, 3_000_000_000);

    // 1) Prior minter Alice rebinds drained `sid` onto UNCAPPED `pool_id = 3` (`pool_alt_pk`):
    //    MUST SUCCEED, clear `SERIES_FEE_FLAG_CAP_TRACKED` and `binding.flags`'s `CAP_TRACKED` bit,
    //    leave `pool_id = 3.active_underwritten_principal_micro == 0`, and update Alice's receipt cleanly!
    let n82_rebind_uncap = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 1_000_000_000,
            max_total_debit_micro: 3_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartF 0x82 Post-drain rebind(Alice mints $1k on uncapped pool_id=3)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (pool_alt_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (spb_pk, false, true),
        ],
        &ix_buf[..n82_rebind_uncap],
    );
    let s_rebound = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
    assert_eq!(s_rebound.total_shares_minted, 1_000_000_000);
    assert!(s_rebound.is_pool_bound());
    assert!(!s_rebound.is_cap_tracked());
    assert_eq!(s_rebound.early_exit_fee_bps & SERIES_FEE_FLAG_CAP_TRACKED, 0);
    assert_ne!(s_rebound.early_exit_fee_bps & SERIES_FEE_FLAG_POOL_BOUND, 0);
    assert_eq!(
        s_rebound.early_exit_fee_bps_val(),
        meridian_structured_core::templates::MBASIS_INSTANT_EXIT_FEE_BPS
    );
    let spb_rebound = *bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data);
    assert_eq!(spb_rebound.bound_pool_id, 3);
    assert_eq!(spb_rebound.flags, RECEIPT_POOL_FLAG_BOUND);
    assert_eq!(spb_rebound.active_principal_micro, 0);
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .active_underwritten_principal_micro,
        0
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        0
    );
    let nr_rebound = *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(nr_pk)].data);
    assert_eq!(nr_rebound.bound_pool_id, 3);
    assert_eq!(nr_rebound.bound_pool_flags, RECEIPT_POOL_FLAG_BOUND);

    // 1b) `[CR P1-1 / Adv P1-1]` Mid-flight retroactive TVL cap activation on rebound uncapped
    //     `pool_id = 3`: admin enables `max_pool_tvl_cap_micro = 2_000_000_000` via `0x86` while
    //     `sid` already has 1_000_000_000 active uncapped shares (`is_pool_bound() == true`,
    //     `is_cap_tracked() == false`, `binding.active_principal_micro == 0`). Bob's subsequent
    //     `0x82` mint ($1,000 on `pool_id = 3` + `spb_pk`) MUST REJECT with
    //     `Custom(7010 InvalidTemplateConfig)` instead of retroactively flipping `CAP_TRACKED` on!
    let mut ix_retro = [0u8; 256];
    let n86_retro_cap = encode_structured_ix(
        StructuredOpcode::UpdateOpAmmPool,
        &UpdateOpAmmArgs {
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
            e_mlp_micro: 25_000_000_000_000,
            is_paused: 0,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 6],
        },
        &mut ix_retro,
    );
    ix_retro[n86_retro_cap..n86_retro_cap + 8].copy_from_slice(&2_000_000_000u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartF 0x86 UpdateOpAmmPool(retroactively enable $2k TVL cap on pool_id=3)",
        vec![
            (new_admin_pk, true, false),
            (pool_alt_pk, false, true),
            (global_pk, false, false),
        ],
        &ix_retro[..n86_retro_cap + 8],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .max_pool_tvl_cap_micro,
        2_000_000_000
    );

    let n82_bob_retro_cap = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 1_000_000_000,
            max_total_debit_micro: 3_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: bob_nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_retro,
    );
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartF 0x82 Bob($1k on retroactively capped pool_id=3 rejected)",
            vec![
                (bob_pk, true, true),
                (bob_usdc_pk, false, true),
                (bob_note_rec_pk, false, true),
                (bob_nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_alt_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (spb_pk, false, true),
            ],
            &ix_retro[..n82_bob_retro_cap],
        ),
        Err("Custom(7010)".to_string())
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .active_underwritten_principal_micro,
        0
    );
    assert_eq!(
        bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data)
            .active_principal_micro,
        0
    );
    let s_after_retro_cap =
        *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
    assert!(s_after_retro_cap.is_pool_bound());
    assert!(!s_after_retro_cap.is_cap_tracked());
    assert_eq!(s_after_retro_cap.total_shares_minted, 1_000_000_000);

    // Restore `pool_id = 3` back to uncapped (`max_pool_tvl_cap_micro = 0`) so the rest of Part F
    // proceeds cleanly with exact global SPL USDC conservation.
    let n86_restore_uncap = encode_structured_ix(
        StructuredOpcode::UpdateOpAmmPool,
        &UpdateOpAmmArgs {
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
            e_mlp_micro: 25_000_000_000_000,
            is_paused: 0,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 6],
        },
        &mut ix_retro,
    );
    ix_retro[n86_restore_uncap..n86_restore_uncap + 8].copy_from_slice(&0u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartF 0x86 UpdateOpAmmPool(restore pool_id=3 max_pool_tvl_cap_micro=0)",
        vec![
            (new_admin_pk, true, false),
            (pool_alt_pk, false, true),
            (global_pk, false, false),
        ],
        &ix_retro[..n86_restore_uncap + 8],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .max_pool_tvl_cap_micro,
        0
    );

    // 2) While `sid` has active shares bound to uncapped `pool_id = 3`, straddling onto capped
    //    `pool_id = 2` MUST still reject with `Custom(7010)`!
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartF 0x82 Cross-pool straddle(pool_id=2 while bound to 3 rejected)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_note_rec_pk, false, true),
                (nr_pk, false, true),
                (s_pk, false, true),
                (a_pk, false, true),
                (m_pk, false, true),
                (v_pk, false, true),
                (pool_pk, false, true),
                (mg_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
                (spb_pk, false, true),
            ],
            &ix_buf[..n82_rebind_uncap],
        ),
        Err("Custom(7010)".to_string())
    );

    // 3) Alice redeems $500 cleanly on uncapped rebound `sid` (no trailing binding/pool required),
    //    then transfers the remaining $500 to Bob who drains `sid` to 0 (leaving Alice's receipt
    //    with stale `bound_pool_id == 3`).
    let n85_half = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 500_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartF 0x85 Alice($500 clean redeem on uncapped rebound sid)",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n85_half],
    );
    assert_eq!(read_spl_amount(&store, alice_note_rec_pk), 500_000_000);
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .active_underwritten_principal_micro,
        0
    );

    let mut spl_xfer_500 = [0u8; 9];
    spl_xfer_500[0] = 3; // Tokenkeg Transfer
    spl_xfer_500[1..9].copy_from_slice(&500_000_000u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        SPL_TOKEN_PROGRAM_ID,
        "Phase2 PartF Tokenkeg Transfer(Alice -> Bob $500 uncapped note)",
        vec![
            (alice_note_rec_pk, false, true),
            (bob_note_rec_pk, false, true),
            (alice_pk, true, false),
        ],
        &spl_xfer_500,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartF 0x85 Bob($500 drain on uncapped rebound sid)",
        vec![
            (bob_pk, true, false),
            (bob_usdc_pk, false, true),
            (bob_note_rec_pk, false, true),
            (bob_nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n85_half],
    );
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data)
            .total_shares_minted,
        0
    );
    assert_eq!(
        bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(nr_pk)].data).bound_pool_id,
        3
    );

    // 4) Bob rebinds drained `sid` back onto CAPPED `pool_id = 2` ($1,000), transfers SPL to Alice
    //    (whose `NoteReceiptAccount` still has stale `bound_pool_id == 3 != 2`), and Alice redeems
    //    on capped `pool_id = 2` with trailing `(spb_pk, pool_pk)` -> MUST SUCCEED with zero lockup!
    let n82_bob_capped = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 1_000_000_000,
            max_total_debit_micro: 3_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: bob_nr_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartF 0x82 Bob(rebind drained sid back onto capped pool_id=2)",
        vec![
            (bob_pk, true, true),
            (bob_usdc_pk, false, true),
            (bob_note_rec_pk, false, true),
            (bob_nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (pool_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
            (spb_pk, false, true),
        ],
        &ix_buf[..n82_bob_capped],
    );
    let s_recapped = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data);
    assert!(s_recapped.is_pool_bound());
    assert!(s_recapped.is_cap_tracked());
    let spb_recapped = *bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data);
    assert_eq!(spb_recapped.bound_pool_id, 2);
    assert_eq!(
        spb_recapped.flags,
        RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED
    );
    assert_eq!(spb_recapped.active_principal_micro, 1_000_000_000);
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        1_000_000_000
    );

    let mut spl_xfer_1k = [0u8; 9];
    spl_xfer_1k[0] = 3; // Tokenkeg Transfer
    spl_xfer_1k[1..9].copy_from_slice(&1_000_000_000u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        SPL_TOKEN_PROGRAM_ID,
        "Phase2 PartF Tokenkeg Transfer(Bob -> Alice $1k recapped note)",
        vec![
            (bob_note_rec_pk, false, true),
            (alice_note_rec_pk, false, true),
            (bob_pk, true, false),
        ],
        &spl_xfer_1k,
    );

    let n85_alice_recap = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 1_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartF 0x85 Alice(stale receipt bound_pool_id=3 redeems on recapped pool_id=2)",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (alice_note_rec_pk, false, true),
            (nr_pk, false, true),
            (s_pk, false, true),
            (a_pk, false, true),
            (m_pk, false, true),
            (v_pk, false, true),
            (mg_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (spb_pk, false, true),
            (pool_pk, false, true),
        ],
        &ix_buf[..n85_alice_recap],
    );
    assert_eq!(
        bytemuck::from_bytes::<SeriesPoolBinding>(&store[&to_pk(spb_pk)].data)
            .active_principal_micro,
        0
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data)
            .active_underwritten_principal_micro,
        0
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_alt_pk)].data)
            .active_underwritten_principal_micro,
        0
    );
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(s_pk)].data)
            .total_shares_minted,
        0
    );
    assert_eq!(read_spl_amount(&store, alice_note_rec_pk), 0);
    let nr_part_f_final = *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(nr_pk)].data);
    assert_eq!(nr_part_f_final.bound_pool_id, 0);
    assert_eq!(nr_part_f_final.bound_pool_flags, 0);

    let post_part_f_total_usdc = read_spl_amount(&store, ins_vault_pk)
        + read_spl_amount(&store, admin_usdc_pk)
        + read_spl_amount(&store, alice_usdc_pk)
        + read_spl_amount(&store, bob_usdc_pk)
        + read_spl_amount(&store, sen_uv_pk)
        + read_spl_amount(&store, v_pk)
        + read_spl_amount(&store, vu_pk);
    assert_eq!(
        post_part_f_total_usdc, initial_total_usdc,
        "Phase2 PartF global SPL USDC conservation drift"
    );

    // =========================================================================
    // PART G: `[Adv P2-1]` Unbound Series Post-Drain Stale Receipt Reset Proof
    // =========================================================================
    // After Bob drained uncapped `sid_uncap` (`su_pk`) to `0` in Part E (`has_user_receipt == false`),
    // Alice's `alice_nru_pk` still holds stale `bound_pool_id == 3` and `shares_active == 2_000_000_000`.
    let su_pre_g = *bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(su_pk)].data);
    assert_eq!(su_pre_g.total_shares_minted, 0);
    assert!(!su_pre_g.is_pool_bound());
    assert!(!su_pre_g.is_cap_tracked());
    let alice_nru_pre_g =
        *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(alice_nru_pk)].data);
    assert_eq!(alice_nru_pre_g.bound_pool_id, 3);
    assert_eq!(alice_nru_pre_g.bound_pool_flags, RECEIPT_POOL_FLAG_BOUND);
    assert_eq!(alice_nru_pre_g.shares_active, 2_000_000_000);

    // Lift `pool_id = 2`'s TVL cap to `0` so it serves as a distinct uncapped pool (`binding_plan.acct.is_none()`).
    let n86_lift_p2_cap = encode_structured_ix(
        StructuredOpcode::UpdateOpAmmPool,
        &UpdateOpAmmArgs {
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
            e_mlp_micro: 25_000_000_000_000,
            is_paused: 0,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 6],
        },
        &mut ix_retro,
    );
    ix_retro[n86_lift_p2_cap..n86_lift_p2_cap + 8].copy_from_slice(&0u64.to_le_bytes());
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartG 0x86 UpdateOpAmmPool(lift pool_id=2 max_pool_tvl_cap_micro=0)",
        vec![
            (new_admin_pk, true, false),
            (pool_pk, false, true),
            (global_pk, false, false),
        ],
        &ix_retro[..n86_lift_p2_cap + 8],
    );
    assert_eq!(
        bytemuck::from_bytes::<OpAmmPoolState>(&store[&to_pk(pool_pk)].data).max_pool_tvl_cap_micro,
        0
    );

    // 1) Alice mints $1,000 on drained uncapped `sid_uncap` against uncapped `pool_id = 2` (zero extra accounts):
    //    MUST SUCCEED (no stale `Custom(7010)` lockout) and reset stale `shares_active` cleanly to `1_000_000_000`!
    let n82_part_g = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &MintNoteArgs {
            shares_to_mint: 1_000_000_000,
            max_total_debit_micro: 3_000_000_000,
            lazer_ed25519_ix: 0,
            rfq_ed25519_ix: NO_ED25519_IX,
            use_rfq: 0,
            receipt_bump: alice_nru_bump,
            _pad: [0; 4],
            rfq_nonce: 0,
            rfq_expiry_ts_s: 0,
            rfq_quote_spread_micro: 0,
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartG 0x82 Alice(drained uncapped sid_uncap remints on uncapped pool_id=2)",
        vec![
            (alice_pk, true, true),
            (alice_usdc_pk, false, true),
            (alice_uncap_rec_pk, false, true),
            (alice_nru_pk, false, true),
            (su_pk, false, true),
            (au_pk, false, true),
            (mu_pk, false, true),
            (vu_pk, false, true),
            (pool_pk, false, true),
            (mgu_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n82_part_g],
    );
    let alice_nru_post_g =
        *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(alice_nru_pk)].data);
    assert_eq!(alice_nru_post_g.bound_pool_id, 2);
    assert_eq!(alice_nru_post_g.bound_pool_flags, RECEIPT_POOL_FLAG_BOUND);
    assert_eq!(alice_nru_post_g.shares_active, 1_000_000_000);
    assert_eq!(alice_nru_post_g.notice_shares, 0);
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(su_pk)].data)
            .total_shares_minted,
        1_000_000_000
    );

    // 2) While `series_total_shares_before > 0`, cross-pool straddle onto uncapped `pool_id = 3`
    //    MUST still reject with `Custom(7010 InvalidTemplateConfig)`!
    assert_eq!(
        try_exec_sbf(
            &mollusk,
            &mut store,
            STRUCTURED_ID,
            "Phase2 PartG 0x82 Alice(active uncapped cross-pool straddle onto pool_id=3 rejected)",
            vec![
                (alice_pk, true, true),
                (alice_usdc_pk, false, true),
                (alice_uncap_rec_pk, false, true),
                (alice_nru_pk, false, true),
                (su_pk, false, true),
                (au_pk, false, true),
                (mu_pk, false, true),
                (vu_pk, false, true),
                (pool_alt_pk, false, true),
                (mgu_pk, false, true),
                (global_pk, false, true),
                (ins_vault_pk, false, true),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (CLEARING_ID, false, false),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n82_part_g],
        ),
        Err("Custom(7010)".to_string())
    );

    // 3) Alice redeems her $1,000 shares back cleanly, restoring exact global SPL USDC conservation.
    let n85_part_g = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &RedeemNoteArgs {
            shares: 1_000_000_000,
            instant_exit: 1,
            lazer_ed25519_ix: NO_ED25519_IX,
            _pad: [0; 6],
        },
        &mut ix_buf,
    );
    let _ = exec_sbf(
        &mollusk,
        &mut store,
        STRUCTURED_ID,
        "Phase2 PartG 0x85 Alice(redeem $1k on uncapped sid_uncap)",
        vec![
            (alice_pk, true, false),
            (alice_usdc_pk, false, true),
            (alice_uncap_rec_pk, false, true),
            (alice_nru_pk, false, true),
            (su_pk, false, true),
            (au_pk, false, true),
            (mu_pk, false, true),
            (vu_pk, false, true),
            (mgu_pk, false, true),
            (global_pk, false, true),
            (ins_vault_pk, false, true),
            (CLEARING_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n85_part_g],
    );
    assert_eq!(
        bytemuck::from_bytes::<StructuredNoteSeries>(&store[&to_pk(su_pk)].data)
            .total_shares_minted,
        0
    );
    assert_eq!(read_spl_amount(&store, alice_uncap_rec_pk), 0);
    let alice_nru_final_g =
        *bytemuck::from_bytes::<NoteReceiptAccount>(&store[&to_pk(alice_nru_pk)].data);
    assert_eq!(alice_nru_final_g.shares_active, 0);
    assert_eq!(alice_nru_final_g.bound_pool_id, 0);
    assert_eq!(alice_nru_final_g.bound_pool_flags, 0);

    let post_part_g_total_usdc = read_spl_amount(&store, ins_vault_pk)
        + read_spl_amount(&store, admin_usdc_pk)
        + read_spl_amount(&store, alice_usdc_pk)
        + read_spl_amount(&store, bob_usdc_pk)
        + read_spl_amount(&store, sen_uv_pk)
        + read_spl_amount(&store, v_pk)
        + read_spl_amount(&store, vu_pk);
    assert_eq!(
        post_part_g_total_usdc, initial_total_usdc,
        "Phase2 PartG global SPL USDC conservation drift"
    );
}
