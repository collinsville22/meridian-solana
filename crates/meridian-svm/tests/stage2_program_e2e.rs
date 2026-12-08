//! End-to-End Host SVM Integration Tests for Stage 2 R3.1 Zero-ABI-Break Companion PDAs
//! (`0x0A`, `0x0B`, `0x0C`, `0x15`, `0x25`, `0x35`, `0x4B`, `0x4C`, `0x09` targets `6..=8`,
//! `0x20` & `0x42` `CollateralExt` anti-omission enforcement, and legacy `last_health_slot == 0`
//! backward compatibility).

use meridian_core::{
    encode_instruction_with_opcode,
    error::MeridianError,
    payloads::{
        CloseAccountArgs, CollateralArgs, InitGlobalArgs, InitOrFundVaultArgs, LiquidateArgs,
        ManageMicroSlabArgs, ASSET_USDC, CLOSE_TARGET_COLLATERAL_EXT, CLOSE_TARGET_MARGIN_ACCOUNT,
        CLOSE_TARGET_WITHDRAW_TICKET, MICRO_ACTION_RECLAIM_BOND,
    },
    stage2_clearing::{compute_effective_market_var_cap_micro, DUST_SWEEP_SHARES},
    stage2_payloads::{
        ExecuteSafetyWaterfallArgs, InitOptionSeriesArgs, InitRiskLedgerOrClusterArgs,
        InitTrancheVaultArgs, ManageCollateralExtArgs, ManageTrancheVaultArgs,
        MarkOrExpireOptionSeriesArgs, TradeOrSettleOptionSeriesArgs, COLL_EXT_SUBOP_PLEDGE,
        COLL_EXT_SUBOP_REFRESH_VALUATION, COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION,
        COLL_EXT_SUBOP_UNPLEDGE, OPTION_MARK_EXPIRE_AND_FREEZE, OPTION_MARK_SURFACE,
        OPTION_TRADE_SUBOP_CLOSE_CPI, OPTION_TRADE_SUBOP_OPEN_CPI, RISK_SUBOP_INIT_CLUSTER,
        RISK_SUBOP_INIT_LEDGER, RISK_SUBOP_SYNC_GRADUATION, TRANCHE_SUBOP_DEPOSIT,
        TRANCHE_SUBOP_EXECUTE_WITHDRAW, TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI,
        TRANCHE_SUBOP_PRUNE_STALE_OR_DUST, TRANCHE_SUBOP_REQUEST_WITHDRAW,
        TRANCHE_SUBOP_ROTATE_EPOCH_MINT, TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
        WATERFALL_SUBOP_ABSORB_BAD_DEBT,
        WATERFALL_SUBOP_ROUTE_YIELD, WATERFALL_SUBOP_SETTLE_SENIOR_BASIS,
    },
    stage2_state::{
        AlignedU128, CollateralExt, CorrelationClusterState, MarketRiskLedger, OptionSeriesState,
        TrancheVaultState, WithdrawNoticeTicket, CLUSTER_FLAG_ANOMALY_HALT,
        COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL, COLLATERAL_SOURCE_TRANCHE_VAULT_SPL,
        DISC_STRUCTURED_NOTE_SERIES, MARKET_TIER_BLUE_CHIP, MARKET_TIER_GRADUATED_CAP,
        MARKET_TIER_PERMISSIONLESS_UNGRADUATED, MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        OPTION_STATUS_ACTIVE, OPTION_STYLE_BARRIER_DI_PUT, STRUCTURED_NOTE_SERIES_SIZE,
        STRUCTURED_SERIES_CIRCUIT_BREAKER_OFFSET, STRUCTURED_SERIES_EXPIRY_TS_OFFSET,
        STRUCTURED_SERIES_LAZER_FEED_ID_OFFSET, STRUCTURED_SERIES_LEGS_OFFSET,
        STRUCTURED_SERIES_LEG_COUNT_OFFSET, STRUCTURED_SERIES_LEG_STRIDE,
        STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET, STRUCTURED_SERIES_RECEIPT_MINT_OFFSET,
        STRUCTURED_SERIES_RISK_GROUP_ID_OFFSET, STRUCTURED_SERIES_SERIES_TYPE_OFFSET,
        STRUCTURED_SERIES_STATUS_OFFSET, STRUCTURED_SERIES_TEMPLATE_KIND_OFFSET,
        TICKET_STATUS_PENDING, TICKET_STATUS_SETTLED, TICKET_STATUS_SWEPT_STALE_OR_DUST,
        TRANCHE_MLP, TRANCHE_MTAIL, TRANCHE_MUSD_SENIOR, TRANCHE_SITG,
    },
    state::{
        set_micro_mode, GlobalConfig, MarginAccount, MarketState, OrderbookSlab,
        INSTRUMENT_LINEAR_PERP, MARKET_STATUS_ACTIVE, MICRO_FLAG_BOND_RECLAIMED,
        MICRO_FLAG_ISOLATED, MICRO_GRAD_BOND_LOCK_S, MICRO_GRAD_MIN_CKPTS,
        MICRO_GRAD_MIN_REAL_FEES_MICRO, PAUSE_FLAG_WITHDRAWALS, RESOLUTION_PERPETUAL,
        SENTINEL_SLOT, VAULT_KIND_BACKSTOP_MLP,
    },
    AlignedI128, InstructionOpcode, COLLATERAL_EXT_SIZE, CORRELATION_CLUSTER_SIZE,
    DISC_GLOBAL_CONFIG, DISC_MARGIN_ACCOUNT, DISC_MARKET_STATE, DISC_ORDERBOOK_SLAB,
    GLOBAL_CONFIG_SIZE, LIQUIDITY_VAULT_SIZE, MARGIN_ACCOUNT_SIZE, MARKET_RISK_LEDGER_SIZE,
    MARKET_STATE_SIZE, OPTION_SERIES_SIZE, ORDERBOOK_SLAB_SIZE, SEED_COLLATERAL_EXT,
    SEED_COLLATERAL_VAULT, SEED_CORRELATION_CLUSTER, SEED_GLOBAL_CONFIG, SEED_MARGIN,
    SEED_MARKET_RISK_LEDGER, SEED_MARKET_STATE, SEED_OPTION_SERIES, SEED_SLAB,
    SEED_TRANCHE_QUEUE_ESCROW, SEED_TRANCHE_RECEIPT_MINT, SEED_TRANCHE_TOKEN_VAULT,
    SEED_TRANCHE_VAULT, SEED_VAULT_POOL, SEED_WITHDRAW_TICKET, TRANCHE_VAULT_SIZE,
    WITHDRAW_TICKET_SIZE,
};
use meridian_math::ONE_Q64;
use meridian_svm::{
    cpi::{
        SPL_MINT_DECIMALS_OFFSET, SPL_MINT_INITIALIZED_OFFSET, SPL_MINT_LEN,
        SPL_MINT_SUPPLY_OFFSET, SPL_TOKEN_ACCOUNT_LEN, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    },
    derive_pda,
    ed25519::{
        build_grad_neff_message, write_ed25519_ix_data, write_single_sysvar_instructions,
        ED25519_PROGRAM_ID, PYTH_LAZER_STORAGE_ID, SELF_INSTRUCTION_INDEX, SYSVAR_INSTRUCTIONS_ID,
    },
    loader::pubkey_prefix_u64,
    process_instruction, SvmTestAccount, ID,
};
use pinocchio::program_error::ProgramError;

fn zeroed_pod_struct<T>() -> T {
    // SAFETY: Stage 2 packed arg structs are pure POD byte layouts initialized before field writes.
    unsafe { core::mem::zeroed() }
}

fn make_spl_mint(key: [u8; 32], decimals: u8, mint_auth: [u8; 32], supply: u64) -> SvmTestAccount {
    let acct = SvmTestAccount::new(
        key,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_MINT_LEN,
    );
    let data = acct.data_mut();
    data[0..4].copy_from_slice(&1u32.to_le_bytes());
    data[4..36].copy_from_slice(&mint_auth);
    data[SPL_MINT_SUPPLY_OFFSET..SPL_MINT_SUPPLY_OFFSET + 8].copy_from_slice(&supply.to_le_bytes());
    data[SPL_MINT_DECIMALS_OFFSET] = decimals;
    data[SPL_MINT_INITIALIZED_OFFSET] = 1;
    acct
}

fn make_spl_token_account(
    key: [u8; 32],
    mint: [u8; 32],
    owner: [u8; 32],
    amount: u64,
) -> SvmTestAccount {
    let acct = SvmTestAccount::new(
        key,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let data = acct.data_mut();
    data[0..32].copy_from_slice(&mint);
    data[32..64].copy_from_slice(&owner);
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1;
    acct
}

fn read_spl_balance(acct: &SvmTestAccount) -> u64 {
    u64::from_le_bytes(acct.data()[64..72].try_into().unwrap())
}

fn read_mint_supply(acct: &SvmTestAccount) -> u64 {
    u64::from_le_bytes(
        acct.data()[SPL_MINT_SUPPLY_OFFSET..SPL_MINT_SUPPLY_OFFSET + 8]
            .try_into()
            .unwrap(),
    )
}

fn make_structured_note_series(
    key: [u8; 32],
    mint: [u8; 32],
    nav_per_share_micro: u64,
    status: u8,
) -> SvmTestAccount {
    let acct = SvmTestAccount::new(
        key,
        MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        false,
        false,
        4_000_000,
        STRUCTURED_NOTE_SERIES_SIZE,
    );
    let data = acct.data_mut();
    data[0..8].copy_from_slice(&DISC_STRUCTURED_NOTE_SERIES.to_le_bytes());
    data[STRUCTURED_SERIES_RECEIPT_MINT_OFFSET..STRUCTURED_SERIES_RECEIPT_MINT_OFFSET + 32]
        .copy_from_slice(&mint);
    data[STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET..STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET + 8]
        .copy_from_slice(&nav_per_share_micro.to_le_bytes());
    data[STRUCTURED_SERIES_TEMPLATE_KIND_OFFSET] = 10; // TEMPLATE_ETN
    data[STRUCTURED_SERIES_SERIES_TYPE_OFFSET] = 1; // SERIES_TYPE_OPEN_ENDED_VAULT
    data[STRUCTURED_SERIES_STATUS_OFFSET] = status;
    data[STRUCTURED_SERIES_LEG_COUNT_OFFSET] = 2;
    let leg1_off = STRUCTURED_SERIES_LEGS_OFFSET + STRUCTURED_SERIES_LEG_STRIDE;
    data[leg1_off + 16..leg1_off + 24].copy_from_slice(&100_000_000u64.to_le_bytes()); // initial spot $100
    data[STRUCTURED_SERIES_LAZER_FEED_ID_OFFSET..STRUCTURED_SERIES_LAZER_FEED_ID_OFFSET + 4]
        .copy_from_slice(&6u32.to_le_bytes());
    data[STRUCTURED_SERIES_RISK_GROUP_ID_OFFSET] = 0;
    acct
}

fn init_global_and_perp_market(
    admin_pk: [u8; 32],
    usdc_mint_pk: [u8; 32],
    ins_vault_pk: [u8; 32],
    now_ts: i64,
    market_id: u16,
    perp_mark_micro: u64,
) -> (
    SvmTestAccount,
    SvmTestAccount,
    SvmTestAccount,
    SvmTestAccount,
    SvmTestAccount,
) {
    let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 50_000_000, 0);
    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &ID).unwrap();
    let global_acct =
        SvmTestAccount::new(global_pk, ID, false, true, 5_000_000, GLOBAL_CONFIG_SIZE);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let mut ix_buf = [0u8; 512];
    let n = encode_instruction_with_opcode(
        InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: [5u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: ins_vault_pk,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [200_000_000, 90_000_000_000, 3_500_000_000],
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
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = now_ts;
    assert_eq!(
        global_acct.read_pod::<GlobalConfig>().discriminator,
        DISC_GLOBAL_CONFIG
    );

    let (mkt_pk, mkt_bump) =
        derive_pda(&[SEED_MARKET_STATE, &market_id.to_le_bytes()], &ID).unwrap();
    let (slab_pk, slab_bump) = derive_pda(&[SEED_SLAB, &market_id.to_le_bytes()], &ID).unwrap();
    let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let slab_acct = SvmTestAccount::new(slab_pk, ID, false, true, 20_000_000, ORDERBOOK_SLAB_SIZE);

    {
        let m = mkt_acct.write_pod_mut::<MarketState>();
        m.discriminator = DISC_MARKET_STATE;
        m.market_id = market_id;
        m.bump = mkt_bump;
        m.market_status = MARKET_STATUS_ACTIVE;
        m.instrument_kind = INSTRUMENT_LINEAR_PERP;
        m.resolution_kind = RESOLUTION_PERPETUAL;
        m.risk_group_id = 0;
        m.lot_size_micro_usdc = 1_000_000;
        m.tick_size_micro_usdc = 10_000;
        m.mark_price_q64 = AlignedI128::from_i128((perp_mark_micro as i128) << 64);
        m.index_price_q64 = m.mark_price_q64;
        m.ema_price_300s_q64 = m.mark_price_q64;
        m.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
        m.orderbook_slab = slab_pk;
    }
    {
        let s = slab_acct.write_pod_mut::<OrderbookSlab>();
        s.header.discriminator = DISC_ORDERBOOK_SLAB;
        s.header.market_id = market_id;
        s.header.bump = slab_bump;
        s.header.free_list_head = SENTINEL_SLOT;
    }

    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let mlp_acct = SvmTestAccount::new(mlp_pk, ID, false, true, 3_000_000, LIQUIDITY_VAULT_SIZE);
    let n_vi = encode_instruction_with_opcode(
        InstructionOpcode::InitOrFundLiquidityVault,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: mlp_bump,
            market_id: 0,
            max_single_market_cap_bps: 200,
            max_group_cap_bps: 600,
            max_utilization_bps: 8_000,
            cooldown_seconds: 1,
            deposit_amount_micro_usdc: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            mlp_acct.as_account_info(),
        ],
        &ix_buf[..n_vi],
    )
    .unwrap();

    (admin_acct, global_acct, mkt_acct, slab_acct, mlp_acct)
}

#[allow(clippy::too_many_arguments)]
fn init_tranche_helper(
    admin_acct: &SvmTestAccount,
    global_acct: &SvmTestAccount,
    usdc_mint: &SvmTestAccount,
    tok_prog: &SvmTestAccount,
    sys_prog: &SvmTestAccount,
    kind: u8,
    allow_deposit: u8,
    override_notice_sec: u32,
    override_epoch_sec: u32,
    initial_seed_usdc_micro: u64,
    admin_usdc_ata: Option<&SvmTestAccount>,
    cpi_program: [u8; 32],
    cpi_authority: [u8; 32],
) -> (
    SvmTestAccount,
    SvmTestAccount,
    Option<SvmTestAccount>,
    Option<SvmTestAccount>,
) {
    let (tv_pk, tv_bump) = derive_pda(&[SEED_TRANCHE_VAULT, &[kind]], &ID).unwrap();
    let (uv_pk, uv_bump) = derive_pda(&[SEED_TRANCHE_TOKEN_VAULT, &[kind]], &ID).unwrap();
    let tv_acct = SvmTestAccount::new(tv_pk, ID, false, true, 10_000_000, TRANCHE_VAULT_SIZE);
    let uv_acct = SvmTestAccount::new(
        uv_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );

    let mut args = zeroed_pod_struct::<InitTrancheVaultArgs>();
    args.tranche_kind = kind;
    args.allow_deposit = allow_deposit;
    args.bump = tv_bump;
    args.token_vault_bump = uv_bump;
    args.override_notice_sec = override_notice_sec;
    args.override_epoch_sec = override_epoch_sec;
    args.initial_seed_usdc_micro = initial_seed_usdc_micro;
    args.authorized_cpi_program = cpi_program;
    args.authorized_cpi_authority = cpi_authority;

    let mut ix_buf = [0u8; 512];
    if kind == TRANCHE_SITG {
        let n =
            encode_instruction_with_opcode(InstructionOpcode::InitTrancheVault, &args, &mut ix_buf)
                .unwrap();
        let mut accts = vec![
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            tv_acct.as_account_info(),
            usdc_mint.as_account_info(),
            uv_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ];
        if let Some(a_usdc) = admin_usdc_ata {
            accts.push(a_usdc.as_account_info());
        }
        process_instruction(&ID, &accts, &ix_buf[..n]).unwrap();
        (tv_acct, uv_acct, None, None)
    } else {
        let (rm_pk, rm_bump) = derive_pda(&[SEED_TRANCHE_RECEIPT_MINT, &[kind]], &ID).unwrap();
        let (qe_pk, qe_bump) = derive_pda(&[SEED_TRANCHE_QUEUE_ESCROW, &[kind]], &ID).unwrap();
        let rm_acct = SvmTestAccount::new(
            rm_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_000_000,
            SPL_MINT_LEN,
        );
        let qe_acct = SvmTestAccount::new(
            qe_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        args.receipt_mint_bump = rm_bump;
        args.queue_escrow_bump = qe_bump;
        let n =
            encode_instruction_with_opcode(InstructionOpcode::InitTrancheVault, &args, &mut ix_buf)
                .unwrap();
        let mut accts = vec![
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            tv_acct.as_account_info(),
            usdc_mint.as_account_info(),
            uv_acct.as_account_info(),
            rm_acct.as_account_info(),
            qe_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ];
        let admin_rec_acct = if initial_seed_usdc_micro > 0 {
            let mut rec_pk = [0xD0u8; 32];
            rec_pk[31] = kind;
            rec_pk[30] = admin_acct.key()[0];
            Some(make_spl_token_account(rec_pk, rm_pk, admin_acct.key(), 0))
        } else {
            None
        };
        if let Some(a_usdc) = admin_usdc_ata {
            accts.push(a_usdc.as_account_info());
        }
        if let Some(a_rec) = admin_rec_acct.as_ref() {
            accts.push(a_rec.as_account_info());
        }
        process_instruction(&ID, &accts, &ix_buf[..n]).unwrap();
        (tv_acct, uv_acct, Some(rm_acct), Some(qe_acct))
    }
}

#[test]
fn test_stage2_option_series_svi_barrier_cpi_and_close() {
    let admin_pk = [0x01u8; 32];
    let cpi_auth_pk = [0x12u8; 32];
    let stranger_pk = [0x99u8; 32];
    let usdc_mint_pk = [0x04u8; 32];
    let ins_vault_pk = [0x07u8; 32];
    let now_ts = 1_760_000_000i64;
    let market_id = 1u16;

    let (admin_acct, global_acct, mkt_acct, _slab, _mlp) = init_global_and_perp_market(
        admin_pk,
        usdc_mint_pk,
        ins_vault_pk,
        now_ts,
        market_id,
        100_000_000,
    );
    let cpi_auth_acct = SvmTestAccount::new(cpi_auth_pk, [0u8; 32], true, true, 10_000_000, 0);
    let stranger_acct = SvmTestAccount::new(stranger_pk, [0u8; 32], true, true, 10_000_000, 0);
    #[allow(unused_variables)]
    let recip_acct = SvmTestAccount::new([0xEEu8; 32], [0u8; 32], false, true, 1_000, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let cluster_id = 10u64;
    let (cluster_pk, cluster_bump) =
        derive_pda(&[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()], &ID).unwrap();
    let (ledger_pk, ledger_bump) = derive_pda(
        &[SEED_MARKET_RISK_LEDGER, &(market_id as u64).to_le_bytes()],
        &ID,
    )
    .unwrap();
    let cluster_acct = SvmTestAccount::new(
        cluster_pk,
        ID,
        false,
        true,
        2_000_000,
        CORRELATION_CLUSTER_SIZE,
    );
    let ledger_acct = SvmTestAccount::new(
        ledger_pk,
        ID,
        false,
        true,
        2_000_000,
        MARKET_RISK_LEDGER_SIZE,
    );

    let mut ix_buf = [0u8; 1024];

    // 0x0C: Init CorrelationClusterState + MarketRiskLedger
    let mut c_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    c_args.sub_op = RISK_SUBOP_INIT_CLUSTER;
    c_args.cluster_id = cluster_id;
    c_args.max_cluster_oi_micro = 250_000_000_000;
    c_args.bump = cluster_bump;
    c_args.endogenous_group_iv_bps = 6_500;
    let n_c = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &c_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_c],
    )
    .unwrap();

    let mut l_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    l_args.sub_op = RISK_SUBOP_INIT_LEDGER;
    l_args.market_id = market_id as u64;
    l_args.cluster_id = cluster_id;
    l_args.d_eff_micro = 25_000_000_000_000;
    l_args.market_tier = MARKET_TIER_BLUE_CHIP;
    l_args.bump = ledger_bump;
    let n_l = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &l_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mkt_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_l],
    )
    .unwrap();
    assert_eq!(
        cluster_acct
            .read_pod::<CorrelationClusterState>()
            .active_market_count,
        1
    );

    // 0x0A: InitOptionSeries (Barrier Down-and-In Put: K=$100, B=$85)
    let series_id = 42u64;
    let expiry_ts = now_ts + 7_200;
    let (series_pk, series_bump) =
        derive_pda(&[SEED_OPTION_SERIES, &series_id.to_le_bytes()], &ID).unwrap();
    let series_acct =
        SvmTestAccount::new(series_pk, ID, false, true, 8_900_000, OPTION_SERIES_SIZE);

    let mut os_args = zeroed_pod_struct::<InitOptionSeriesArgs>();
    os_args.series_id = series_id;
    os_args.underlying_market_id = market_id as u64;
    os_args.cluster_id = cluster_id;
    os_args.expiry_ts_s = expiry_ts;
    os_args.notional_unit_micro = 1_000_000;
    os_args.max_series_oi_micro = 300_000_000_000;
    os_args.authorized_cpi_program = MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES;
    os_args.authorized_cpi_authority = cpi_auth_pk;
    os_args.spot_ref_q64 = 100 * ONE_Q64;
    os_args.strike_q64 = 100 * ONE_Q64;
    os_args.barrier_q64 = 85 * ONE_Q64;
    os_args.r_q64 = ONE_Q64 / 20;
    os_args.q_q64 = 0;
    os_args.dt_obs_q64 = ONE_Q64 / 8760;
    os_args.svi_a_q64 = ONE_Q64 / 25;
    os_args.svi_b_q64 = ONE_Q64 / 20;
    os_args.svi_rho_q64 = -ONE_Q64 / 4;
    os_args.svi_m_q64 = 0;
    os_args.svi_sigma_q64 = ONE_Q64 / 5;
    os_args.option_style = OPTION_STYLE_BARRIER_DI_PUT;
    os_args.is_call = 0;
    os_args.bump = series_bump;

    let n_os =
        encode_instruction_with_opcode(InstructionOpcode::InitOptionSeries, &os_args, &mut ix_buf)
            .unwrap();

    // Stranger AND non-admin claiming authorized_cpi_program = MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES
    // MUST BOTH fail UnauthorizedCaller (`Test 4`)!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                stranger_acct.as_account_info(),
                series_acct.as_account_info(),
                mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_os],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_acct.as_account_info(),
                mkt_acct.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_os],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // Admin authority CAN init OptionSeries and whitelist Structured CPI authority
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            series_acct.as_account_info(),
            mkt_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_os],
    )
    .unwrap();
    let s_init = series_acct.read_pod::<OptionSeriesState>();
    assert!(s_init.barrier_di_put_mark_micro > 0);
    #[cfg(not(feature = "mainnet-strict"))]
    assert_eq!(s_init.barrier_breached, 0);

    // 0x15: Wrong sysvar account must reject InvalidEd25519Attestation; pre-expiry freeze must reject OptionSeriesNotExpired
    let mut bad_mark = zeroed_pod_struct::<MarkOrExpireOptionSeriesArgs>();
    bad_mark.action = OPTION_MARK_SURFACE;
    let n_bm = encode_instruction_with_opcode(
        InstructionOpcode::MarkOrExpireOptionSeries,
        &bad_mark,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_acct.as_account_info(),
                stranger_acct.as_account_info(),
                mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_bm],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    let mut early_exp = zeroed_pod_struct::<MarkOrExpireOptionSeriesArgs>();
    early_exp.action = OPTION_MARK_EXPIRE_AND_FREEZE;
    early_exp.lazer_spot_q64_override = 80 * ONE_Q64;
    let n_ee = encode_instruction_with_opcode(
        InstructionOpcode::MarkOrExpireOptionSeries,
        &early_exp,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_acct.as_account_info(),
            ],
            &ix_buf[..n_ee],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::OptionSeriesNotExpired as u32)
    );

    // 0x4C: Unauthorized caller rejected; authorized CPI opens/closes OI & enforces cluster cap (`$250k`)
    let mut open_args = zeroed_pod_struct::<TradeOrSettleOptionSeriesArgs>();
    open_args.sub_op = OPTION_TRADE_SUBOP_OPEN_CPI;
    open_args.is_long = 1;
    open_args.notional_delta_micro = 150_000_000_000;
    let mut op_buf = [0u8; 128];
    let n_op = encode_instruction_with_opcode(
        InstructionOpcode::TradeOrSettleOptionSeries,
        &open_args,
        &mut op_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                stranger_acct.as_account_info(),
                series_acct.as_account_info(),
                ledger_acct.as_account_info(),
                cluster_acct.as_account_info(),
            ],
            &op_buf[..n_op],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            cpi_auth_acct.as_account_info(),
            series_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
        ],
        &op_buf[..n_op],
    )
    .unwrap();
    assert_eq!(
        series_acct.read_pod::<OptionSeriesState>().status,
        OPTION_STATUS_ACTIVE
    );
    assert_eq!(
        series_acct.read_pod::<OptionSeriesState>().oi_long_micro,
        150_000_000_000
    );

    // Second open pushing cluster OI to 300B (> 250B cluster cap) must fail ClusterOiCapExceeded
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_acct.as_account_info(),
                ledger_acct.as_account_info(),
                cluster_acct.as_account_info(),
            ],
            &op_buf[..n_op],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::ClusterOiCapExceeded as u32)
    );

    // Close 50B partial OI
    let mut cl_args = zeroed_pod_struct::<TradeOrSettleOptionSeriesArgs>();
    cl_args.sub_op = OPTION_TRADE_SUBOP_CLOSE_CPI;
    cl_args.is_long = 1;
    cl_args.notional_delta_micro = 50_000_000_000;
    let n_cl_oi = encode_instruction_with_opcode(
        InstructionOpcode::TradeOrSettleOptionSeries,
        &cl_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            cpi_auth_acct.as_account_info(),
            series_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
        ],
        &ix_buf[..n_cl_oi],
    )
    .unwrap();
    assert_eq!(
        series_acct.read_pod::<OptionSeriesState>().oi_long_micro,
        100_000_000_000
    );

    // 0x15 SVI mark below barrier ($82 < $85) + Expiry payoff freeze ($75 -> $25 intrinsic) + 0x4C Settle + 0x09 target 6
    #[cfg(not(feature = "mainnet-strict"))]
    {
        use meridian_core::payloads::CLOSE_TARGET_OPTION_SERIES;
        use meridian_core::stage2_payloads::{
            OPTION_MARK_UPDATE_SVI, OPTION_TRADE_SUBOP_SETTLE_SERIES,
        };
        use meridian_core::stage2_state::{
            OPTION_FLAG_SETTLE_FROZEN, OPTION_STATUS_EXPIRED_MARKED, OPTION_STATUS_SETTLED,
        };

        let mut mark_breach = zeroed_pod_struct::<MarkOrExpireOptionSeriesArgs>();
        mark_breach.action = OPTION_MARK_UPDATE_SVI;
        mark_breach.lazer_spot_q64_override = 82 * ONE_Q64;
        mark_breach.svi_a_q64 = ONE_Q64 / 20;
        mark_breach.svi_b_q64 = ONE_Q64 / 15;
        mark_breach.svi_rho_q64 = -ONE_Q64 / 3;
        mark_breach.svi_m_q64 = 0;
        mark_breach.svi_sigma_q64 = ONE_Q64 / 4;
        mark_breach.r_q64 = ONE_Q64 / 20;
        mark_breach.q_q64 = 0;
        mark_breach.dt_obs_q64 = ONE_Q64 / 8760;
        let n_mb = encode_instruction_with_opcode(
            InstructionOpcode::MarkOrExpireOptionSeries,
            &mark_breach,
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_acct.as_account_info(),
            ],
            &ix_buf[..n_mb],
        )
        .unwrap();
        assert_ne!(
            series_acct.read_pod::<OptionSeriesState>().barrier_breached,
            0
        );

        // Advance time past expiry and freeze at S = $75 (K - S = $25)
        global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = expiry_ts + 10;
        let mut exp_args = zeroed_pod_struct::<MarkOrExpireOptionSeriesArgs>();
        exp_args.action = OPTION_MARK_EXPIRE_AND_FREEZE;
        exp_args.lazer_spot_q64_override = 75 * ONE_Q64;
        let n_ex = encode_instruction_with_opcode(
            InstructionOpcode::MarkOrExpireOptionSeries,
            &exp_args,
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_acct.as_account_info(),
            ],
            &ix_buf[..n_ex],
        )
        .unwrap();
        let s_exp = series_acct.read_pod::<OptionSeriesState>();
        assert_eq!(s_exp.status, OPTION_STATUS_EXPIRED_MARKED);
        assert_ne!(s_exp.flags & OPTION_FLAG_SETTLE_FROZEN, 0);
        assert_eq!(s_exp.settlement_payout_barrier_put_micro, 25_000_000);

        // 0x4C Open after expiry must fail OptionSeriesExpired
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    global_acct.as_account_info(),
                    cpi_auth_acct.as_account_info(),
                    series_acct.as_account_info(),
                    ledger_acct.as_account_info(),
                    cluster_acct.as_account_info(),
                ],
                &op_buf[..n_op],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::OptionSeriesExpired as u32)
        );

        // 0x09 CloseAccountRent target 6 BEFORE settle must fail
        let mut cl6_buf = [0u8; 64];
        let n_cl6 = encode_instruction_with_opcode(
            InstructionOpcode::CloseAccountRent,
            &CloseAccountArgs {
                target_kind: CLOSE_TARGET_OPTION_SERIES,
                outcome_idx: 0,
                market_id: 0,
                event_id: 0,
            },
            &mut cl6_buf,
        )
        .unwrap();
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    cpi_auth_acct.as_account_info(),
                    recip_acct.as_account_info(),
                    series_acct.as_account_info(),
                ],
                &cl6_buf[..n_cl6],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::OptionSeriesNotExpired as u32)
        );

        // 0x4C SettleSeries clears remaining OI & sets status = SETTLED
        let mut st_args = zeroed_pod_struct::<TradeOrSettleOptionSeriesArgs>();
        st_args.sub_op = OPTION_TRADE_SUBOP_SETTLE_SERIES;
        let n_st = encode_instruction_with_opcode(
            InstructionOpcode::TradeOrSettleOptionSeries,
            &st_args,
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_acct.as_account_info(),
                ledger_acct.as_account_info(),
                cluster_acct.as_account_info(),
            ],
            &ix_buf[..n_st],
        )
        .unwrap();
        assert_eq!(
            series_acct.read_pod::<OptionSeriesState>().status,
            OPTION_STATUS_SETTLED
        );
        assert_eq!(
            cluster_acct
                .read_pod::<CorrelationClusterState>()
                .cluster_oi_notional_micro,
            0
        );

        // 0x09 target 6 reclaims 100% of rent
        let pre_r = recip_acct.lamports();
        process_instruction(
            &ID,
            &[
                cpi_auth_acct.as_account_info(),
                recip_acct.as_account_info(),
                series_acct.as_account_info(),
                global_acct.as_account_info(),
            ],
            &cl6_buf[..n_cl6],
        )
        .unwrap();
        assert_eq!(recip_acct.lamports() - pre_r, 8_900_000);
        assert_eq!(series_acct.lamports(), 0);
    }
}

#[test]
fn test_stage2_tranche_vault_erc4626_queue_covenant_and_close() {
    let admin_pk = [0x01u8; 32];
    let user_pk = [0x02u8; 32];
    let usdc_mint_pk = [0x04u8; 32];
    let ins_vault_pk = [0x07u8; 32];
    let now_ts = 1_760_100_000i64;

    let (admin_acct, global_acct, _mkt, _slab, _mlp) =
        init_global_and_perp_market(admin_pk, usdc_mint_pk, ins_vault_pk, now_ts, 1, 100_000_000);
    let user_acct = SvmTestAccount::new(user_pk, [0u8; 32], true, true, 50_000_000, 0);
    #[allow(unused_variables)]
    let recip_acct = SvmTestAccount::new([0xEEu8; 32], [0u8; 32], false, true, 1_000, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 1_000_000_000_000);
    let admin_usdc = make_spl_token_account([0x21u8; 32], usdc_mint_pk, admin_pk, 50_000_000_000);
    let user_usdc = make_spl_token_account([0x22u8; 32], usdc_mint_pk, user_pk, 50_000_000_000);

    // 0x0B: Init all 4 canonical tranches (`SITG`, `mTAIL`, `mLP`, `mUSD-Senior`)
    let (sitg_tv, _sitg_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_SITG,
        0,
        0,
        0,
        5_000_000_000, // $5,000 seed
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (tail_tv, _tail_uv, _tail_rm, _tail_qe) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MTAIL,
        1,
        0,
        0,
        2_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (mlp_tv, mlp_uv, mlp_rm_opt, mlp_qe_opt) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MLP,
        1,
        3600,
        3600,
        10_000_000_000, // $10,000 seed
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let mlp_rm = mlp_rm_opt.unwrap();
    let mlp_qe = mlp_qe_opt.unwrap();
    let (senior_tv, _sen_uv, _sen_rm, _sen_qe) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        5_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    assert_eq!(sitg_tv.read_pod::<TrancheVaultState>().allow_deposit, 0);
    assert_eq!(
        tail_tv.read_pod::<TrancheVaultState>().tranche_kind,
        TRANCHE_MTAIL
    );
    assert_eq!(
        senior_tv.read_pod::<TrancheVaultState>().tranche_kind,
        TRANCHE_MUSD_SENIOR
    );
    assert_eq!(read_spl_balance(&mlp_uv), 10_000_000_000);

    let mlp_rm_pk = *mlp_rm.as_account_info().key();
    let user_mlp_rec = make_spl_token_account([0x23u8; 32], mlp_rm_pk, user_pk, 0);
    let mut ix_buf = [0u8; 512];

    // Boost mLP unrealized_pnl_inv_micro (+$5,000) to verify deposit sandwich protection!
    mlp_tv
        .write_pod_mut::<TrancheVaultState>()
        .unrealized_pnl_inv_micro = 5_000_000_000;

    // 0x35 Deposit below $10 minimum must fail DepositBelowMinimum
    let mut small_dep = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    small_dep.sub_op = TRANCHE_SUBOP_DEPOSIT;
    small_dep.tranche_kind = TRANCHE_MLP;
    small_dep.amount_or_shares = 5_000_000;
    let n_sd = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &small_dep,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                user_acct.as_account_info(),
                mlp_tv.as_account_info(),
                user_usdc.as_account_info(),
                mlp_uv.as_account_info(),
                mlp_rm.as_account_info(),
                user_mlp_rec.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_sd],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DepositBelowMinimum as u32)
    );

    // 0x35 Deposit $1,500 USDC into mLP: deposit_nav = $15,000 -> minted shares strictly < 1,500_000_000!
    let mut dep = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep.tranche_kind = TRANCHE_MLP;
    dep.amount_or_shares = 1_500_000_000;
    dep.min_shares_or_assets_out = 900_000_000;
    let n_dep =
        encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &dep, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            user_acct.as_account_info(),
            mlp_tv.as_account_info(),
            user_usdc.as_account_info(),
            mlp_uv.as_account_info(),
            mlp_rm.as_account_info(),
            user_mlp_rec.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_dep],
    )
    .unwrap();
    let user_shares = read_spl_balance(&user_mlp_rec);
    assert!(user_shares > 999_000_000 && user_shares < 1_000_100_000);
    assert_eq!(read_mint_supply(&mlp_rm), 10_000_000_000 + user_shares);
    assert_eq!(read_spl_balance(&mlp_uv), 11_500_000_000);
    mlp_tv
        .write_pod_mut::<TrancheVaultState>()
        .unrealized_pnl_inv_micro = 0;

    // 0x35 Senior -> mLP <= 85% cancelable CLOB cash covenant check
    let mut clob_cash = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    clob_cash.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    clob_cash.tranche_kind = TRANCHE_MLP;
    clob_cash.ticket_id = 2;
    clob_cash.amount_or_shares = 1_000_000_000; // $1,000 instant cancelable CLOB cash
    let n_cc = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &clob_cash,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mlp_tv.as_account_info(),
        ],
        &ix_buf[..n_cc],
    )
    .unwrap();

    let mut bad_loan = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    bad_loan.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    bad_loan.tranche_kind = TRANCHE_MUSD_SENIOR;
    bad_loan.ticket_id = 3;
    bad_loan.amount_or_shares = 661_000_000; // > 13.2% of $5k ($660) -> MUST FAIL!
    let n_bl = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &bad_loan,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                senior_tv.as_account_info(),
                mlp_tv.as_account_info(),
            ],
            &ix_buf[..n_bl],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::SeniorCovenantBreached as u32)
    );

    bad_loan.amount_or_shares = 660_000_000; // == 13.2% ($660 <= 85% * $1,000 CLOB cash) -> SUCCEEDS!
    let n_gl = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &bad_loan,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            senior_tv.as_account_info(),
            mlp_tv.as_account_info(),
        ],
        &ix_buf[..n_gl],
    )
    .unwrap();
    assert_eq!(
        senior_tv
            .read_pod::<TrancheVaultState>()
            .senior_loan_to_mlp_micro,
        660_000_000
    );

    // 0x35 RequestWithdraw Ticket #0 (splits user shares into Ticket #0 & Ticket #1)
    let mlp_pk = *mlp_tv.as_account_info().key();
    let tid0 = 1u64;
    let (t0_pk, t0_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &mlp_pk, &user_pk, &tid0.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let t0_acct = SvmTestAccount::new(t0_pk, ID, false, true, 2_000_000, WITHDRAW_TICKET_SIZE);
    let t0_shares = user_shares / 2;

    let mut rw0 = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw0.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw0.tranche_kind = TRANCHE_MLP;
    rw0.ticket_id = tid0;
    rw0.amount_or_shares = t0_shares;
    rw0.bump = t0_bump;
    let n_rw0 =
        encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &rw0, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            user_acct.as_account_info(),
            mlp_tv.as_account_info(),
            t0_acct.as_account_info(),
            user_mlp_rec.as_account_info(),
            mlp_qe.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_rw0],
    )
    .unwrap();
    assert_eq!(
        t0_acct.read_pod::<WithdrawNoticeTicket>().status,
        TICKET_STATUS_PENDING
    );
    assert_eq!(read_spl_balance(&mlp_qe), t0_shares);

    // Execute BEFORE notice period fails WithdrawNoticeNotMatured
    let mut ew0 = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    ew0.sub_op = TRANCHE_SUBOP_EXECUTE_WITHDRAW;
    ew0.tranche_kind = TRANCHE_MLP;
    let mut ew0_buf = [0u8; 128];
    let n_ew0 =
        encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &ew0, &mut ew0_buf)
            .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                user_acct.as_account_info(),
                mlp_tv.as_account_info(),
                t0_acct.as_account_info(),
                mlp_qe.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_uv.as_account_info(),
                user_usdc.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ew0_buf[..n_ew0],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::WithdrawNoticeNotMatured as u32)
    );

    // Elevate IV (> 120% = 13_000 bps) -> gate halving + exit haircut + settle!
    let mut iv_args = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    iv_args.sub_op = TRANCHE_SUBOP_UPDATE_GATE_AND_IV;
    iv_args.tranche_kind = TRANCHE_MLP;
    iv_args.extra_u64 = 13_000;
    let n_iv = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &iv_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mlp_tv.as_account_info(),
        ],
        &ix_buf[..n_iv],
    )
    .unwrap();

    // Advance time past notice period: non-owner cannot execute withdraw (UnauthorizedCaller)!
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = now_ts + 4_000;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(), // non-owner signer!
                mlp_tv.as_account_info(),
                t0_acct.as_account_info(),
                mlp_qe.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_uv.as_account_info(),
                user_usdc.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ew0_buf[..n_ew0],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    let pre_u_usdc = read_spl_balance(&user_usdc);
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            user_acct.as_account_info(),
            mlp_tv.as_account_info(),
            t0_acct.as_account_info(),
            mlp_qe.as_account_info(),
            mlp_rm.as_account_info(),
            mlp_uv.as_account_info(),
            user_usdc.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ew0_buf[..n_ew0],
    )
    .unwrap();
    assert!(read_spl_balance(&user_usdc) > pre_u_usdc);
    assert!(read_spl_balance(&mlp_qe) < t0_shares);

    // Finish settling remaining shares on Ticket #0 across epochs
    let mut iv_norm = iv_args;
    iv_norm.extra_u64 = 3_000;
    let n_iv2 = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &iv_norm,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mlp_tv.as_account_info(),
        ],
        &ix_buf[..n_iv2],
    )
    .unwrap();
    for step in 1..=8 {
        if t0_acct.read_pod::<WithdrawNoticeTicket>().status != TICKET_STATUS_PENDING {
            break;
        }
        global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = now_ts + 4_000 + step * 3_700;
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                user_acct.as_account_info(),
                mlp_tv.as_account_info(),
                t0_acct.as_account_info(),
                mlp_qe.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_uv.as_account_info(),
                user_usdc.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ew0_buf[..n_ew0],
        )
        .unwrap();
    }
    assert_eq!(
        t0_acct.read_pod::<WithdrawNoticeTicket>().status,
        TICKET_STATUS_SETTLED
    );

    // Ticket #1 stale-epoch prune test + 0x09 target 7 close rent
    let tid1 = 2u64;
    let (t1_pk, t1_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &mlp_pk, &user_pk, &tid1.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let t1_acct = SvmTestAccount::new(t1_pk, ID, false, true, 2_000_000, WITHDRAW_TICKET_SIZE);
    let rem_shares = read_spl_balance(&user_mlp_rec);
    let mut rw1 = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw1.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw1.tranche_kind = TRANCHE_MLP;
    rw1.ticket_id = tid1;
    rw1.amount_or_shares = rem_shares;
    rw1.bump = t1_bump;
    let n_rw1 =
        encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &rw1, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            user_acct.as_account_info(),
            mlp_tv.as_account_info(),
            t1_acct.as_account_info(),
            user_mlp_rec.as_account_info(),
            mlp_qe.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_rw1],
    )
    .unwrap();

    // Close target 7 while Ticket #1 PENDING must fail WithdrawNoticeNotMatured
    let mut cl7_buf = [0u8; 64];
    let n_cl7 = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_WITHDRAW_TICKET,
            outcome_idx: 0,
            market_id: 0,
            event_id: 0,
        },
        &mut cl7_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                user_acct.as_account_info(),
                recip_acct.as_account_info(),
                t1_acct.as_account_info(),
            ],
            &cl7_buf[..n_cl7],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::WithdrawNoticeNotMatured as u32)
    );

    // Wipe/bump share_epoch -> permissionless PruneStaleOrDust zeroes ticket & burns stale escrow!
    mlp_tv.write_pod_mut::<TrancheVaultState>().share_epoch += 1;
    let mut pr1 = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    pr1.sub_op = TRANCHE_SUBOP_PRUNE_STALE_OR_DUST;
    pr1.tranche_kind = TRANCHE_MLP;
    let n_pr1 =
        encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &pr1, &mut ix_buf)
            .unwrap();
    let usdc_before_prune = read_spl_balance(&mlp_uv);
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mlp_tv.as_account_info(),
            t1_acct.as_account_info(),
            mlp_qe.as_account_info(),
            mlp_rm.as_account_info(),
            mlp_uv.as_account_info(),
            user_usdc.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_pr1],
    )
    .unwrap();
    assert_eq!(
        t1_acct.read_pod::<WithdrawNoticeTicket>().status,
        TICKET_STATUS_SWEPT_STALE_OR_DUST
    );
    assert_eq!(read_spl_balance(&mlp_uv), usdc_before_prune);
    assert_eq!(read_spl_balance(&mlp_qe), 0);

    // Now 0x09 target 7 reclaims Ticket #0 and Ticket #1 rent!
    let pre_recip = recip_acct.lamports();
    for t in [&t0_acct, &t1_acct] {
        process_instruction(
            &ID,
            &[
                user_acct.as_account_info(),
                recip_acct.as_account_info(),
                t.as_account_info(),
            ],
            &cl7_buf[..n_cl7],
        )
        .unwrap();
    }
    assert_eq!(recip_acct.lamports() - pre_recip, 4_000_000);
}

#[test]
fn test_stage2_risk_waterfall_exp3_exp5_anomaly_and_basis() {
    let admin_pk = [0x01u8; 32];
    let usdc_mint_pk = [0x04u8; 32];
    let ins_vault_pk = [0x07u8; 32];
    let now_ts = 1_760_200_000i64;

    let (admin_acct, global_acct, mkt1_acct, _slab1, _mlp1) =
        init_global_and_perp_market(admin_pk, usdc_mint_pk, ins_vault_pk, now_ts, 1, 100_000_000);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 5_000_000_000_000);
    let ins_vault = make_spl_token_account(
        ins_vault_pk,
        usdc_mint_pk,
        *global_acct.as_account_info().key(),
        0,
    );
    let admin_usdc = make_spl_token_account([0x31u8; 32], usdc_mint_pk, admin_pk, 500_000_000_000);

    let (sitg_tv, sitg_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_SITG,
        0,
        0,
        0,
        10_000_000_000, // $10k SITG ($3k ring-fenced basis reserve)
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (tail_tv, tail_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MTAIL,
        1,
        0,
        0,
        20_000_000_000, // $20k mTAIL
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (mlp_tv, mlp_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MLP,
        1,
        0,
        0,
        100_000_000_000, // $100k mLP
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (senior_tv, senior_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        50_000_000_000, // $50k mUSD-Senior (`exp5` invariant: MUST remain untouched by Perp bad debt!)
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );

    let cluster_id = 7u64;
    let (cluster_pk, cluster_bump) =
        derive_pda(&[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()], &ID).unwrap();
    let cluster_acct = SvmTestAccount::new(
        cluster_pk,
        ID,
        false,
        true,
        2_000_000,
        CORRELATION_CLUSTER_SIZE,
    );
    let mut ix_buf = [0u8; 512];

    let mut c_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    c_args.sub_op = RISK_SUBOP_INIT_CLUSTER;
    c_args.cluster_id = cluster_id;
    c_args.bump = cluster_bump;
    let n_c = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &c_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_c],
    )
    .unwrap();

    let (ledger_pk, ledger_bump) =
        derive_pda(&[SEED_MARKET_RISK_LEDGER, &1u64.to_le_bytes()], &ID).unwrap();
    let ledger_acct = SvmTestAccount::new(
        ledger_pk,
        ID,
        false,
        true,
        2_000_000,
        MARKET_RISK_LEDGER_SIZE,
    );
    let mut l_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    l_args.sub_op = RISK_SUBOP_INIT_LEDGER;
    l_args.market_id = 1;
    l_args.cluster_id = cluster_id;
    l_args.market_tier = MARKET_TIER_PERMISSIONLESS_UNGRADUATED;
    l_args.d_eff_micro = 1_000_000_000_000;
    l_args.bump = ledger_bump;
    let n_l = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &l_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mkt1_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_l],
    )
    .unwrap();

    // 0x25: Ungraduated market (`tier = 0`) -> 100% ADL, zero vault drain!
    let mut bd_args = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd_args.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd_args.market_id = 1;
    bd_args.cluster_id = cluster_id;
    bd_args.amount_micro = 2_000_000_000;
    let n_bd = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
        ],
        &ix_buf[..n_bd],
    )
    .unwrap();
    assert_eq!(
        sitg_tv
            .read_pod::<TrancheVaultState>()
            .realized_equity_micro,
        10_000_000_000
    );
    assert_eq!(
        mlp_tv.read_pod::<TrancheVaultState>().realized_equity_micro,
        100_000_000_000
    );

    // 0x0C SyncGraduation -> Graduated (`tier = 1`, F_burned = $5k, B_active = $5k => cap = $8k)
    let mut sg = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    sg.sub_op = RISK_SUBOP_SYNC_GRADUATION;
    sg.market_id = 1;
    sg.market_tier = MARKET_TIER_GRADUATED_CAP;
    sg.grad_burned_fees_delta_micro = 5_000_000_000;
    sg.grad_active_bond_micro = 5_000_000_000;
    let n_sg = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &sg,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_acct.as_account_info(),
        ],
        &ix_buf[..n_sg],
    )
    .unwrap();

    // Bad debt $12k on graduated market capped by Blueprint §4.2 single-mkt limits
    // (SITG 10%=$1k, mTAIL 2.5%=$500, mLP 2.0%=$2k => $3.5k absorbed with physical SPL USDC transfer, ADL $8.5k)
    bd_args.amount_micro = 12_000_000_000;
    let n_bd2 = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            mkt1_acct.as_account_info(),
            sitg_uv.as_account_info(),
            tail_uv.as_account_info(),
            mlp_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_bd2],
    )
    .unwrap();
    assert_eq!(
        sitg_tv
            .read_pod::<TrancheVaultState>()
            .realized_equity_micro,
        9_000_000_000
    );
    assert_eq!(
        tail_tv
            .read_pod::<TrancheVaultState>()
            .realized_equity_micro,
        19_500_000_000
    );
    assert_eq!(
        mlp_tv.read_pod::<TrancheVaultState>().realized_equity_micro,
        98_000_000_000
    );
    assert_eq!(read_spl_balance(&sitg_uv), 9_000_000_000);
    assert_eq!(read_spl_balance(&tail_uv), 19_500_000_000);
    assert_eq!(read_spl_balance(&mlp_uv), 98_000_000_000);
    assert_eq!(read_spl_balance(&ins_vault), 3_500_000_000);

    // Upgrade to BLUE_CHIP (`d_eff = $20M`) & test > 0.08 * D_eff ($1.6M) anomaly fast-path -> ADL
    sg.market_tier = MARKET_TIER_BLUE_CHIP;
    sg.d_eff_micro = 20_000_000_000_000; // $20M D_eff -> 8% = $1.6M
    let n_sg2 = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &sg,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_acct.as_account_info(),
        ],
        &ix_buf[..n_sg2],
    )
    .unwrap();

    // Single loss $2M > $1.6M (0.08 * D_eff) -> trips anomaly fast-path straight to ADL (zero vault drain)!
    bd_args.amount_micro = 2_000_000_000_000;
    let n_bd3 = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
        ],
        &ix_buf[..n_bd3],
    )
    .unwrap();
    assert_eq!(
        sitg_tv
            .read_pod::<TrancheVaultState>()
            .realized_equity_micro,
        9_000_000_000
    );
    assert_eq!(
        tail_tv
            .read_pod::<TrancheVaultState>()
            .realized_equity_micro,
        19_500_000_000
    );
    assert_ne!(
        cluster_acct.read_pod::<CorrelationClusterState>().flags & CLUSTER_FLAG_ANOMALY_HALT,
        0
    );
    assert_eq!(
        ledger_acct
            .read_pod::<MarketRiskLedger>()
            .in_anomaly_cooldown,
        1
    );
    // `exp5`: mUSD-Senior realized equity is 100% exempt from Perp bad debt!
    assert_eq!(
        senior_tv
            .read_pod::<TrancheVaultState>()
            .realized_equity_micro,
        50_000_000_000
    );

    // 0x25 WATERFALL_SUBOP_ROUTE_YIELD replenishes SITG ($5k + $1k basis reserve) -> SettleSeniorBasisShock transfers USDC to Senior!
    let mut ry = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    ry.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
    ry.amount_micro = 5_000_000_000;
    let n_ry =
        encode_instruction_with_opcode(InstructionOpcode::ExecuteSafetyWaterfall, &ry, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            admin_usdc.as_account_info(),
            sitg_uv.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_ry],
    )
    .unwrap();
    sitg_tv
        .write_pod_mut::<TrancheVaultState>()
        .sitg_basis_reserve_micro = 1_500_000_000;
    let sitg_usdc_pre = read_spl_balance(&sitg_uv);
    let sen_usdc_pre = read_spl_balance(&senior_uv);
    let ins_usdc_pre = read_spl_balance(&ins_vault);

    let mut sb = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb.basis_pnl_micro = -1_000_000_000; // -$1,000 Senior basis shock -> covered by SITG basis reserve!
    let n_sb =
        encode_instruction_with_opcode(InstructionOpcode::ExecuteSafetyWaterfall, &sb, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            senior_tv.as_account_info(),
            sitg_uv.as_account_info(),
            senior_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_sb],
    )
    .unwrap();
    assert_eq!(
        sitg_tv
            .read_pod::<TrancheVaultState>()
            .sitg_basis_reserve_micro,
        500_000_000
    );
    assert_eq!(sitg_usdc_pre - read_spl_balance(&sitg_uv), 1_000_000_000);
    assert_eq!(read_spl_balance(&senior_uv), sen_usdc_pre);
    assert_eq!(
        read_spl_balance(&senior_uv),
        senior_tv.read_pod::<TrancheVaultState>().realized_equity_micro as u64
    );
    assert_eq!(read_spl_balance(&ins_vault) - ins_usdc_pre, 1_000_000_000);

    // Fix 6c: Omitting trailing SPL token accounts on RouteYield / SettleSeniorBasis MUST fail NotEnoughAccountKeys
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                sitg_tv.as_account_info(),
            ],
            &ix_buf[..n_ry],
        )
        .unwrap_err(),
        ProgramError::NotEnoughAccountKeys
    );
    sitg_tv
        .write_pod_mut::<TrancheVaultState>()
        .sitg_basis_reserve_micro = 1_500_000_000;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                sitg_tv.as_account_info(),
                senior_tv.as_account_info(),
            ],
            &ix_buf[..n_sb],
        )
        .unwrap_err(),
        ProgramError::NotEnoughAccountKeys
    );
}

#[test]
fn test_stage2_collateral_ext_anti_omission_and_backward_compat() {
    let admin_pk = [0x01u8; 32];
    let trader_pk = [0x02u8; 32];
    let liq_pk = [0x03u8; 32];
    let legacy_pk = [0x04u8; 32];
    let usdc_mint_pk = [0x14u8; 32];

    // Use distinct insurance vault ATA owned by global_acct
    let ins_vault_ata_pk = [0x17u8; 32];
    let now_ts = 1_760_300_000i64;
    let market_id = 1u16;

    let (admin_acct, global_acct, mkt_acct, slab_acct, mlp_acct) = init_global_and_perp_market(
        admin_pk,
        usdc_mint_pk,
        ins_vault_ata_pk,
        now_ts,
        market_id,
        100_000_000, // $100 / lot
    );
    let trader_acct = SvmTestAccount::new(trader_pk, [0u8; 32], true, true, 50_000_000, 0);
    let liq_acct = SvmTestAccount::new(liq_pk, [0u8; 32], true, true, 50_000_000, 0);
    let legacy_acct = SvmTestAccount::new(legacy_pk, [0u8; 32], true, true, 50_000_000, 0);
    #[allow(unused_variables)]
    let recip_acct = SvmTestAccount::new([0xEEu8; 32], [0u8; 32], false, true, 1_000, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 5_000_000_000_000);
    let ins_vault = make_spl_token_account(
        ins_vault_ata_pk,
        usdc_mint_pk,
        *global_acct.as_account_info().key(),
        50_000_000_000,
    );
    let admin_usdc = make_spl_token_account([0x41u8; 32], usdc_mint_pk, admin_pk, 200_000_000_000);
    let trader_usdc = make_spl_token_account([0x42u8; 32], usdc_mint_pk, trader_pk, 20_000_000_000);
    let legacy_usdc = make_spl_token_account([0x43u8; 32], usdc_mint_pk, legacy_pk, 20_000_000_000);

    // Init mUSD-Senior TrancheVault + Receipt Mint (`10%` haircut floor on CollateralExt)
    let (senior_tv, _sen_uv, sen_rm_opt, _sen_qe) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        5_000_000_000, // $5,000 equity
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let sen_rm = sen_rm_opt.unwrap();
    let sen_rm_pk = *sen_rm.as_account_info().key();

    // Deposit $1,000 USDC from trader into mUSD-Senior -> receives ~1,000_000_000 receipt shares
    let trader_sen_rec = make_spl_token_account([0x44u8; 32], sen_rm_pk, trader_pk, 0);
    let liq_sen_rec = make_spl_token_account([0x45u8; 32], sen_rm_pk, liq_pk, 0);
    let mut ix_buf = [0u8; 512];

    let mut dep_s = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_s.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_s.tranche_kind = TRANCHE_MUSD_SENIOR;
    dep_s.amount_or_shares = 1_000_000_000;
    let n_ds =
        encode_instruction_with_opcode(InstructionOpcode::ManageTrancheVault, &dep_s, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            senior_tv.as_account_info(),
            trader_usdc.as_account_info(),
            _sen_uv.as_account_info(),
            sen_rm.as_account_info(),
            trader_sen_rec.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_ds],
    )
    .unwrap();
    let sen_shares = read_spl_balance(&trader_sen_rec);
    assert!(sen_shares >= 999_000_000);

    // Prepare Trader, Liquidator, and Legacy (`last_health_slot == 0`) MarginAccounts
    let (trader_m_pk, trader_m_bump) =
        derive_pda(&[SEED_MARGIN, &trader_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (liq_m_pk, liq_m_bump) =
        derive_pda(&[SEED_MARGIN, &liq_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (leg_m_pk, leg_m_bump) =
        derive_pda(&[SEED_MARGIN, &legacy_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let trader_m_acct =
        SvmTestAccount::new(trader_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let liq_m_acct = SvmTestAccount::new(liq_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let leg_m_acct = SvmTestAccount::new(leg_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);

    for (acct, owner, bump, bal) in [
        (&trader_m_acct, trader_pk, trader_m_bump, 200_000_000i64), // $200 cash
        (&liq_m_acct, liq_pk, liq_m_bump, 50_000_000_000i64),       // $50k cash
        (&leg_m_acct, legacy_pk, leg_m_bump, 1_000_000_000i64), // $1k cash, last_health_slot = 0!
    ] {
        let m = acct.write_pod_mut::<MarginAccount>();
        m.discriminator = DISC_MARGIN_ACCOUNT;
        m.owner = owner;
        m.bump = bump;
        m.usdc_balance_micro = bal;
    }

    // Legacy backward-compat check (`last_health_slot == 0`): 0x42 withdraw works with ZERO CollateralExt!
    let n_leg_wd = encode_instruction_with_opcode(
        InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 100_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            legacy_acct.as_account_info(),
            global_acct.as_account_info(),
            leg_m_acct.as_account_info(),
            legacy_usdc.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_leg_wd],
    )
    .unwrap();
    assert_eq!(
        leg_m_acct.read_pod::<MarginAccount>().usdc_balance_micro,
        900_000_000
    );
    assert_eq!(leg_m_acct.read_pod::<MarginAccount>().last_health_slot, 0);

    // Pledge mUSD-Senior shares into CollateralExt (`0x4B sub_op = 0`)
    let (ce_pk, ce_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &trader_m_pk], &ID).unwrap();
    let (cv_pk, cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &sen_rm_pk], &ID).unwrap();
    let ce_acct = SvmTestAccount::new(ce_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    let cv_acct = SvmTestAccount::new(
        cv_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );

    let mut pl_args = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_args.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_args.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
    pl_args.bump = ce_bump;
    pl_args.vault_bump = cv_bump;
    pl_args.haircut_bps_hint = 100; // Hint below 10% floor -> clamped to >= 1,000 bps!
    pl_args.amount = sen_shares;
    let n_pl = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            ce_acct.as_account_info(),
            sen_rm.as_account_info(),
            senior_tv.as_account_info(),
            trader_sen_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_pl],
    )
    .unwrap();
    assert_eq!(read_spl_balance(&cv_acct), sen_shares);
    assert!(trader_m_acct
        .read_pod::<MarginAccount>()
        .has_active_collateral_ext());
    assert!(ce_acct.read_pod::<CollateralExt>().haircut_bps >= 1_000);
    let pledged_val = ce_acct.read_pod::<CollateralExt>().collateral_value_micro;
    assert!((890_000_000..=901_000_000).contains(&pledged_val));

    // Anti-double-pledge: external StructuredNoteSeries with different mint cannot overwrite active CollateralExt!
    let ext_mint_pk = [0x88u8; 32];
    let ext_mint = make_spl_mint(ext_mint_pk, 6, admin_pk, 1_000_000_000);
    let ext_series = make_structured_note_series([0x89u8; 32], ext_mint_pk, 1_200_000, 1);
    let trader_ext_rec = make_spl_token_account([0x8Au8; 32], ext_mint_pk, trader_pk, 500_000_000);
    let (ext_cv_pk, ext_cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &ext_mint_pk], &ID).unwrap();
    let ext_cv = SvmTestAccount::new(
        ext_cv_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let mut pl2 = pl_args;
    pl2.source_kind = COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL;
    pl2.vault_bump = ext_cv_bump;
    pl2.amount = 100_000_000;
    let n_pl2 =
        encode_instruction_with_opcode(InstructionOpcode::ManageCollateralExt, &pl2, &mut ix_buf)
            .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader_acct.as_account_info(),
                trader_m_acct.as_account_info(),
                ce_acct.as_account_info(),
                ext_mint.as_account_info(),
                ext_series.as_account_info(),
                trader_ext_rec.as_account_info(),
                ext_cv.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_pl2],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::CollateralPledgeActive as u32)
    );

    // Give Trader an open long Perp position (`10 lots @ $100`, notional $1,000, IM $100, MM $50)
    // and drop Trader cash to $10 -> WITHOUT CollateralExt Trader has $10 < $100 IM & < $50 MM (underwater!),
    // WITH CollateralExt (~$900) Trader has ~$910 >> $100 IM (healthy!).
    {
        let tm = trader_m_acct.write_pod_mut::<MarginAccount>();
        tm.usdc_balance_micro = 10_000_000; // $10 cash
        tm.perp_positions[0].is_active = 1;
        tm.perp_positions[0].market_id = market_id;
        tm.perp_positions[0].base_lots = 10;
        tm.perp_positions[0].quote_entry_micro_usdc = -1_000_000_000; // entry @ $100
        tm.sync_active_masks();
    }

    // 0x42 Withdraw $5 USDC OMITTING CollateralExt -> MUST FAIL MissingCollateralExt!
    let n_wd = encode_instruction_with_opcode(
        InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 5_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                global_acct.as_account_info(),
                trader_m_acct.as_account_info(),
                trader_usdc.as_account_info(),
                ins_vault.as_account_info(),
                tok_prog.as_account_info(),
                mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_wd],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MissingCollateralExt as u32)
    );

    // 0x42 Withdraw $5 USDC INCLUDING CollateralExt + Senior vault -> SUCCEEDS!
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            global_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            trader_usdc.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
            mkt_acct.as_account_info(),
            ce_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_wd],
    )
    .unwrap();
    assert_eq!(
        trader_m_acct.read_pod::<MarginAccount>().usdc_balance_micro,
        5_000_000
    );

    // 0x20 Anti-Omission: Even if mark drops slightly to $93 (-$70 uPnL, so eq_without_coll = -$65),
    // total_eq WITH CollateralExt = +$835 >> $46.50 MM!
    mkt_acct.write_pod_mut::<MarketState>().mark_price_q64 =
        AlignedI128::from_i128(93_000_000i128 << 64);
    let liq_args: LiquidateArgs = zeroed_pod_struct::<LiquidateArgs>();
    let n_lq = encode_instruction_with_opcode(
        InstructionOpcode::LiquidatePartialSpan,
        &liq_args,
        &mut ix_buf,
    )
    .unwrap();

    // Omitting CollateralExt -> MUST FAIL MissingCollateralExt!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                liq_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                trader_m_acct.as_account_info(),
                liq_m_acct.as_account_info(),
                mlp_acct.as_account_info(),
            ],
            &ix_buf[..n_lq],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MissingCollateralExt as u32)
    );

    // Including CollateralExt -> MUST FAIL AccountHealthy!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                liq_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                trader_m_acct.as_account_info(),
                liq_m_acct.as_account_info(),
                mlp_acct.as_account_info(),
                ce_acct.as_account_info(),
                senior_tv.as_account_info(),
            ],
            &ix_buf[..n_lq],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::AccountHealthy as u32)
    );

    // Close target 8 BEFORE clearing pledge -> MUST FAIL CollateralPledgeActive!
    let mut cl8_buf = [0u8; 64];
    let n_cl8 = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_COLLATERAL_EXT,
            outcome_idx: 0,
            market_id: 0,
            event_id: 0,
        },
        &mut cl8_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                recip_acct.as_account_info(),
                ce_acct.as_account_info(),
                trader_m_acct.as_account_info(),
            ],
            &cl8_buf[..n_cl8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::CollateralPledgeActive as u32)
    );

    // Crash Perp mark to $5 (-$950 uPnL + $5 cash = -$945 + $900 CollateralExt = -$45 < 0 -> genuinely underwater!)
    mkt_acct.write_pod_mut::<MarketState>().mark_price_q64 =
        AlignedI128::from_i128(5_000_000i128 << 64);

    // Unpledge when underwater MUST FAIL InsufficientMargin!
    let mut unpl = zeroed_pod_struct::<ManageCollateralExtArgs>();
    unpl.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
    unpl.amount = sen_shares;
    let n_un =
        encode_instruction_with_opcode(InstructionOpcode::ManageCollateralExt, &unpl, &mut ix_buf)
            .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader_acct.as_account_info(),
                trader_m_acct.as_account_info(),
                ce_acct.as_account_info(),
                sen_rm.as_account_info(),
                senior_tv.as_account_info(),
                trader_sen_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_un],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InsufficientMargin as u32)
    );

    // 0x4B Seize on Liquidation (`sub_op = 3`) seizes CollateralExt shares to liquidator & credits liquidatee USDC!
    let mut seize = zeroed_pod_struct::<ManageCollateralExtArgs>();
    seize.sub_op = COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION;
    let n_sz =
        encode_instruction_with_opcode(InstructionOpcode::ManageCollateralExt, &seize, &mut ix_buf)
            .unwrap();
    let pre_ee_usdc = trader_m_acct.read_pod::<MarginAccount>().usdc_balance_micro;
    let pre_or_usdc = liq_m_acct.read_pod::<MarginAccount>().usdc_balance_micro;
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            liq_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            ce_acct.as_account_info(),
            sen_rm.as_account_info(),
            senior_tv.as_account_info(),
            liq_sen_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            liq_m_acct.as_account_info(),
            mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_sz],
    )
    .unwrap();
    assert_eq!(read_spl_balance(&cv_acct), 0);
    assert_eq!(read_spl_balance(&liq_sen_rec), sen_shares);
    assert_eq!(ce_acct.read_pod::<CollateralExt>().pledged_amount, 0);
    assert!(!trader_m_acct
        .read_pod::<MarginAccount>()
        .has_active_collateral_ext());
    assert_eq!(
        trader_m_acct.read_pod::<MarginAccount>().usdc_balance_micro - pre_ee_usdc,
        pre_or_usdc - liq_m_acct.read_pod::<MarginAccount>().usdc_balance_micro
    );

    // Now 0x09 target 8 cleanly closes drained CollateralExt PDA & reclaims 100% of rent!
    let pre_r = recip_acct.lamports();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            recip_acct.as_account_info(),
            ce_acct.as_account_info(),
            trader_m_acct.as_account_info(),
        ],
        &cl8_buf[..n_cl8],
    )
    .unwrap();
    assert_eq!(recip_acct.lamports() - pre_r, 2_000_000);
    assert_eq!(ce_acct.lamports(), 0);

    // Verify RefreshCollateralValuation (`0x4B sub_op = 2`) with external StructuredNoteSeries
    let mut pl_ext = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_ext.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_ext.source_kind = COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL;
    pl_ext.bump = ce_bump;
    pl_ext.vault_bump = ext_cv_bump;
    pl_ext.amount = 100_000_000;
    let n_pe = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_ext,
        &mut ix_buf,
    )
    .unwrap();
    let ce_acct2 = SvmTestAccount::new(ce_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    {
        let tm = trader_m_acct.write_pod_mut::<MarginAccount>();
        tm.perp_positions[0].is_active = 0;
        tm.perp_positions[0].base_lots = 0;
        tm.perp_positions[0].quote_entry_micro_usdc = 0;
        tm.sync_active_masks();
    }
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.group_spot_price_q64[0] = AlignedI128::from_i128(120_000_000i128 << 64); // $120 SOL -> $1.20 ETN
        g.set_last_sol_sync_ts_s(now_ts);
    }
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            ce_acct2.as_account_info(),
            ext_mint.as_account_info(),
            ext_series.as_account_info(),
            trader_ext_rec.as_account_info(),
            ext_cv.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_pe],
    )
    .unwrap();
    // 100 tokens @ $1.20 * (1 - 10% floor) = $108
    assert_eq!(
        ce_acct2.read_pod::<CollateralExt>().collateral_value_micro,
        108_000_000
    );

    // Update live oracle SOL spot to $150 (WITHOUT modifying ext_series nav_per_share_micro) -> RefreshValuation marks to $135!
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.group_spot_price_q64[0] = AlignedI128::from_i128(150_000_000i128 << 64);
        g.set_last_sol_sync_ts_s(now_ts);
    }
    let mut rv = zeroed_pod_struct::<ManageCollateralExtArgs>();
    rv.sub_op = COLL_EXT_SUBOP_REFRESH_VALUATION;
    let n_rv =
        encode_instruction_with_opcode(InstructionOpcode::ManageCollateralExt, &rv, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            ce_acct2.as_account_info(),
            ext_mint.as_account_info(),
            ext_series.as_account_info(),
        ],
        &ix_buf[..n_rv],
    )
    .unwrap();
    assert_eq!(
        ce_acct2.read_pod::<CollateralExt>().collateral_value_micro,
        135_000_000
    );
    assert_eq!(
        trader_m_acct
            .read_pod::<MarginAccount>()
            .collateral_ext_cached_value_micro(),
        135_000_000
    );

    // 0x09 CLOSE_TARGET_MARGIN_ACCOUNT while CollateralExt is active (`last_health_slot != 0`) MUST fail CollateralPledgeActive!
    let mut cl_margin_buf = [0u8; 64];
    let n_clm = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_MARGIN_ACCOUNT,
            outcome_idx: 0,
            market_id: 0,
            event_id: 0,
        },
        &mut cl_margin_buf,
    )
    .unwrap();
    {
        let temp_m =
            SvmTestAccount::new(trader_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
        {
            let tm = temp_m.write_pod_mut::<MarginAccount>();
            tm.discriminator = DISC_MARGIN_ACCOUNT;
            tm.owner = trader_pk;
            tm.bump = trader_m_bump;
            tm.set_collateral_ext_pledge(true, 135_000_000);
        }
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    trader_acct.as_account_info(),
                    recip_acct.as_account_info(),
                    temp_m.as_account_info(),
                ],
                &cl_margin_buf[..n_clm],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::CollateralPledgeActive as u32)
        );
    }

    // Healthy negative-USDC seizure test (`0x4B`): h_maint >= 10_000, usdc_balance_micro = -1, amount = 0, seize_deficit = 0
    // 1) Non-admin signer on treasury seizure (no liquidator margin account) MUST fail UnauthorizedCaller
    let admin_ext_rec = make_spl_token_account([0x8Bu8; 32], ext_mint_pk, admin_pk, 0);
    let mut seize_neg1 = zeroed_pod_struct::<ManageCollateralExtArgs>();
    seize_neg1.sub_op = COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION;
    let n_sn = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &seize_neg1,
        &mut ix_buf,
    )
    .unwrap();
    {
        let tm = trader_m_acct.write_pod_mut::<MarginAccount>();
        tm.usdc_balance_micro = -1; // -$0.000001 cash deficit, yet h_maint >> 10,000 from $135 CollateralExt!
    }
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(), // non-admin signer!
                trader_m_acct.as_account_info(),
                ce_acct2.as_account_info(),
                ext_mint.as_account_info(),
                ext_series.as_account_info(),
                admin_ext_rec.as_account_info(),
                ext_cv.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_sn],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // 2) Liquidator with margin account seizing healthy -1 micro-USDC deficit MUST cap to minimal shares (NOT 100%!)
    let liq_ext_rec = make_spl_token_account([0x8Cu8; 32], ext_mint_pk, liq_pk, 0);
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            liq_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            ce_acct2.as_account_info(),
            ext_mint.as_account_info(),
            ext_series.as_account_info(),
            liq_ext_rec.as_account_info(),
            ext_cv.as_account_info(),
            tok_prog.as_account_info(),
            liq_m_acct.as_account_info(),
        ],
        &ix_buf[..n_sn],
    )
    .unwrap();
    let seized_tiny = read_spl_balance(&liq_ext_rec);
    assert!(
        (1..=2).contains(&seized_tiny),
        "healthy negative-USDC seizure must only cover -1 micro-USDC deficit, got {seized_tiny}"
    );
    assert_eq!(
        ce_acct2.read_pod::<CollateralExt>().pledged_amount,
        100_000_000 - seized_tiny
    );

    // Healthy unpledge returns remaining SPL tokens & clears active flag!
    let mut unpl2 = zeroed_pod_struct::<ManageCollateralExtArgs>();
    unpl2.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
    unpl2.amount = 100_000_000 - seized_tiny;
    let n_u2 =
        encode_instruction_with_opcode(InstructionOpcode::ManageCollateralExt, &unpl2, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            ce_acct2.as_account_info(),
            ext_mint.as_account_info(),
            ext_series.as_account_info(),
            trader_ext_rec.as_account_info(),
            ext_cv.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_u2],
    )
    .unwrap();
    assert_eq!(read_spl_balance(&trader_ext_rec), 500_000_000 - seized_tiny);
    assert!(!trader_m_acct
        .read_pod::<MarginAccount>()
        .has_active_collateral_ext());
}

fn make_grad_neff_sysvar_with_signers(
    mkt_pk: &[u8; 32],
    mkt_id: u16,
    n_eff_e2: u32,
    as_of_ts_s: i64,
    signers: &[[u8; 32]],
) -> SvmTestAccount {
    let msg = build_grad_neff_message(mkt_pk, mkt_id, n_eff_e2, as_of_ts_s);
    let sigs: Vec<[u8; 64]> = signers
        .iter()
        .enumerate()
        .map(|(i, _)| [0xA1u8.wrapping_add(i as u8); 64])
        .collect();
    let mut ed_buf = [0u8; 512];
    let ed_len =
        write_ed25519_ix_data(signers, &sigs, &msg, SELF_INSTRUCTION_INDEX, &mut ed_buf).unwrap();
    let mut sys_buf = [0u8; 640];
    let sys_len =
        write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed_buf[..ed_len], &mut sys_buf)
            .unwrap();
    let acct = SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, sys_len);
    acct.data_mut().copy_from_slice(&sys_buf[..sys_len]);
    acct
}

#[test]
fn test_stage2a_hardened_graduation_atomic_ledger_sync_and_permissionless_reclaim_drop() {
    let admin_pk = [0x01u8; 32];
    let creator_pk = [0x21u8; 32];
    let keeper_pk = [0x99u8; 32];
    let usdc_mint_pk = [0x04u8; 32];
    let ins_vault_pk = [0x07u8; 32];
    let now_ts = 1_760_000_000i64;

    let (admin_acct, global_acct, _base_mkt, _base_slab, _mlp) =
        init_global_and_perp_market(admin_pk, usdc_mint_pk, ins_vault_pk, now_ts, 1, 100_000_000);
    let tee_signers: [[u8; 32]; 5] = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .tee_enclave_signers = tee_signers;
    let creator_acct = SvmTestAccount::new(creator_pk, [0u8; 32], true, true, 10_000_000, 0);
    let keeper_acct = SvmTestAccount::new(keeper_pk, [0u8; 32], true, false, 10_000_000, 0);
    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 1_000_000_000_000);
    let ins_vault = make_spl_token_account(
        ins_vault_pk,
        usdc_mint_pk,
        *global_acct.as_account_info().key(),
        0,
    );
    let admin_usdc = make_spl_token_account([0xA1u8; 32], usdc_mint_pk, admin_pk, 500_000_000_000);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    // Creator MarginAccount PDA
    let (creator_m_pk, creator_m_bump) =
        derive_pda(&[SEED_MARGIN, &creator_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let creator_m_acct =
        SvmTestAccount::new(creator_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    {
        let cm = creator_m_acct.write_pod_mut::<MarginAccount>();
        cm.discriminator = DISC_MARGIN_ACCOUNT;
        cm.owner = creator_pk;
        cm.subaccount_id = 0;
        cm.bump = creator_m_bump;
        cm.usdc_balance_micro = 1_000_000_000; // $1,000
        cm.set_margin_key_prefix(pubkey_prefix_u64(&creator_m_pk));
    }
    let creator_pfx = pubkey_prefix_u64(&creator_m_pk);

    // Init 4 TrancheVaultStates (`SITG $10k`, `mTAIL $20k`, `mLP $100k`, `mUSD-Senior $50k`)
    let (sitg_tv, sitg_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_SITG,
        0,
        0,
        0,
        10_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (tail_tv, tail_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MTAIL,
        1,
        0,
        0,
        20_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (mlp_tv, mlp_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MLP,
        1,
        0,
        0,
        100_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (senior_tv, _, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        50_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );

    // Init CorrelationClusterState (`cluster_id = 21`)
    let cluster_id = 21u64;
    let (cluster_pk, cluster_bump) =
        derive_pda(&[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()], &ID).unwrap();
    let cluster_acct = SvmTestAccount::new(
        cluster_pk,
        ID,
        false,
        true,
        2_000_000,
        CORRELATION_CLUSTER_SIZE,
    );
    let mut ix_buf = [0u8; 1024];
    let mut c_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    c_args.sub_op = RISK_SUBOP_INIT_CLUSTER;
    c_args.cluster_id = cluster_id;
    c_args.bump = cluster_bump;
    let n_c = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &c_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_c],
    )
    .unwrap();

    // Helper to build an isolated micro-slab perp market + slab + ungraduated MarketRiskLedger
    let make_micro_market_and_ledger = |mkt_id: u16| {
        let (mkt_pk, mkt_bump) =
            derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
        let (slab_pk, slab_bump) = derive_pda(&[SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
        let (ledger_pk, ledger_bump) = derive_pda(
            &[SEED_MARKET_RISK_LEDGER, &(mkt_id as u64).to_le_bytes()],
            &ID,
        )
        .unwrap();
        let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
        let slab_acct =
            SvmTestAccount::new(slab_pk, ID, false, true, 20_000_000, ORDERBOOK_SLAB_SIZE);
        let ledger_acct = SvmTestAccount::new(
            ledger_pk,
            ID,
            false,
            true,
            2_000_000,
            MARKET_RISK_LEDGER_SIZE,
        );
        {
            let m = mkt_acct.write_pod_mut::<MarketState>();
            let s = slab_acct.write_pod_mut::<OrderbookSlab>();
            m.discriminator = DISC_MARKET_STATE;
            m.market_id = mkt_id;
            m.bump = mkt_bump;
            m.market_status = MARKET_STATUS_ACTIVE;
            m.instrument_kind = INSTRUMENT_LINEAR_PERP;
            m.resolution_kind = RESOLUTION_PERPETUAL;
            m.lot_size_micro_usdc = 1_000_000;
            m.tick_size_micro_usdc = 10_000;
            m.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64);
            m.index_price_q64 = m.mark_price_q64;
            m.ema_price_300s_q64 = m.mark_price_q64;
            m.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
            m.d_eff_micro_usdc = 100_000_000_000; // $100k
            m.orderbook_slab = slab_pk;
            m.usdc_vault = ins_vault_pk;
            m.add_protocol_fee_micro_usdc(MICRO_GRAD_MIN_REAL_FEES_MICRO);

            s.header.discriminator = DISC_ORDERBOOK_SLAB;
            s.header.market_id = mkt_id;
            s.header.market_key = mkt_pk;
            s.header.bump = slab_bump;
            s.header.free_list_head = SENTINEL_SLOT;
            s.header.set_micro_creator_margin_prefix(creator_pfx);
            s.header.set_micro_bond_micro_usdc(500_000_000); // $500 bond
            s.header.set_micro_grad_ckpt_count(MICRO_GRAD_MIN_CKPTS);
            s.header
                .set_micro_cum_real_fees_micro(MICRO_GRAD_MIN_REAL_FEES_MICRO);
            set_micro_mode(m, &mut s.header, MICRO_FLAG_ISOLATED);
        }

        let mut l_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
        l_args.sub_op = RISK_SUBOP_INIT_LEDGER;
        l_args.market_id = mkt_id as u64;
        l_args.cluster_id = cluster_id;
        l_args.market_tier = MARKET_TIER_PERMISSIONLESS_UNGRADUATED;
        l_args.d_eff_micro = 0;
        l_args.bump = ledger_bump;
        let mut buf = [0u8; 256];
        let n_l = encode_instruction_with_opcode(
            InstructionOpcode::InitRiskLedgerOrCluster,
            &l_args,
            &mut buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                mkt_acct.as_account_info(),
                ledger_acct.as_account_info(),
                cluster_acct.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &buf[..n_l],
        )
        .unwrap();
        (mkt_acct, slab_acct, ledger_acct)
    };

    let (mkt_a, slab_a, ledger_a) = make_micro_market_and_ledger(0x8010);
    let (mkt_b, slab_b, ledger_b) = make_micro_market_and_ledger(0x8011);
    let mkt_a_pk = *mkt_a.as_account_info().key();
    let mkt_b_pk = *mkt_b.as_account_info().key();
    let quorum_signers = &tee_signers[0..3];
    let sysvar_a = make_grad_neff_sysvar_with_signers(&mkt_a_pk, 0x8010, 1_500, now_ts, quorum_signers);
    let sysvar_b = make_grad_neff_sysvar_with_signers(&mkt_b_pk, 0x8011, 1_500, now_ts, quorum_signers);

    let n_grad = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs::with_grad_dispersion(0, 1_500, now_ts),
        &mut ix_buf,
    )
    .unwrap();

    // Missing Sysvar1nstructions with N_eff = 15.00 MUST be rejected!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_a.as_account_info(),
                slab_a.as_account_info(),
                ledger_a.as_account_info(),
            ],
            &ix_buf[..n_grad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // Forged/unauthorized TEE signers with N_eff = 15.00 MUST be rejected!
    let forged_sysvar = make_grad_neff_sysvar_with_signers(
        &mkt_a_pk,
        0x8010,
        1_500,
        now_ts,
        &[[0xFAu8; 32], [0xFBu8; 32], [0xFCu8; 32]],
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_a.as_account_info(),
                slab_a.as_account_info(),
                ledger_a.as_account_info(),
                forged_sysvar.as_account_info(),
            ],
            &ix_buf[..n_grad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // Duplicate TEE signer replay (`[S0, S0, S0]`) MUST be rejected!
    let dup_sysvar = make_grad_neff_sysvar_with_signers(
        &mkt_a_pk,
        0x8010,
        1_500,
        now_ts,
        &[tee_signers[0], tee_signers[0], tee_signers[0]],
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_a.as_account_info(),
                slab_a.as_account_info(),
                ledger_a.as_account_info(),
                dup_sysvar.as_account_info(),
            ],
            &ix_buf[..n_grad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // Valid 3-of-5 TEE signature with `N_eff = 9.99` (`999 < 1_000`) MUST be rejected!
    let low_neff_sysvar =
        make_grad_neff_sysvar_with_signers(&mkt_a_pk, 0x8010, 999, now_ts, quorum_signers);
    let mut low_buf = [0u8; 64];
    let n_grad_low = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs::with_grad_dispersion(0, 999, now_ts),
        &mut low_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_a.as_account_info(),
                slab_a.as_account_info(),
                ledger_a.as_account_info(),
                low_neff_sysvar.as_account_info(),
            ],
            &low_buf[..n_grad_low],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
    );

    // Cross-market attestation replay (`sysvar_a` passed to `mkt_b`) MUST be rejected!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_b.as_account_info(),
                slab_b.as_account_info(),
                ledger_b.as_account_info(),
                sysvar_a.as_account_info(),
            ],
            &ix_buf[..n_grad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // Wrong-market MarketRiskLedger passed to 0x47:0 MUST be rejected!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_a.as_account_info(),
                slab_a.as_account_info(),
                ledger_b.as_account_info(),
                sysvar_a.as_account_info(),
            ],
            &ix_buf[..n_grad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
    );

    // 1. Atomic `0x47:0` Graduation WITH trailing `MarketRiskLedger` PDA + verified TEE `N_eff` quorum on BOTH `mkt_a` and `mkt_b`
    process_instruction(
        &ID,
        &[
            keeper_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_a.as_account_info(),
            slab_a.as_account_info(),
            ledger_a.as_account_info(),
            sysvar_a.as_account_info(),
        ],
        &ix_buf[..n_grad],
    )
    .unwrap();
    let la_post_grad = ledger_a.read_pod::<MarketRiskLedger>();
    assert!(mkt_a.read_pod::<MarketState>().is_micro_slab_graduated());
    assert_eq!(la_post_grad.market_tier, MARKET_TIER_GRADUATED_CAP);
    assert_eq!(
        la_post_grad.grad_net_burned_fees_micro,
        MICRO_GRAD_MIN_REAL_FEES_MICRO
    );
    assert_eq!(la_post_grad.grad_active_bond_micro, 500_000_000);
    assert_eq!(la_post_grad.d_eff_micro, 100_000_000_000);
    assert_eq!(
        compute_effective_market_var_cap_micro(la_post_grad, 100_000_000_000, now_ts),
        2_400_000_000
    );

    process_instruction(
        &ID,
        &[
            keeper_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_b.as_account_info(),
            slab_b.as_account_info(),
            ledger_b.as_account_info(),
            sysvar_b.as_account_info(),
        ],
        &ix_buf[..n_grad],
    )
    .unwrap();
    assert_eq!(
        ledger_b.read_pod::<MarketRiskLedger>().grad_active_bond_micro,
        500_000_000
    );

    // Advance past post-grad bond lock
    let post_lock_ts = now_ts + MICRO_GRAD_BOND_LOCK_S + 10;
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = post_lock_ts;

    let n_reclaim = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_RECLAIM_BOND,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
        &mut ix_buf,
    )
    .unwrap();

    // 2. Flow A: `0x47:2` Reclaim WITH trailing `MarketRiskLedger` immediately drops `grad_active_bond_micro -> 0`!
    let creator_pre_a = creator_m_acct.read_pod::<MarginAccount>().usdc_balance_micro;
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_a.as_account_info(),
            slab_a.as_account_info(),
            creator_m_acct.as_account_info(),
            ledger_a.as_account_info(),
        ],
        &ix_buf[..n_reclaim],
    )
    .unwrap();
    assert_eq!(
        creator_m_acct.read_pod::<MarginAccount>().usdc_balance_micro - creator_pre_a,
        500_000_000
    );
    assert_ne!(
        mkt_a.read_pod::<MarketState>().micro_slab_mode() & (MICRO_FLAG_BOND_RECLAIMED as u16),
        0
    );
    let la_post_reclaim = ledger_a.read_pod::<MarketRiskLedger>();
    assert_eq!(la_post_reclaim.grad_active_bond_micro, 0);
    assert_eq!(
        compute_effective_market_var_cap_micro(la_post_reclaim, 100_000_000_000, post_lock_ts),
        2_000_000_000
    );

    // 3. Flow B: Creator calls `0x47:2` on `mkt_b` OMITTING `ledger_b`:
    //    - Under `mainnet-strict`, omitting canonical `MarketRiskLedger` on graduated `0x47:2` MUST fail!
    //    - Under non-`mainnet-strict` (legacy compat), permissionless keeper slams
    //      `ledger_b.grad_active_bond_micro -> 0` in 1 slot via `0x0C RISK_SUBOP_SYNC_GRADUATION`!
    #[cfg(feature = "mainnet-strict")]
    {
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    creator_acct.as_account_info(),
                    global_acct.as_account_info(),
                    mkt_b.as_account_info(),
                    slab_b.as_account_info(),
                    creator_m_acct.as_account_info(),
                ],
                &ix_buf[..n_reclaim],
            )
            .unwrap_err(),
            ProgramError::NotEnoughAccountKeys
        );
        process_instruction(
            &ID,
            &[
                creator_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_b.as_account_info(),
                slab_b.as_account_info(),
                creator_m_acct.as_account_info(),
                ledger_b.as_account_info(),
            ],
            &ix_buf[..n_reclaim],
        )
        .unwrap();
        // Simulate stale bond so keeper `0x0C` sync path below is also exercised under `mainnet-strict`
        ledger_b
            .write_pod_mut::<MarketRiskLedger>()
            .grad_active_bond_micro = 500_000_000;
    }
    #[cfg(not(feature = "mainnet-strict"))]
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_b.as_account_info(),
            slab_b.as_account_info(),
            creator_m_acct.as_account_info(),
        ],
        &ix_buf[..n_reclaim],
    )
    .unwrap();
    // Stale ledger still has $500 bond until keeper syncs
    assert_eq!(
        ledger_b.read_pod::<MarketRiskLedger>().grad_active_bond_micro,
        500_000_000
    );
    assert_ne!(
        mkt_b.read_pod::<MarketState>().micro_slab_mode() & (MICRO_FLAG_BOND_RECLAIMED as u16),
        0
    );

    let mut sync_b = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    sync_b.sub_op = RISK_SUBOP_SYNC_GRADUATION;
    sync_b.market_id = 0x8011;
    let n_sync_b = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &sync_b,
        &mut ix_buf,
    )
    .unwrap();
    // Permissionless keeper with `MarketState` at `accounts[2]` and `MarketRiskLedger` at `accounts[3]`
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            keeper_acct.as_account_info(),
            mkt_b.as_account_info(),
            ledger_b.as_account_info(),
        ],
        &ix_buf[..n_sync_b],
    )
    .unwrap();
    assert_eq!(
        ledger_b.read_pod::<MarketRiskLedger>().grad_active_bond_micro,
        0
    );
    assert_eq!(
        ledger_b.read_pod::<MarketRiskLedger>().d_eff_micro,
        100_000_000_000
    );

    // Also verify `[Global, keeper, MarketRiskLedger, MarketState]` order syncs updated live `d_eff_micro_usdc`
    mkt_b.write_pod_mut::<MarketState>().d_eff_micro_usdc = 80_000_000_000;
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            keeper_acct.as_account_info(),
            ledger_b.as_account_info(),
            mkt_b.as_account_info(),
        ],
        &ix_buf[..n_sync_b],
    )
    .unwrap();
    assert_eq!(
        ledger_b.read_pod::<MarketRiskLedger>().d_eff_micro,
        80_000_000_000
    );
    assert_eq!(
        ledger_b.read_pod::<MarketRiskLedger>().grad_active_bond_micro,
        0
    );

    // Admin with MarketState cannot inflate `grad_net_burned_fees_micro` past `mkt_b.protocol_fee_micro_usdc()`
    sync_b.grad_burned_fees_delta_micro = 1;
    let n_sync_over = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &sync_b,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                ledger_b.as_account_info(),
                mkt_b.as_account_info(),
            ],
            &ix_buf[..n_sync_over],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
    );

    // 4. Post-reclaim Day-32 rug waterfall: $5,000 bad debt (<= 8% * $80k = $6,400) is strictly capped
    //    at `0.80 * $2,500 = $2,000` (NOT `$2,400`), `$3,000` -> ADL, `mUSD-Senior === $0` loss!
    let mut bd = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd.market_id = 0x8011;
    bd.cluster_id = cluster_id;
    bd.amount_micro = 5_000_000_000;
    let n_bd =
        encode_instruction_with_opcode(InstructionOpcode::ExecuteSafetyWaterfall, &bd, &mut ix_buf)
            .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_b.as_account_info(),
            cluster_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            sitg_uv.as_account_info(),
            tail_uv.as_account_info(),
            mlp_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_bd],
    )
    .unwrap();
    let lb_after = ledger_b.read_pod::<MarketRiskLedger>();
    assert_eq!(
        lb_after.sitg_loss_24h_micro + lb_after.m_tail_loss_24h_micro + lb_after.m_lp_loss_24h_micro,
        2_000_000_000
    );
    assert_eq!(lb_after.cum_grad_backstop_drawn_micro(), 2_000_000_000);
    assert_eq!(lb_after.adl_extinguished_total_micro, 3_000_000_000);
    assert_eq!(
        senior_tv
            .read_pod::<TrancheVaultState>()
            .realized_equity_micro,
        50_000_000_000
    );

    // 5. [S2A-P0-3] Day-2 post-24h-reset MUST NOT allow re-draining another 0.80 * F ($2,000)!
    let day2_ts = post_lock_ts + 86_400 + 601;
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = day2_ts;
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_b.as_account_info(),
            cluster_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            mkt_b.as_account_info(),
        ],
        &ix_buf[..n_bd],
    )
    .unwrap();
    let lb_day2 = ledger_b.read_pod::<MarketRiskLedger>();
    assert_eq!(
        lb_day2.sitg_loss_24h_micro + lb_day2.m_tail_loss_24h_micro + lb_day2.m_lp_loss_24h_micro,
        0,
        "[S2A-P0-3] Day-2 post-24h-reset MUST absorb $0 once lifetime 0.80*(F+B) is exhausted!"
    );
    assert_eq!(lb_day2.cum_grad_backstop_drawn_micro(), 2_000_000_000);
    assert_eq!(lb_day2.adl_extinguished_total_micro, 8_000_000_000);

    // 6. [P2-3] `0x0C` MUST reject mismatched `opt_slab_acct` (`slab_a` passed for `mkt_b`),
    //    and [P1-5] MUST read `slab_b.header.micro_cum_real_fees_micro()` even after `0x04` sweep!
    let mut sync_b_clean = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    sync_b_clean.sub_op = RISK_SUBOP_SYNC_GRADUATION;
    sync_b_clean.market_id = 0x8011;
    let mut sync_b_buf = [0u8; 128];
    let n_sync_b_clean = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &sync_b_clean,
        &mut sync_b_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                keeper_acct.as_account_info(),
                mkt_b.as_account_info(),
                ledger_b.as_account_info(),
                slab_a.as_account_info(),
            ],
            &sync_b_buf[..n_sync_b_clean],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidDiscriminator as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                ledger_b.as_account_info(),
                mkt_b.as_account_info(),
                slab_a.as_account_info(),
            ],
            &sync_b_buf[..n_sync_b_clean],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidDiscriminator as u32)
    );
    // Simulate `0x04` protocol fee sweep (`mkt_b.protocol_fee_micro_usdc -> 0`) while `slab_b` has
    // $3,000 cumulative real burned fees: keeper `0x0C` with `slab_b` syncs exact $3,000!
    {
        let m = mkt_b.write_pod_mut::<MarketState>();
        let cur = m.protocol_fee_micro_usdc();
        m.sub_protocol_fee_micro_usdc(cur);
        assert_eq!(m.protocol_fee_micro_usdc(), 0);
        slab_b
            .write_pod_mut::<OrderbookSlab>()
            .header
            .set_micro_cum_real_fees_micro(3_000_000_000);
    }
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            keeper_acct.as_account_info(),
            mkt_b.as_account_info(),
            ledger_b.as_account_info(),
            slab_b.as_account_info(),
        ],
        &sync_b_buf[..n_sync_b_clean],
    )
    .unwrap();
    assert_eq!(
        ledger_b
            .read_pod::<MarketRiskLedger>()
            .grad_net_burned_fees_micro,
        3_000_000_000
    );

    // 7. [S2A-P0-1] `0x47:0` rejects `d_eff_micro_usdc == 0` AND [S2A-P0-6] same-slot `0x25`
    //    with trailing `MarketState` zeroes stale `grad_active_bond_micro` without intervening `0x0C`!
    let (mkt_c, slab_c, ledger_c) = make_micro_market_and_ledger(0x8012);
    let mkt_c_pk = *mkt_c.as_account_info().key();
    let sysvar_c =
        make_grad_neff_sysvar_with_signers(&mkt_c_pk, 0x8012, 1_500, day2_ts, quorum_signers);
    let mut grad_c_buf = [0u8; 64];
    let n_grad_c = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs::with_grad_dispersion(0, 1_500, day2_ts),
        &mut grad_c_buf,
    )
    .unwrap();
    mkt_c.write_pod_mut::<MarketState>().last_lazer_ts_us = (day2_ts as u64) * 1_000_000;
    mkt_c.write_pod_mut::<MarketState>().d_eff_micro_usdc = 0;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_c.as_account_info(),
                slab_c.as_account_info(),
                ledger_c.as_account_info(),
                sysvar_c.as_account_info(),
            ],
            &grad_c_buf[..n_grad_c],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
    );
    mkt_c.write_pod_mut::<MarketState>().d_eff_micro_usdc = 100_000_000_000;
    process_instruction(
        &ID,
        &[
            keeper_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_c.as_account_info(),
            slab_c.as_account_info(),
            ledger_c.as_account_info(),
            sysvar_c.as_account_info(),
        ],
        &grad_c_buf[..n_grad_c],
    )
    .unwrap();
    let post_lock_c = day2_ts + MICRO_GRAD_BOND_LOCK_S + 10;
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = post_lock_c;
    // Creator reclaims bond on `mkt_c` (simulating stale ledger bond in same slot)
    let mut reclaim_c_buf = [0u8; 64];
    let n_reclaim_c = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_RECLAIM_BOND,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
        &mut reclaim_c_buf,
    )
    .unwrap();
    #[cfg(feature = "mainnet-strict")]
    {
        process_instruction(
            &ID,
            &[
                creator_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_c.as_account_info(),
                slab_c.as_account_info(),
                creator_m_acct.as_account_info(),
                ledger_c.as_account_info(),
            ],
            &reclaim_c_buf[..n_reclaim_c],
        )
        .unwrap();
        ledger_c
            .write_pod_mut::<MarketRiskLedger>()
            .grad_active_bond_micro = 500_000_000;
    }
    #[cfg(not(feature = "mainnet-strict"))]
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_c.as_account_info(),
            slab_c.as_account_info(),
            creator_m_acct.as_account_info(),
        ],
        &reclaim_c_buf[..n_reclaim_c],
    )
    .unwrap();
    assert_eq!(
        ledger_c.read_pod::<MarketRiskLedger>().grad_active_bond_micro,
        500_000_000
    );
    let mut bd_c = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd_c.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd_c.market_id = 0x8012;
    bd_c.cluster_id = cluster_id;
    bd_c.amount_micro = 5_000_000_000;
    let n_bd_c = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_c,
        &mut ix_buf,
    )
    .unwrap();
    #[cfg(feature = "mainnet-strict")]
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                ledger_c.as_account_info(),
                cluster_acct.as_account_info(),
                sitg_tv.as_account_info(),
                tail_tv.as_account_info(),
                mlp_tv.as_account_info(),
            ],
            &ix_buf[..n_bd_c],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MissingMarketState as u32)
    );
    // Same-slot `0x25` with trailing `mkt_c` immediately zeroes stale bond -> exact $2,000 cap!
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            ledger_c.as_account_info(),
            cluster_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            mkt_c.as_account_info(),
            sitg_uv.as_account_info(),
            tail_uv.as_account_info(),
            mlp_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_bd_c],
    )
    .unwrap();
    let lc_after = ledger_c.read_pod::<MarketRiskLedger>();
    assert_eq!(lc_after.grad_active_bond_micro, 0);
    assert_eq!(
        lc_after.sitg_loss_24h_micro + lc_after.m_tail_loss_24h_micro + lc_after.m_lp_loss_24h_micro,
        2_000_000_000
    );
    assert_eq!(lc_after.adl_extinguished_total_micro, 3_000_000_000);
}

#[test]
fn test_stage2_audit_0x4b_0x35_0x47_security_regressions() {
    let admin_pk = [0x11u8; 32];
    let trader_pk = [0x12u8; 32];
    let liq_pk = [0x13u8; 32];
    let third_party_pk = [0x14u8; 32];
    let usdc_mint_pk = [0x15u8; 32];
    let ins_vault_pk = [0x16u8; 32];
    let now_ts = 1_760_500_000i64;
    let market_id = 1u16;

    let (admin_acct, global_acct, mkt_acct, _slab_acct, _mlp_legacy) = init_global_and_perp_market(
        admin_pk,
        usdc_mint_pk,
        ins_vault_pk,
        now_ts,
        market_id,
        100_000_000,
    );
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.set_last_sol_sync_ts_s(now_ts);
        g.last_oracle_sync_ts_s = now_ts;
    }

    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 10_000_000_000_000);
    let ins_vault = make_spl_token_account(
        ins_vault_pk,
        usdc_mint_pk,
        *global_acct.as_account_info().key(),
        5_000_000_000_000,
    );
    let admin_usdc =
        make_spl_token_account([0x21u8; 32], usdc_mint_pk, admin_pk, 500_000_000_000);
    let trader_usdc =
        make_spl_token_account([0x22u8; 32], usdc_mint_pk, trader_pk, 50_000_000_000);
    let trader_acct = SvmTestAccount::new(trader_pk, [0u8; 32], true, true, 50_000_000, 0);
    let liq_acct = SvmTestAccount::new(liq_pk, [0u8; 32], true, true, 50_000_000, 0);

    // Initialize mLP TrancheVault (35% collateral haircut floor!)
    let (mlp_tv, mlp_uv, mlp_rm_opt, mlp_qe_opt) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MLP,
        1,
        3_600,
        86_400,
        0,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let mlp_rm = mlp_rm_opt.unwrap();
    let mlp_qe = mlp_qe_opt.unwrap();
    let mlp_pk = *mlp_tv.as_account_info().key();
    let mlp_rm_pk = *mlp_rm.as_account_info().key();
    let trader_mlp_rec = make_spl_token_account([0x23u8; 32], mlp_rm_pk, trader_pk, 0);
    let liq_mlp_rec = make_spl_token_account([0x24u8; 32], mlp_rm_pk, liq_pk, 0);
    let third_mlp_rec = make_spl_token_account([0x25u8; 32], mlp_rm_pk, third_party_pk, 0);

    // Trader deposits $1,000 into mLP -> receives 1,000_000_000 shares
    let mut ix_buf = [0u8; 512];
    let mut dep_args = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_args.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_args.tranche_kind = TRANCHE_MLP;
    dep_args.amount_or_shares = 1_000_000_000;
    dep_args.min_shares_or_assets_out = 1;
    let n_dep = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &dep_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            mlp_tv.as_account_info(),
            trader_usdc.as_account_info(),
            mlp_uv.as_account_info(),
            mlp_rm.as_account_info(),
            trader_mlp_rec.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_dep],
    )
    .unwrap();
    let mlp_shares = read_spl_balance(&trader_mlp_rec);
    assert_eq!(mlp_shares, 1_000_000_000);

    // [P1-3] `0x35` TRANCHE_SUBOP_REQUEST_WITHDRAW MUST reject `<= DUST_SWEEP_SHARES`!
    let tid_dust = 1u64;
    let (t_dust_pk, t_dust_bump) = derive_pda(
        &[
            SEED_WITHDRAW_TICKET,
            &mlp_pk,
            &trader_pk,
            &tid_dust.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let t_dust_acct =
        SvmTestAccount::new(t_dust_pk, ID, false, true, 2_000_000, WITHDRAW_TICKET_SIZE);
    let mut rw_dust = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw_dust.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw_dust.tranche_kind = TRANCHE_MLP;
    rw_dust.ticket_id = tid_dust;
    rw_dust.amount_or_shares = DUST_SWEEP_SHARES as u64;
    rw_dust.bump = t_dust_bump;
    let n_rwd = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rw_dust,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader_acct.as_account_info(),
                mlp_tv.as_account_info(),
                t_dust_acct.as_account_info(),
                trader_mlp_rec.as_account_info(),
                mlp_qe.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_rwd],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
    );

    // Create trader & liquidator MarginAccounts
    let (trader_m_pk, trader_m_bump) =
        derive_pda(&[SEED_MARGIN, &trader_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (liq_m_pk, liq_m_bump) =
        derive_pda(&[SEED_MARGIN, &liq_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let trader_m = SvmTestAccount::new(trader_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let liq_m = SvmTestAccount::new(liq_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.discriminator = DISC_MARGIN_ACCOUNT;
        tm.owner = trader_pk;
        tm.bump = trader_m_bump;
        tm.usdc_balance_micro = 500_000_000;
        let lm = liq_m.write_pod_mut::<MarginAccount>();
        lm.discriminator = DISC_MARGIN_ACCOUNT;
        lm.owner = liq_pk;
        lm.bump = liq_m_bump;
        lm.usdc_balance_micro = 5_000_000_000;
    }

    let (ce_pk, ce_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &trader_m_pk], &ID).unwrap();
    let (cv_pk, cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &mlp_rm_pk], &ID).unwrap();
    let ce_acct = SvmTestAccount::new(ce_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    let cv_acct = SvmTestAccount::new(
        cv_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );

    let mut pl_mlp = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_mlp.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_mlp.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
    pl_mlp.bump = ce_bump;
    pl_mlp.vault_bump = cv_bump;
    pl_mlp.amount = mlp_shares;
    let n_plm = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_mlp,
        &mut ix_buf,
    )
    .unwrap();

    // [P1-7] `coll_ext_pledge` MUST reject a pre-grad micro-bound MarginAccount!
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.perp_positions[0].is_active = 1;
        tm.perp_positions[0].market_id = 0x8001;
        tm.perp_positions[0].base_lots = 1;
        tm.set_contingent_perp_slot(0, true);
        tm.sync_active_masks();
    }
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                trader_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_plm],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.perp_positions[0].is_active = 0;
        tm.perp_positions[0].market_id = 0;
        tm.perp_positions[0].base_lots = 0;
        tm.set_contingent_perp_slot(0, false);
        tm.sync_active_masks();
    }

    // Pledge 1,000 mLP shares ($1,000 gross, 35% haircut -> $650 haircutted value)
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            trader_m.as_account_info(),
            ce_acct.as_account_info(),
            mlp_rm.as_account_info(),
            mlp_tv.as_account_info(),
            trader_mlp_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_plm],
    )
    .unwrap();
    assert_eq!(ce_acct.read_pod::<CollateralExt>().haircut_bps, 3_500);
    assert_eq!(
        ce_acct.read_pod::<CollateralExt>().collateral_value_micro,
        650_000_000
    );

    // [P1-7] `0x42` try_withdraw_with_collateral_ext MUST NOT double-count `locked_order_usdc_micro`!
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.usdc_balance_micro = 50_000_000; // $50 free cash remaining after $400 already deducted into locked_order_usdc_micro
        tm.locked_order_usdc_micro = 400_000_000;
        tm.perp_positions[0].is_active = 1;
        tm.perp_positions[0].market_id = market_id;
        tm.perp_positions[0].base_lots = 10;
        tm.perp_positions[0].quote_entry_micro_usdc = -1_000_000_000; // IM = $100
        tm.sync_active_masks();
    }
    let n_wd40 = encode_instruction_with_opcode(
        InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 40_000_000, // leaves $10 free cash (< $400 locked_order_usdc_micro), backed by $650 CollateralExt!
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            global_acct.as_account_info(),
            trader_m.as_account_info(),
            trader_usdc.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
            ce_acct.as_account_info(),
            mlp_tv.as_account_info(),
            mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_wd40],
    )
    .unwrap();
    assert_eq!(trader_m.read_pod::<MarginAccount>().usdc_balance_micro, 10_000_000);
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.locked_order_usdc_micro = 0;
        tm.perp_positions[0].is_active = 0;
        tm.perp_positions[0].base_lots = 0;
        tm.perp_positions[0].quote_entry_micro_usdc = 0;
        tm.sync_active_masks();
    }

    // [P1-7] `coll_ext_unpledge` MUST enforce PAUSE_FLAG_WITHDRAWALS and non-negative effective USDC!
    let mut unpl_args = zeroed_pod_struct::<ManageCollateralExtArgs>();
    unpl_args.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
    unpl_args.amount = 10_000_000;
    let n_unpl = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &unpl_args,
        &mut ix_buf,
    )
    .unwrap();
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .global_pause_flags |= PAUSE_FLAG_WITHDRAWALS;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                trader_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_unpl],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::GlobalPaused as u32)
    );
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .global_pause_flags &= !PAUSE_FLAG_WITHDRAWALS;

    trader_m.write_pod_mut::<MarginAccount>().usdc_balance_micro = -100_000_000; // -$100 cash deficit, still healthy via $650 mLP
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                trader_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_unpl],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InsufficientMargin as u32)
    );

    // [P0-2 / P1-4] `coll_ext_seize_on_liquidation` liquidator security parity checks:
    let mut seize_args = zeroed_pod_struct::<ManageCollateralExtArgs>();
    seize_args.sub_op = COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION;
    let n_sz = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &seize_args,
        &mut ix_buf,
    )
    .unwrap();

    // 1) Self-seizure alias (`or_acct == ee_margin`) -> DuplicateAccountAlias
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                trader_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                trader_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DuplicateAccountAlias as u32)
    );

    // 2) Third-party `dest_ata` owner (`!= or_margin.owner && != a1_liq`) -> UnauthorizedCaller
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                third_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 3) `or_margin` bound to pre-grad micro market -> UnauthorizedCaller
    {
        let lm = liq_m.write_pod_mut::<MarginAccount>();
        lm.perp_positions[0].is_active = 1;
        lm.perp_positions[0].market_id = 0x8002;
        lm.perp_positions[0].base_lots = 1;
        lm.set_contingent_perp_slot(0, true);
        lm.sync_active_masks();
    }
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                liq_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    {
        let lm = liq_m.write_pod_mut::<MarginAccount>();
        lm.perp_positions[0].is_active = 0;
        lm.perp_positions[0].market_id = 0;
        lm.perp_positions[0].base_lots = 0;
        lm.set_contingent_perp_slot(0, false);
        lm.sync_active_masks();
    }

    // 4) `or_margin` with active perp position whose MarketState is omitted -> MissingMarketState!
    {
        let lm = liq_m.write_pod_mut::<MarginAccount>();
        lm.perp_positions[0].is_active = 1;
        lm.perp_positions[0].market_id = market_id;
        lm.perp_positions[0].base_lots = 1;
        lm.perp_positions[0].quote_entry_micro_usdc = -100_000_000;
        lm.sync_active_masks();
    }
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                liq_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MissingMarketState as u32)
    );
    {
        let lm = liq_m.write_pod_mut::<MarginAccount>();
        lm.perp_positions[0].is_active = 0;
        lm.perp_positions[0].base_lots = 0;
        lm.perp_positions[0].quote_entry_micro_usdc = 0;
        lm.sync_active_masks();
    }

    // 5) Healthy negative-USDC conversion (`-$100` cash, `$1,000` mLP @ 35% haircut, healthy):
    //    MUST use `99.90%` (10 bps keeper incentive) of UNHAIRCUTTED `$1,000` NAV (`$999`),
    //    seizing ONLY ~100.1001M shares (~$100.10 fair NAV), NOT 153.85M shares ($153.85)!
    let pre_liq_usdc = liq_m.read_pod::<MarginAccount>().usdc_balance_micro;
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            liq_acct.as_account_info(),
            trader_m.as_account_info(),
            ce_acct.as_account_info(),
            mlp_rm.as_account_info(),
            mlp_tv.as_account_info(),
            liq_mlp_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            liq_m.as_account_info(),
        ],
        &ix_buf[..n_sz],
    )
    .unwrap();
    let seized_healthy = read_spl_balance(&liq_mlp_rec);
    assert!(
        (100_100_000..=100_101_000).contains(&seized_healthy),
        "healthy mLP conversion must charge 10 bps off unhaircutted NAV (~100.10M shares), got {seized_healthy}"
    );
    assert_eq!(trader_m.read_pod::<MarginAccount>().usdc_balance_micro, 0);
    assert_eq!(
        pre_liq_usdc - liq_m.read_pod::<MarginAccount>().usdc_balance_micro,
        100_000_000
    );

    // 6) [P0-1] Zero-NAV TrancheVault seizure by non-admin liquidator MUST fail InsufficientMargin!
    {
        let tv = mlp_tv.write_pod_mut::<TrancheVaultState>();
        tv.realized_equity_micro = 0;
        tv.total_shares = AlignedU128::from_u128(10_000_000_000_000);
        trader_m.write_pod_mut::<MarginAccount>().usdc_balance_micro = -50_000_000;
    }
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                mlp_rm.as_account_info(),
                mlp_tv.as_account_info(),
                liq_mlp_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InsufficientMargin as u32)
    );

    // [P0-1] & [P0-3] StructuredNoteSeries oracle spot isolation + expired/breaker seizure block:
    let (trader2_m_pk, trader2_m_bump) =
        derive_pda(&[SEED_MARGIN, &third_party_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let trader2_acct = SvmTestAccount::new(third_party_pk, [0u8; 32], true, true, 50_000_000, 0);
    let trader2_m =
        SvmTestAccount::new(trader2_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    {
        let tm2 = trader2_m.write_pod_mut::<MarginAccount>();
        tm2.discriminator = DISC_MARGIN_ACCOUNT;
        tm2.owner = third_party_pk;
        tm2.bump = trader2_m_bump;
        tm2.usdc_balance_micro = 100_000_000;
    }
    let note_mint_pk = [0x91u8; 32];
    let note_mint = make_spl_mint(note_mint_pk, 6, admin_pk, 1_000_000_000);
    let note_series = make_structured_note_series([0x92u8; 32], note_mint_pk, 1_000_000, 1);
    {
        // Configure as non-SOL BTC/alt feed (feed_id=77, risk_group_id=1) with expiry in future
        let d = note_series.data_mut();
        d[STRUCTURED_SERIES_LAZER_FEED_ID_OFFSET..STRUCTURED_SERIES_LAZER_FEED_ID_OFFSET + 4]
            .copy_from_slice(&77u32.to_le_bytes());
        d[STRUCTURED_SERIES_RISK_GROUP_ID_OFFSET] = 1;
        d[STRUCTURED_SERIES_EXPIRY_TS_OFFSET..STRUCTURED_SERIES_EXPIRY_TS_OFFSET + 8]
            .copy_from_slice(&(now_ts + 3_600).to_le_bytes());
    }
    let trader2_note_ata =
        make_spl_token_account([0x93u8; 32], note_mint_pk, third_party_pk, 500_000_000);
    let liq_note_ata = make_spl_token_account([0x94u8; 32], note_mint_pk, liq_pk, 0);
    let (ce2_pk, ce2_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &trader2_m_pk], &ID).unwrap();
    let (cv2_pk, cv2_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &note_mint_pk], &ID).unwrap();
    let ce2_acct = SvmTestAccount::new(ce2_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    let cv2_acct = SvmTestAccount::new(
        cv2_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );

    let mut pl_note = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_note.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_note.source_kind = COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL;
    pl_note.bump = ce2_bump;
    pl_note.vault_bump = cv2_bump;
    pl_note.amount = 100_000_000;
    let n_pln = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_note,
        &mut ix_buf,
    )
    .unwrap();

    // [P0-3a] Non-SOL feed_id=77 with NO matching core MarketState MUST NOT fall back to GlobalConfig[1]!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader2_acct.as_account_info(),
                trader2_m.as_account_info(),
                ce2_acct.as_account_info(),
                note_mint.as_account_info(),
                note_series.as_account_info(),
                trader2_note_ata.as_account_info(),
                cv2_acct.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_pln],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::OracleStaleOrInvalid as u32)
    );

    // [P0-3b] Permissionless micro-slab MarketState with fake $999,999 price & matching feed_id=77 MUST be rejected!
    let fake_mkt_id = 0x8077u16;
    let (fake_mkt_pk, fake_mkt_bump) =
        derive_pda(&[SEED_MARKET_STATE, &fake_mkt_id.to_le_bytes()], &ID).unwrap();
    let fake_micro_mkt =
        SvmTestAccount::new(fake_mkt_pk, ID, false, false, 5_000_000, MARKET_STATE_SIZE);
    {
        let fm = fake_micro_mkt.write_pod_mut::<MarketState>();
        fm.discriminator = DISC_MARKET_STATE;
        fm.market_id = fake_mkt_id;
        fm.bump = fake_mkt_bump;
        fm.market_status = MARKET_STATUS_ACTIVE;
        fm.instrument_kind = INSTRUMENT_LINEAR_PERP;
        fm.risk_group_id = 1;
        fm.pyth_lazer_feed_id = 77;
        fm.mark_price_q64 = AlignedI128::from_i128(999_999_000_000i128 << 64);
        fm.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
        fm._pad_dcr = MICRO_FLAG_ISOLATED as u16;
    }
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                trader2_acct.as_account_info(),
                trader2_m.as_account_info(),
                ce2_acct.as_account_info(),
                note_mint.as_account_info(),
                note_series.as_account_info(),
                trader2_note_ata.as_account_info(),
                cv2_acct.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
                fake_micro_mkt.as_account_info(),
            ],
            &ix_buf[..n_pln],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::OracleStaleOrInvalid as u32)
    );

    // [P0-3c] Genuine core active linear perp MarketState (feed_id=77, group=1, mark=$200) succeeds!
    let core_mkt_id = 7u16;
    let (core_mkt_pk, core_mkt_bump) =
        derive_pda(&[SEED_MARKET_STATE, &core_mkt_id.to_le_bytes()], &ID).unwrap();
    let core_mkt =
        SvmTestAccount::new(core_mkt_pk, ID, false, false, 5_000_000, MARKET_STATE_SIZE);
    {
        let cm = core_mkt.write_pod_mut::<MarketState>();
        cm.discriminator = DISC_MARKET_STATE;
        cm.market_id = core_mkt_id;
        cm.bump = core_mkt_bump;
        cm.market_status = MARKET_STATUS_ACTIVE;
        cm.instrument_kind = INSTRUMENT_LINEAR_PERP;
        cm.risk_group_id = 1;
        cm.pyth_lazer_feed_id = 77;
        cm.mark_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64); // $200 -> 2x ETN = $2.00/share
        cm.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
    }
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader2_acct.as_account_info(),
            trader2_m.as_account_info(),
            ce2_acct.as_account_info(),
            note_mint.as_account_info(),
            note_series.as_account_info(),
            trader2_note_ata.as_account_info(),
            cv2_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
            core_mkt.as_account_info(),
        ],
        &ix_buf[..n_pln],
    )
    .unwrap();
    // 100 ETN @ ($200 / $100 = $2.00) * 90% LTV = $180.00!
    assert_eq!(
        ce2_acct.read_pod::<CollateralExt>().collateral_value_micro,
        180_000_000
    );

    // [P0-1] Expired or circuit-breaker-tripped active StructuredNoteSeries MUST reject `0x4B:3` seizure!
    let mut seize_buf = [0u8; 64];
    let n_sz2 = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &seize_args,
        &mut seize_buf,
    )
    .unwrap();
    trader2_m.write_pod_mut::<MarginAccount>().usdc_balance_micro = -500_000_000;
    // Case A: circuit_breaker_tripped = 1 while status == 1
    note_series.data_mut()[STRUCTURED_SERIES_CIRCUIT_BREAKER_OFFSET] = 1;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(),
                trader2_m.as_account_info(),
                ce2_acct.as_account_info(),
                note_mint.as_account_info(),
                note_series.as_account_info(),
                liq_note_ata.as_account_info(),
                cv2_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
                core_mkt.as_account_info(),
            ],
            &seize_buf[..n_sz2],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidCollateralSource as u32)
    );
    // Case B: expired (`expiry_ts_s <= now_ts`) while status == 1
    {
        let d = note_series.data_mut();
        d[STRUCTURED_SERIES_CIRCUIT_BREAKER_OFFSET] = 0;
        d[STRUCTURED_SERIES_EXPIRY_TS_OFFSET..STRUCTURED_SERIES_EXPIRY_TS_OFFSET + 8]
            .copy_from_slice(&now_ts.to_le_bytes());
    }
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(),
                trader2_m.as_account_info(),
                ce2_acct.as_account_info(),
                note_mint.as_account_info(),
                note_series.as_account_info(),
                liq_note_ata.as_account_info(),
                cv2_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
                core_mkt.as_account_info(),
            ],
            &seize_buf[..n_sz2],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidCollateralSource as u32)
    );

    // [P2-1] `0x47:0` MUST enforce `tee_quorum_threshold.max(3)` even if config threshold is lowered to 1!
    let tee_signers: [[u8; 32]; 5] = [
        [0xE1u8; 32],
        [0xE2u8; 32],
        [0xE3u8; 32],
        [0xE4u8; 32],
        [0xE5u8; 32],
    ];
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.tee_enclave_signers = tee_signers;
        g.tee_quorum_threshold = 1; // Attempted downgrade below 3-of-5 floor!
    }
    let m_grad_id = 0x8099u16;
    let (m_grad_pk, m_grad_bump) =
        derive_pda(&[SEED_MARKET_STATE, &m_grad_id.to_le_bytes()], &ID).unwrap();
    let (s_grad_pk, s_grad_bump) = derive_pda(&[SEED_SLAB, &m_grad_id.to_le_bytes()], &ID).unwrap();
    let m_grad = SvmTestAccount::new(m_grad_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let s_grad = SvmTestAccount::new(s_grad_pk, ID, false, true, 10_000_000, ORDERBOOK_SLAB_SIZE);
    {
        let m = m_grad.write_pod_mut::<MarketState>();
        let s = s_grad.write_pod_mut::<OrderbookSlab>();
        m.discriminator = DISC_MARKET_STATE;
        m.market_id = m_grad_id;
        m.bump = m_grad_bump;
        m.market_status = MARKET_STATUS_ACTIVE;
        m.instrument_kind = INSTRUMENT_LINEAR_PERP;
        m.resolution_kind = RESOLUTION_PERPETUAL;
        m.orderbook_slab = s_grad_pk;
        m.d_eff_micro_usdc = 100_000_000_000;
        m.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
        s.header.discriminator = DISC_ORDERBOOK_SLAB;
        s.header.market_id = m_grad_id;
        s.header.bump = s_grad_bump;
        s.header.free_list_head = SENTINEL_SLOT;
        set_micro_mode(m, &mut s.header, MICRO_FLAG_ISOLATED);
        s.header.set_micro_grad_ckpt_count(MICRO_GRAD_MIN_CKPTS);
        s.header
            .set_micro_cum_real_fees_micro(MICRO_GRAD_MIN_REAL_FEES_MICRO);
        s.header.set_micro_bond_micro_usdc(500_000_000);
        s.header.set_micro_grad_last_ckpt_ts_s(now_ts as u32);
    }
    let sysvar_2of5 =
        make_grad_neff_sysvar_with_signers(&m_grad_pk, m_grad_id, 1_500, now_ts, &tee_signers[..2]);
    let n_grad_2 = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs::with_grad_dispersion(0, 1_500, now_ts),
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                liq_acct.as_account_info(),
                global_acct.as_account_info(),
                m_grad.as_account_info(),
                s_grad.as_account_info(),
                sysvar_2of5.as_account_info(),
            ],
            &ix_buf[..n_grad_2],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );
}

#[test]
fn test_stage2a_round3_final_svm_regressions() {
    use meridian_core::{
        payloads::PlaceMakerArgs,
        stage2_clearing::ANOMALY_WINDOW_SEC,
        stage2_payloads::{
            OPTION_TRADE_SUBOP_SETTLE_SERIES, WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY,
        },
        stage2_state::{
            OPTION_FLAG_SETTLE_FROZEN, OPTION_STATUS_EXPIRED_MARKED, OPTION_STATUS_SETTLED,
        },
        state::{MICRO_FLAG_GRADUATED, MICRO_MIN_MARKET_ID, ORDER_FLAG_POST_ONLY},
    };

    let admin_pk = [0xA1u8; 32];
    let trader_pk = [0xA2u8; 32];
    let liq_pk = [0xA3u8; 32];
    let clean_liq_pk = [0xA4u8; 32];
    let cpi_auth_pk = [0xA5u8; 32];
    let usdc_mint_pk = [0xA6u8; 32];
    let ins_vault_pk = [0xA7u8; 32];
    let now_ts = 1_760_000_000i64;
    let core_mkt_id = 1u16;
    let pre_micro_id = MICRO_MIN_MARKET_ID + 0x20;
    let grad_micro_id = MICRO_MIN_MARKET_ID + 0x21;

    let (admin_acct, global_acct, core_mkt_acct, _core_slab_acct, _mlp_acct) =
        init_global_and_perp_market(
            admin_pk,
            usdc_mint_pk,
            ins_vault_pk,
            now_ts,
            core_mkt_id,
            100_000_000,
        );
    let global_pk = *global_acct.as_account_info().key();

    let trader_acct = SvmTestAccount::new(trader_pk, [0u8; 32], true, true, 50_000_000, 0);
    let liq_acct = SvmTestAccount::new(liq_pk, [0u8; 32], true, true, 50_000_000, 0);
    let clean_liq_acct = SvmTestAccount::new(clean_liq_pk, [0u8; 32], true, true, 50_000_000, 0);
    let cpi_auth_acct = SvmTestAccount::new(cpi_auth_pk, [0u8; 32], true, true, 50_000_000, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 500_000_000_000);
    let ins_vault = make_spl_token_account(ins_vault_pk, usdc_mint_pk, global_pk, 50_000_000_000);
    let admin_usdc = make_spl_token_account([0xB1u8; 32], usdc_mint_pk, admin_pk, 50_000_000_000);
    let trader_usdc = make_spl_token_account([0xB2u8; 32], usdc_mint_pk, trader_pk, 10_000_000_000);
    let liq_usdc = make_spl_token_account([0xB3u8; 32], usdc_mint_pk, liq_pk, 10_000_000_000);

    let (senior_tv, sen_uv, sen_rm_opt, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        5_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let sen_rm = sen_rm_opt.unwrap();
    let sen_rm_pk = *sen_rm.as_account_info().key();

    let trader_sen_rec = make_spl_token_account([0xB4u8; 32], sen_rm_pk, trader_pk, 0);
    let liq_sen_rec = make_spl_token_account([0xB5u8; 32], sen_rm_pk, liq_pk, 0);
    let clean_liq_sen_rec = make_spl_token_account([0xB6u8; 32], sen_rm_pk, clean_liq_pk, 0);
    let mut ix_buf = [0u8; 512];

    // Deposit $1,000 into mUSD-Senior for trader & $200 for liq
    for (signer, usdc_ata, rec_ata, dep_amt) in [
        (&trader_acct, &trader_usdc, &trader_sen_rec, 1_000_000_000u64),
        (&liq_acct, &liq_usdc, &liq_sen_rec, 200_000_000u64),
    ] {
        let mut dep_s = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        dep_s.sub_op = TRANCHE_SUBOP_DEPOSIT;
        dep_s.tranche_kind = TRANCHE_MUSD_SENIOR;
        dep_s.amount_or_shares = dep_amt;
        let n_ds = encode_instruction_with_opcode(
            InstructionOpcode::ManageTrancheVault,
            &dep_s,
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                signer.as_account_info(),
                senior_tv.as_account_info(),
                usdc_ata.as_account_info(),
                sen_uv.as_account_info(),
                sen_rm.as_account_info(),
                rec_ata.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_ds],
        )
        .unwrap();
    }
    let trader_sen_shares = read_spl_balance(&trader_sen_rec);
    let liq_sen_shares = read_spl_balance(&liq_sen_rec);
    assert!(trader_sen_shares >= 999_000_000);
    assert!(liq_sen_shares >= 199_000_000);

    // Build pre-grad & graduated micro-slab Perp markets
    let make_micro_perp = |mkt_id: u16, micro_flags: u8| {
        let (mkt_pk, mkt_bump) =
            derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
        let (slab_pk, slab_bump) = derive_pda(&[SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
        let mkt = SvmTestAccount::new(mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
        let slab = SvmTestAccount::new(slab_pk, ID, false, true, 20_000_000, ORDERBOOK_SLAB_SIZE);
        {
            let m = mkt.write_pod_mut::<MarketState>();
            let s = slab.write_pod_mut::<OrderbookSlab>();
            m.discriminator = DISC_MARKET_STATE;
            m.market_id = mkt_id;
            m.bump = mkt_bump;
            m.market_status = MARKET_STATUS_ACTIVE;
            m.instrument_kind = INSTRUMENT_LINEAR_PERP;
            m.resolution_kind = RESOLUTION_PERPETUAL;
            m.risk_group_id = 0;
            m.lot_size_micro_usdc = 1_000_000;
            m.tick_size_micro_usdc = 1_000_000;
            m.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64);
            m.index_price_q64 = m.mark_price_q64;
            m.ema_price_300s_q64 = m.mark_price_q64;
            m.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
            m.d_eff_micro_usdc = 100_000_000_000;
            m.orderbook_slab = slab_pk;
            m.usdc_vault = ins_vault_pk;

            s.header.discriminator = DISC_ORDERBOOK_SLAB;
            s.header.market_id = mkt_id;
            s.header.market_key = mkt_pk;
            s.header.bump = slab_bump;
            s.header.instrument_kind = INSTRUMENT_LINEAR_PERP;
            s.header.tick_size_micro_usdc = 1_000_000;
            s.header.base_global_tick = 50;
            s.header.free_list_head = 0;
            s.header.best_bid_hint_tick = SENTINEL_SLOT;
            s.header.best_ask_hint_tick = SENTINEL_SLOT;
            s.orders[0].next_slot = SENTINEL_SLOT;
            s.header.set_micro_bond_micro_usdc(500_000_000);
            set_micro_mode(m, &mut s.header, micro_flags);
        }
        (mkt, slab)
    };
    let (pre_micro_mkt, pre_micro_slab) = make_micro_perp(pre_micro_id, MICRO_FLAG_ISOLATED);
    let (grad_micro_mkt, grad_micro_slab) =
        make_micro_perp(grad_micro_id, MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED);

    // Prepare MarginAccounts
    let (trader_m_pk, trader_m_bump) =
        derive_pda(&[SEED_MARGIN, &trader_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (liq_m_pk, liq_m_bump) =
        derive_pda(&[SEED_MARGIN, &liq_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (clean_liq_m_pk, clean_liq_m_bump) =
        derive_pda(&[SEED_MARGIN, &clean_liq_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let trader_m =
        SvmTestAccount::new(trader_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let liq_m = SvmTestAccount::new(liq_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let clean_liq_m = SvmTestAccount::new(
        clean_liq_m_pk,
        ID,
        false,
        true,
        5_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    for (acct, pk, owner, bump, bal) in [
        (&trader_m, trader_m_pk, trader_pk, trader_m_bump, 500_000_000i64),
        (&liq_m, liq_m_pk, liq_pk, liq_m_bump, 50_000_000_000i64),
        (
            &clean_liq_m,
            clean_liq_m_pk,
            clean_liq_pk,
            clean_liq_m_bump,
            50_000_000_000i64,
        ),
    ] {
        let m = acct.write_pod_mut::<MarginAccount>();
        m.discriminator = DISC_MARGIN_ACCOUNT;
        m.owner = owner;
        m.bump = bump;
        m.usdc_balance_micro = bal;
        m.set_margin_key_prefix(pubkey_prefix_u64(&pk));
    }

    let (ce_pk, ce_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &trader_m_pk], &ID).unwrap();
    let (ce_liq_pk, ce_liq_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &liq_m_pk], &ID).unwrap();
    let (cv_pk, cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &sen_rm_pk], &ID).unwrap();
    let ce_acct = SvmTestAccount::new(ce_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    let ce_liq_acct =
        SvmTestAccount::new(ce_liq_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    let cv_acct = SvmTestAccount::new(
        cv_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );

    let mut pl_args = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_args.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_args.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
    pl_args.bump = ce_bump;
    pl_args.vault_bump = cv_bump;
    pl_args.amount = trader_sen_shares;
    let n_pl = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_args,
        &mut ix_buf,
    )
    .unwrap();

    // -------------------------------------------------------------------------
    // 1. [P0] Micro-slab (pre-grad AND graduated) + CollateralExt mutual exclusion
    // -------------------------------------------------------------------------
    // 1a. `0x4B:0` Pledge rejected while holding pre-grad OR graduated micro-slab slot
    for bad_mkt_id in [pre_micro_id, grad_micro_id] {
        {
            let tm = trader_m.write_pod_mut::<MarginAccount>();
            tm.perp_positions[0].is_active = 1;
            tm.perp_positions[0].market_id = bad_mkt_id;
            tm.perp_positions[0].base_lots = 2;
            tm.perp_positions[0].quote_entry_micro_usdc = -200_000_000;
            tm.sync_active_masks();
        }
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    global_acct.as_account_info(),
                    trader_acct.as_account_info(),
                    trader_m.as_account_info(),
                    ce_acct.as_account_info(),
                    sen_rm.as_account_info(),
                    senior_tv.as_account_info(),
                    trader_sen_rec.as_account_info(),
                    cv_acct.as_account_info(),
                    tok_prog.as_account_info(),
                    sys_prog.as_account_info(),
                ],
                &ix_buf[..n_pl],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
        );
    }

    // Clear micro slot -> `0x4B:0` pledge now succeeds for both trader and liq
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.perp_positions[0].is_active = 0;
        tm.perp_positions[0].base_lots = 0;
        tm.perp_positions[0].quote_entry_micro_usdc = 0;
        tm.sync_active_masks();
    }
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            trader_m.as_account_info(),
            ce_acct.as_account_info(),
            sen_rm.as_account_info(),
            senior_tv.as_account_info(),
            trader_sen_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_pl],
    )
    .unwrap();
    assert!(trader_m.read_pod::<MarginAccount>().has_active_collateral_ext());

    let mut pl_liq = pl_args;
    pl_liq.bump = ce_liq_bump;
    pl_liq.amount = liq_sen_shares;
    let n_pl_liq = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_liq,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            liq_acct.as_account_info(),
            liq_m.as_account_info(),
            ce_liq_acct.as_account_info(),
            sen_rm.as_account_info(),
            senior_tv.as_account_info(),
            liq_sen_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_pl_liq],
    )
    .unwrap();

    // 1b. `0x30` PlaceMakerOrder on pre-grad AND graduated micro-slabs rejected while CollateralExt active
    let n_ord = encode_instruction_with_opcode(
        InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 50, // base_global_tick (50) + 50 = $100
            qty_lots: 1,
            client_id: 77,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    for (mkt_a, slab_a) in [
        (&pre_micro_mkt, &pre_micro_slab),
        (&grad_micro_mkt, &grad_micro_slab),
    ] {
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    trader_acct.as_account_info(),
                    global_acct.as_account_info(),
                    mkt_a.as_account_info(),
                    slab_a.as_account_info(),
                    trader_m.as_account_info(),
                ],
                &ix_buf[..n_ord],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
        );
    }

    // 1c. `0x42` Withdraw via `try_withdraw_with_collateral_ext` rejected if forged account holds micro-slab slot
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.usdc_balance_micro = 10_000_000; // $10 cash (< $100 IM -> enters try_withdraw_with_collateral_ext)
        tm.perp_positions[0].is_active = 1;
        tm.perp_positions[0].market_id = grad_micro_id;
        tm.perp_positions[0].risk_group_id = 0;
        tm.perp_positions[0].base_lots = 10;
        tm.perp_positions[0].quote_entry_micro_usdc = -1_000_000_000;
        tm.set_contingent_perp_slot(0, true);
        tm.sync_active_masks();
        grad_micro_mkt.write_pod_mut::<MarketState>().open_interest_lots = 10;
    }
    let n_wd = encode_instruction_with_opcode(
        InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 5_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                global_acct.as_account_info(),
                trader_m.as_account_info(),
                trader_usdc.as_account_info(),
                ins_vault.as_account_info(),
                tok_prog.as_account_info(),
                grad_micro_mkt.as_account_info(),
                ce_acct.as_account_info(),
                senior_tv.as_account_info(),
            ],
            &ix_buf[..n_wd],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 1d. `0x20` LiquidatePartialSpan on graduated micro-slab:
    //     - Liquidator WITH active CollateralExt is rejected (`UnauthorizedCaller`)
    //     - Forged liquidatee's CollateralExt (`~$900`) does NOT shield underwater micro-slab position!
    {
        let gm = grad_micro_mkt.write_pod_mut::<MarketState>();
        gm.mark_price_q64 = AlignedI128::from_i128(90_000_000i128 << 64); // -$100 uPnL, $10 cash -> underwater!
        gm.index_price_q64 = gm.mark_price_q64;
        gm.ema_price_300s_q64 = gm.mark_price_q64;
    }
    let mut liq_args = zeroed_pod_struct::<LiquidateArgs>();
    liq_args.max_lots = 10;
    let n_lq = encode_instruction_with_opcode(
        InstructionOpcode::LiquidatePartialSpan,
        &liq_args,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                liq_acct.as_account_info(),
                global_acct.as_account_info(),
                grad_micro_mkt.as_account_info(),
                grad_micro_slab.as_account_info(),
                trader_m.as_account_info(),
                liq_m.as_account_info(),
                ce_acct.as_account_info(),
                ce_liq_acct.as_account_info(),
                senior_tv.as_account_info(),
            ],
            &ix_buf[..n_lq],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Clean liquidator (no CollateralExt) successfully liquidates the micro-slab position despite `ce_acct` (~$900)!
    process_instruction(
        &ID,
        &[
            clean_liq_acct.as_account_info(),
            global_acct.as_account_info(),
            grad_micro_mkt.as_account_info(),
            grad_micro_slab.as_account_info(),
            trader_m.as_account_info(),
            clean_liq_m.as_account_info(),
            ce_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_lq],
    )
    .unwrap();
    assert!(trader_m.read_pod::<MarginAccount>().perp_positions[0].base_lots < 10);

    // -------------------------------------------------------------------------
    // 2. [P2] `0x4C` `OPTION_TRADE_SUBOP_SETTLE_SERIES` Cluster OI Clamp +
    //    [P2] `0x25:3` `WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY` Cooldown Timestamp
    // -------------------------------------------------------------------------
    let cluster_id = 31u64;
    let (cluster_pk, cluster_bump) =
        derive_pda(&[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()], &ID).unwrap();
    let cluster_acct = SvmTestAccount::new(
        cluster_pk,
        ID,
        false,
        true,
        2_000_000,
        CORRELATION_CLUSTER_SIZE,
    );
    let mut c_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    c_args.sub_op = RISK_SUBOP_INIT_CLUSTER;
    c_args.cluster_id = cluster_id;
    c_args.max_cluster_oi_micro = 500_000_000;
    c_args.bump = cluster_bump;
    let n_c = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &c_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_c],
    )
    .unwrap();

    let (ledger_pk, ledger_bump) = derive_pda(
        &[SEED_MARKET_RISK_LEDGER, &(core_mkt_id as u64).to_le_bytes()],
        &ID,
    )
    .unwrap();
    let ledger_acct = SvmTestAccount::new(
        ledger_pk,
        ID,
        false,
        true,
        2_000_000,
        MARKET_RISK_LEDGER_SIZE,
    );
    let mut l_args = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    l_args.sub_op = RISK_SUBOP_INIT_LEDGER;
    l_args.market_id = core_mkt_id as u64;
    l_args.cluster_id = cluster_id;
    l_args.market_tier = MARKET_TIER_BLUE_CHIP;
    l_args.d_eff_micro = 20_000_000_000_000; // $20M blue-chip minimum -> 8% anomaly cap = $1.6M
    l_args.bump = ledger_bump;
    let n_l = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &l_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            core_mkt_acct.as_account_info(),
            ledger_acct.as_account_info(),
            cluster_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_l],
    )
    .unwrap();

    // Init two option series (501 and 502) in cluster 31
    let init_series = |sid: u64| {
        let (spk, sbump) = derive_pda(&[SEED_OPTION_SERIES, &sid.to_le_bytes()], &ID).unwrap();
        let sacct = SvmTestAccount::new(spk, ID, false, true, 8_900_000, OPTION_SERIES_SIZE);
        let mut os = zeroed_pod_struct::<InitOptionSeriesArgs>();
        os.series_id = sid;
        os.underlying_market_id = core_mkt_id as u64;
        os.cluster_id = cluster_id;
        os.expiry_ts_s = now_ts + 7_200;
        os.notional_unit_micro = 1_000_000;
        os.max_series_oi_micro = 200_000_000;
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
        os.bump = sbump;
        let mut buf = [0u8; 512];
        let n =
            encode_instruction_with_opcode(InstructionOpcode::InitOptionSeries, &os, &mut buf)
                .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                sacct.as_account_info(),
                core_mkt_acct.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &buf[..n],
        )
        .unwrap();
        sacct
    };
    let series_a = init_series(501);
    let series_b = init_series(502);

    // Open 10M long + 10M short on series_a, and 50M long on series_b -> cluster OI = 70M
    for (s_acct, is_long, delta) in [
        (&series_a, 1u8, 10_000_000u64),
        (&series_a, 0u8, 10_000_000u64),
        (&series_b, 1u8, 50_000_000u64),
    ] {
        let mut op = zeroed_pod_struct::<TradeOrSettleOptionSeriesArgs>();
        op.sub_op = OPTION_TRADE_SUBOP_OPEN_CPI;
        op.is_long = is_long;
        op.notional_delta_micro = delta;
        let n = encode_instruction_with_opcode(
            InstructionOpcode::TradeOrSettleOptionSeries,
            &op,
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                s_acct.as_account_info(),
                ledger_acct.as_account_info(),
                cluster_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
    }
    assert_eq!(
        cluster_acct
            .read_pod::<CorrelationClusterState>()
            .cluster_oi_notional_micro,
        70_000_000
    );

    // Freeze series_a and call SETTLE_SERIES with vastly oversized notional_delta_micro
    {
        let sa = series_a.write_pod_mut::<OptionSeriesState>();
        sa.status = OPTION_STATUS_EXPIRED_MARKED;
        sa.flags |= OPTION_FLAG_SETTLE_FROZEN;
    }
    for (is_long, expected_cluster_oi) in [(1u8, 60_000_000u64), (0u8, 50_000_000u64)] {
        let mut st = zeroed_pod_struct::<TradeOrSettleOptionSeriesArgs>();
        st.sub_op = OPTION_TRADE_SUBOP_SETTLE_SERIES;
        st.is_long = is_long;
        st.notional_delta_micro = 999_000_000; // 100x larger than series_a OI!
        let n = encode_instruction_with_opcode(
            InstructionOpcode::TradeOrSettleOptionSeries,
            &st,
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                series_a.as_account_info(),
                ledger_acct.as_account_info(),
                cluster_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
        assert_eq!(
            cluster_acct
                .read_pod::<CorrelationClusterState>()
                .cluster_oi_notional_micro,
            expected_cluster_oi,
            "oversized settle delta must be clamped to series OI and never wipe sibling series OI"
        );
    }
    assert_eq!(
        series_a.read_pod::<OptionSeriesState>().status,
        OPTION_STATUS_SETTLED
    );

    // `0x25:3` WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY sets & clears `anomaly_cooldown_until_ts_s`
    let mut anom_on = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    anom_on.sub_op = WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY;
    anom_on.stress_mode_flag = 1;
    let n_aon = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &anom_on,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cluster_acct.as_account_info(),
            ledger_acct.as_account_info(),
        ],
        &ix_buf[..n_aon],
    )
    .unwrap();
    let l_on = ledger_acct.read_pod::<MarketRiskLedger>();
    assert_eq!(l_on.in_anomaly_cooldown, 1);
    assert_eq!(
        l_on.anomaly_cooldown_until_ts_s,
        now_ts + ANOMALY_WINDOW_SEC
    );
    assert_eq!(
        compute_effective_market_var_cap_micro(l_on, 5_000_000_000_000, now_ts + 10),
        1_600_000_000_000
    );

    let mut anom_off = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    anom_off.sub_op = WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY;
    anom_off.stress_mode_flag = 0;
    let n_aoff = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &anom_off,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cluster_acct.as_account_info(),
            ledger_acct.as_account_info(),
        ],
        &ix_buf[..n_aoff],
    )
    .unwrap();
    let l_off = ledger_acct.read_pod::<MarketRiskLedger>();
    assert_eq!(l_off.in_anomaly_cooldown, 0);
    assert_eq!(l_off.anomaly_cooldown_until_ts_s, 0);
    assert_eq!(
        compute_effective_market_var_cap_micro(l_off, 5_000_000_000_000, now_ts + 10),
        5_000_000_000_000
    );

    // -------------------------------------------------------------------------
    // 3. [P2] `0x4B:3` Healthy Negative-USDC Conversion Checks `realized_cash_micro < 0`
    // -------------------------------------------------------------------------
    // Reset trader_m and clean_liq_m to flat healthy state with locked_order_usdc_micro offsetting negative usdc_balance
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.perp_positions[0].is_active = 0;
        tm.perp_positions[0].base_lots = 0;
        tm.perp_positions[0].quote_entry_micro_usdc = 0;
        tm.perp_positions[0].realized_pnl_micro = 0;
        tm.set_contingent_perp_slot(0, false);
        tm.sync_active_masks();
        tm.usdc_balance_micro = -50_000_000;
        tm.locked_order_usdc_micro = 80_000_000; // realized_cash = +$30 >= 0!

        let lm = clean_liq_m.write_pod_mut::<MarginAccount>();
        lm.perp_positions[0].is_active = 0;
        lm.perp_positions[0].base_lots = 0;
        lm.perp_positions[0].quote_entry_micro_usdc = 0;
        lm.perp_positions[0].realized_pnl_micro = 0;
        lm.set_contingent_perp_slot(0, false);
        lm.sync_active_masks();
    }
    let mut seize = zeroed_pod_struct::<ManageCollateralExtArgs>();
    seize.sub_op = COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION;
    let n_sz = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &seize,
        &mut ix_buf,
    )
    .unwrap();
    // Healthy with net-positive realized cash (`-50 + 80 = +30 >= 0`) MUST reject AccountHealthy!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                clean_liq_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                sen_rm.as_account_info(),
                senior_tv.as_account_info(),
                clean_liq_sen_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                clean_liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::AccountHealthy as u32)
    );

    // Healthy with net-negative realized cash (`-100 + 60 = -$40 < 0`) converts ONLY ~$40 (NOT $100)!
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.usdc_balance_micro = -100_000_000;
        tm.locked_order_usdc_micro = 60_000_000;
    }
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            clean_liq_acct.as_account_info(),
            trader_m.as_account_info(),
            ce_acct.as_account_info(),
            sen_rm.as_account_info(),
            senior_tv.as_account_info(),
            clean_liq_sen_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            clean_liq_m.as_account_info(),
        ],
        &ix_buf[..n_sz],
    )
    .unwrap();
    let credited = trader_m.read_pod::<MarginAccount>().usdc_balance_micro - (-100_000_000);
    assert!(
        (39_900_000..=40_100_000).contains(&credited),
        "healthy conversion must cap at realized_cash deficit ($40), got {credited}"
    );
    assert!(ce_acct.read_pod::<CollateralExt>().pledged_amount > 900_000_000);
}

#[test]
fn test_stage2a_round4_final_closer_svm_regressions() {
    use meridian_core::{
        oracle::init_market_and_slab,
        payloads::{CancelOrderArgs, InitMarketArgs, PlaceMakerArgs},
        state::{ORDER_FLAG_ACTIVE, ORDER_FLAG_POST_ONLY},
    };

    let admin_pk = [0xD1u8; 32];
    let trader_pk = [0xD2u8; 32];
    let liq_pk = [0xD3u8; 32];
    let delegate_pk = [0xD4u8; 32];
    let third_pk = [0xD5u8; 32];
    let keeper_pk = [0xD6u8; 32];
    let usdc_mint_pk = [0xD7u8; 32];
    let ins_vault_pk = [0xD8u8; 32];
    let now_ts = 1_760_000_000i64;
    let core_mkt_id = 1u16;

    let (admin_acct, global_acct, core_mkt_acct, core_slab_acct, _mlp_acct) =
        init_global_and_perp_market(
            admin_pk,
            usdc_mint_pk,
            ins_vault_pk,
            now_ts,
            core_mkt_id,
            100_000_000,
        );
    let global_pk = *global_acct.as_account_info().key();
    let core_mkt_pk = *core_mkt_acct.as_account_info().key();
    let core_slab_pk = *core_slab_acct.as_account_info().key();
    let core_mkt_bump = core_mkt_acct.read_pod::<MarketState>().bump;
    let core_slab_bump = core_slab_acct.read_pod::<OrderbookSlab>().header.bump;

    // Canonically initialize core Perp market & slab so 0x30/0x10 work end-to-end
    {
        core_mkt_acct.data_mut().fill(0);
        core_slab_acct.data_mut().fill(0);
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        let m = core_mkt_acct.write_pod_mut::<MarketState>();
        let s = core_slab_acct.write_pod_mut::<OrderbookSlab>();
        init_market_and_slab(
            g,
            m,
            s,
            core_mkt_pk,
            core_slab_pk,
            ins_vault_pk,
            [0u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: core_mkt_id,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: core_mkt_bump,
                vault_bump: 250,
                slab_bump: core_slab_bump,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 1,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: 0,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 100, // $100
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
        )
        .unwrap();
    }

    let trader_acct = SvmTestAccount::new(trader_pk, [0u8; 32], true, true, 50_000_000, 0);
    let liq_acct = SvmTestAccount::new(liq_pk, [0u8; 32], true, true, 50_000_000, 0);
    let delegate_acct = SvmTestAccount::new(delegate_pk, [0u8; 32], true, true, 50_000_000, 0);
    let keeper_acct = SvmTestAccount::new(keeper_pk, [0u8; 32], true, true, 50_000_000, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 500_000_000_000);
    let _ins_vault = make_spl_token_account(ins_vault_pk, usdc_mint_pk, global_pk, 50_000_000_000);
    let admin_usdc = make_spl_token_account([0xE1u8; 32], usdc_mint_pk, admin_pk, 50_000_000_000);
    let trader_usdc = make_spl_token_account([0xE2u8; 32], usdc_mint_pk, trader_pk, 10_000_000_000);

    let (senior_tv, sen_uv, sen_rm_opt, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        5_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let sen_rm = sen_rm_opt.unwrap();
    let sen_rm_pk = *sen_rm.as_account_info().key();

    let trader_sen_rec = make_spl_token_account([0xE3u8; 32], sen_rm_pk, trader_pk, 0);
    let liq_sen_rec = make_spl_token_account([0xE4u8; 32], sen_rm_pk, liq_pk, 0);
    let delegate_sen_rec = make_spl_token_account([0xE5u8; 32], sen_rm_pk, delegate_pk, 0);
    let third_sen_rec = make_spl_token_account([0xE6u8; 32], sen_rm_pk, third_pk, 0);
    let mut ix_buf = [0u8; 512];

    // Deposit $1,000 into mUSD-Senior for trader
    let mut dep_s = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_s.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_s.tranche_kind = TRANCHE_MUSD_SENIOR;
    dep_s.amount_or_shares = 1_000_000_000;
    let n_ds = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &dep_s,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            senior_tv.as_account_info(),
            trader_usdc.as_account_info(),
            sen_uv.as_account_info(),
            sen_rm.as_account_info(),
            trader_sen_rec.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_ds],
    )
    .unwrap();
    let trader_sen_shares = read_spl_balance(&trader_sen_rec);
    assert!(trader_sen_shares >= 999_000_000);

    // Prepare MarginAccounts for trader and liquidator (with session delegate armed on liq_m)
    let (trader_m_pk, trader_m_bump) =
        derive_pda(&[SEED_MARGIN, &trader_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (liq_m_pk, liq_m_bump) =
        derive_pda(&[SEED_MARGIN, &liq_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let trader_m =
        SvmTestAccount::new(trader_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let liq_m = SvmTestAccount::new(liq_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    {
        let tm = trader_m.write_pod_mut::<MarginAccount>();
        tm.discriminator = DISC_MARGIN_ACCOUNT;
        tm.owner = trader_pk;
        tm.bump = trader_m_bump;
        tm.usdc_balance_micro = 500_000_000;
        tm.set_margin_key_prefix(pubkey_prefix_u64(&trader_m_pk));

        let lm = liq_m.write_pod_mut::<MarginAccount>();
        lm.discriminator = DISC_MARGIN_ACCOUNT;
        lm.owner = liq_pk;
        lm.delegate = delegate_pk;
        lm.bump = liq_m_bump;
        lm.usdc_balance_micro = 50_000_000_000;
        lm.set_margin_key_prefix(pubkey_prefix_u64(&liq_m_pk));
    }

    // Pledge trader's $1,000 mUSD-Senior ($900 haircutted CollateralExt value)
    let (ce_pk, ce_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &trader_m_pk], &ID).unwrap();
    let (cv_pk, cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &sen_rm_pk], &ID).unwrap();
    let ce_acct = SvmTestAccount::new(ce_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    let cv_acct = SvmTestAccount::new(
        cv_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let mut pl_args = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_args.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_args.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
    pl_args.bump = ce_bump;
    pl_args.vault_bump = cv_bump;
    pl_args.amount = trader_sen_shares;
    let n_pl = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            trader_acct.as_account_info(),
            trader_m.as_account_info(),
            ce_acct.as_account_info(),
            sen_rm.as_account_info(),
            senior_tv.as_account_info(),
            trader_sen_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_pl],
    )
    .unwrap();
    assert!(trader_m.read_pod::<MarginAccount>().has_active_collateral_ext());

    // -------------------------------------------------------------------------
    // 1. [P1-1] `0x4B:3` `coll_ext_seize_on_liquidation` — Strict Owner Only
    // -------------------------------------------------------------------------
    trader_m.write_pod_mut::<MarginAccount>().usdc_balance_micro = -40_000_000; // -$40 eligible for conversion
    let mut seize = zeroed_pod_struct::<ManageCollateralExtArgs>();
    seize.sub_op = COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION;
    let n_sz = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &seize,
        &mut ix_buf,
    )
    .unwrap();

    // 1a. Session delegate signing with delegate-owned dest_ata -> UnauthorizedCaller!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                delegate_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                sen_rm.as_account_info(),
                senior_tv.as_account_info(),
                delegate_sen_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 1b. Session delegate signing even with owner-owned dest_ata -> UnauthorizedCaller!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                delegate_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                sen_rm.as_account_info(),
                senior_tv.as_account_info(),
                liq_sen_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 1c. Strict owner signing with third-party dest_ata -> UnauthorizedCaller!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                liq_acct.as_account_info(),
                trader_m.as_account_info(),
                ce_acct.as_account_info(),
                sen_rm.as_account_info(),
                senior_tv.as_account_info(),
                third_sen_rec.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                liq_m.as_account_info(),
            ],
            &ix_buf[..n_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 1d. Strict owner signing with owner-owned dest_ata -> SUCCEEDS!
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            liq_acct.as_account_info(),
            trader_m.as_account_info(),
            ce_acct.as_account_info(),
            sen_rm.as_account_info(),
            senior_tv.as_account_info(),
            liq_sen_rec.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            liq_m.as_account_info(),
        ],
        &ix_buf[..n_sz],
    )
    .unwrap();
    assert!(read_spl_balance(&liq_sen_rec) > 0);
    assert_eq!(read_spl_balance(&delegate_sen_rec), 0);
    assert_eq!(read_spl_balance(&third_sen_rec), 0);

    // -------------------------------------------------------------------------
    // 2. [P2-1] `0x10` (`verify_cancel_authority`) CollateralExt Anti-Omission Parity
    // -------------------------------------------------------------------------
    // Give trader cash to post a resting Perp order on core_mkt_acct
    trader_m.write_pod_mut::<MarginAccount>().usdc_balance_micro = 200_000_000;
    let tick_100 = (100 - core_slab_acct.read_pod::<OrderbookSlab>().header.base_global_tick) as u16;
    let n_ord = encode_instruction_with_opcode(
        InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 0, // Ask
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 1,
            client_id: 707,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            global_acct.as_account_info(),
            core_mkt_acct.as_account_info(),
            core_slab_acct.as_account_info(),
            trader_m.as_account_info(),
        ],
        &ix_buf[..n_ord],
    )
    .unwrap();

    let (slot_idx, order_id) = {
        let s = core_slab_acct.read_pod::<OrderbookSlab>();
        assert_eq!(s.header.active_order_count, 1);
        s.orders
            .iter()
            .enumerate()
            .find_map(|(i, o)| {
                if (o.flags & ORDER_FLAG_ACTIVE) != 0 {
                    Some((i as u16, o.client_order_id))
                } else {
                    None
                }
            })
            .expect("active resting order")
    };

    // Simulate negative USDC balance (-$50) while still very healthy via ~$860 remaining CollateralExt!
    trader_m.write_pod_mut::<MarginAccount>().usdc_balance_micro = -50_000_000;

    let n_cancel = encode_instruction_with_opcode(
        InstructionOpcode::CancelOrder,
        &CancelOrderArgs {
            order_slot_idx: slot_idx,
            order_id,
        },
        &mut ix_buf,
    )
    .unwrap();

    // 2a. Keeper omits CollateralExt -> MUST fail MissingCollateralExt!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                core_mkt_acct.as_account_info(),
                core_slab_acct.as_account_info(),
                trader_m.as_account_info(),
                global_acct.as_account_info(),
            ],
            &ix_buf[..n_cancel],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MissingCollateralExt as u32)
    );

    // 2b. Keeper supplies CollateralExt + TrancheVaultState -> healthy maker MUST reject UnauthorizedCaller!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                keeper_acct.as_account_info(),
                core_mkt_acct.as_account_info(),
                core_slab_acct.as_account_info(),
                trader_m.as_account_info(),
                global_acct.as_account_info(),
                ce_acct.as_account_info(),
                senior_tv.as_account_info(),
            ],
            &ix_buf[..n_cancel],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(
        core_slab_acct
            .read_pod::<OrderbookSlab>()
            .header
            .active_order_count,
        1
    );

    // 2c. Maker genuinely bankrupt even WITH CollateralExt (-$1,000 USDC vs ~$860 CollateralExt):
    //     Keeper passing CollateralExt + TrancheVaultState MUST succeed cleanly!
    trader_m.write_pod_mut::<MarginAccount>().usdc_balance_micro = -1_000_000_000;
    process_instruction(
        &ID,
        &[
            keeper_acct.as_account_info(),
            core_mkt_acct.as_account_info(),
            core_slab_acct.as_account_info(),
            trader_m.as_account_info(),
            global_acct.as_account_info(),
            ce_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_cancel],
    )
    .unwrap();
    assert_eq!(
        core_slab_acct
            .read_pod::<OrderbookSlab>()
            .header
            .active_order_count,
        0
    );
}

#[test]
fn test_stage3_mtuve_epoch_rotation_physical_spl_waterfall_and_senior_covenants() {
    let admin_pk = [0x01u8; 32];
    let alice_pk = [0x02u8; 32];
    let bob_pk = [0x03u8; 32];
    let usdc_mint_pk = [0x04u8; 32];
    let ins_vault_pk = [0x07u8; 32];
    let now_ts = 1_770_000_000i64;

    let (admin_acct, global_acct, mkt_acct, _slab, _legacy_mlp) =
        init_global_and_perp_market(admin_pk, usdc_mint_pk, ins_vault_pk, now_ts, 1, 150_000_000);
    let alice_acct = SvmTestAccount::new(alice_pk, [0u8; 32], true, true, 50_000_000, 0);
    let bob_acct = SvmTestAccount::new(bob_pk, [0u8; 32], true, true, 50_000_000, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 100_000_000_000_000);
    let ins_vault = make_spl_token_account(
        ins_vault_pk,
        usdc_mint_pk,
        *global_acct.as_account_info().key(),
        10_000_000_000, // $10k pre-funded in insurance vault for insurance-sourced yield test
    );
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .set_protocol_usdc_float_cents(1_000_000); // $10,000 in $0.01 units matching ins_vault
    let admin_usdc =
        make_spl_token_account([0x51u8; 32], usdc_mint_pk, admin_pk, 50_000_000_000_000);
    let alice_usdc = make_spl_token_account([0x52u8; 32], usdc_mint_pk, alice_pk, 5_000_000_000);
    let bob_usdc = make_spl_token_account([0x53u8; 32], usdc_mint_pk, bob_pk, 5_000_000_000);

    // 1. [S3-P2-1] Init all 4 tranches & verify exact Blueprint §4.2 defaults + SITG 30% basis reserve
    let (sitg_tv, sitg_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_SITG,
        0,
        0,
        0,
        5_000_000_000_000, // $5M SITG -> $1.5M ring-fenced Senior Basis Reserve
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (tail_tv, tail_uv, tail_rm_opt, tail_qe_opt) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MTAIL,
        1,
        0,
        0,
        0, // Alice will deposit fresh into mTAIL so we can test full wipe -> epoch mint rotation
        None,
        [0u8; 32],
        [0u8; 32],
    );
    let tail_rm_e0 = tail_rm_opt.unwrap();
    let tail_qe_e0 = tail_qe_opt.unwrap();
    let (mlp_tv, mlp_uv, _mlp_rm, _mlp_qe) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MLP,
        1,
        0,
        0,
        3_300_000_000, // $3,300 mLP
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (senior_tv, senior_uv, _sen_rm, _sen_qe) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        5_000_000_000, // $5,000 Senior
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );

    assert_eq!(
        sitg_tv
            .read_pod::<TrancheVaultState>()
            .sitg_basis_reserve_micro,
        1_500_000_000_000
    );
    assert_eq!(
        tail_tv.read_pod::<TrancheVaultState>().max_single_market_loss_bps,
        250
    );
    assert_eq!(
        mlp_tv.read_pod::<TrancheVaultState>().global_dd_halt_bps,
        1_500
    );
    assert_eq!(
        senior_tv.read_pod::<TrancheVaultState>().max_util_cap_bps,
        2_820
    );

    // 2. [S3R2-P0-1 + S3R2-P0-2] 4-tranche batch ROUTE_YIELD from admin_usdc (ins_vault FORBIDDEN even for admin!)
    //    + SETTLE_SENIOR_BASIS (+/-) with exact 1:1 SPL conservation!
    let mut ix_buf = [0u8; 512];
    let ins_pre = read_spl_balance(&ins_vault);
    let admin_pre = read_spl_balance(&admin_usdc);
    let sitg_pre = read_spl_balance(&sitg_uv);
    let tail_pre = read_spl_balance(&tail_uv);
    let mlp_pre = read_spl_balance(&mlp_uv);
    let sen_pre = read_spl_balance(&senior_uv);

    let mut ry4 = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    ry4.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
    ry4.amount_micro = 1_000_000_000; // $1,000 split 15% / 20% / 55% / 10%
    let n_ry4 = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &ry4,
        &mut ix_buf,
    )
    .unwrap();
    // Even admin MUST NOT source 0x25:1 yield from omnibus global.insurance_vault!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                sitg_tv.as_account_info(),
                tail_tv.as_account_info(),
                mlp_tv.as_account_info(),
                senior_tv.as_account_info(),
                ins_vault.as_account_info(),
                sitg_uv.as_account_info(),
                tail_uv.as_account_info(),
                mlp_uv.as_account_info(),
                senior_uv.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_ry4],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(read_spl_balance(&ins_vault), ins_pre);
    assert_eq!(
        global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_cents(),
        1_000_000
    );

    // Funding 0x25:1 from admin_usdc (external caller ATA) succeeds with exact 15/20/55/10% split!
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            senior_tv.as_account_info(),
            admin_usdc.as_account_info(),
            sitg_uv.as_account_info(),
            tail_uv.as_account_info(),
            mlp_uv.as_account_info(),
            senior_uv.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_ry4],
    )
    .unwrap();
    assert_eq!(admin_pre - read_spl_balance(&admin_usdc), 1_000_000_000);
    assert_eq!(read_spl_balance(&ins_vault), ins_pre);
    assert_eq!(read_spl_balance(&sitg_uv) - sitg_pre, 150_000_000);
    assert_eq!(read_spl_balance(&tail_uv) - tail_pre, 200_000_000);
    assert_eq!(read_spl_balance(&mlp_uv) - mlp_pre, 550_000_000);
    assert_eq!(read_spl_balance(&senior_uv) - sen_pre, 100_000_000);

    // Negative -$187.5K Senior basis shock -> covered 100% by SITG Basis Reserve -> routes to ins_vault!
    let sitg_b_pre = read_spl_balance(&sitg_uv);
    let sen_b_pre = read_spl_balance(&senior_uv);
    let ins_b_pre = read_spl_balance(&ins_vault);
    let mut sb_neg = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb_neg.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb_neg.basis_pnl_micro = -187_500_000_000;
    let n_sbn = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_neg,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            senior_tv.as_account_info(),
            sitg_uv.as_account_info(),
            senior_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_sbn],
    )
    .unwrap();
    assert_eq!(sitg_b_pre - read_spl_balance(&sitg_uv), 187_500_000_000);
    assert_eq!(read_spl_balance(&senior_uv), sen_b_pre);
    assert_eq!(read_spl_balance(&ins_vault) - ins_b_pre, 187_500_000_000);
    assert_eq!(
        senior_tv.read_pod::<TrancheVaultState>().realized_equity_micro,
        5_100_000_000 // $0.00 Senior loss & exact 1:1 SPL parity!
    );
    assert_eq!(read_spl_balance(&senior_uv), 5_100_000_000);

    // Positive +$50 Senior basis gain MUST reject global.insurance_vault even for admin,
    // and transfer real SPL USDC from admin_usdc -> senior_uv!
    let sen_g_pre = read_spl_balance(&senior_uv);
    let mut sb_pos = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb_pos.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb_pos.basis_pnl_micro = 50_000_000;
    let n_sbp = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_pos,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                sitg_tv.as_account_info(),
                senior_tv.as_account_info(),
                sitg_uv.as_account_info(),
                senior_uv.as_account_info(),
                ins_vault.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_sbp],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Missing payer SPL account MUST fail NotEnoughAccountKeys
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                sitg_tv.as_account_info(),
                senior_tv.as_account_info(),
                sitg_uv.as_account_info(),
                senior_uv.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_sbp],
        )
        .unwrap_err(),
        ProgramError::NotEnoughAccountKeys
    );
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            senior_tv.as_account_info(),
            sitg_uv.as_account_info(),
            senior_uv.as_account_info(),
            admin_usdc.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_sbp],
    )
    .unwrap();
    assert_eq!(read_spl_balance(&senior_uv) - sen_g_pre, 50_000_000);

    // 3. [S3-P0-1] Post-wipe share_epoch mint rotation on mTAIL
    //    Alice deposits $800 -> total mTAIL equity = $1,000, queues half for withdraw, then mTAIL wipes to $0!
    let tail_rm_e0_pk = *tail_rm_e0.as_account_info().key();
    let alice_tail_e0 = make_spl_token_account([0x54u8; 32], tail_rm_e0_pk, alice_pk, 0);
    let mut dep_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_a.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_a.tranche_kind = TRANCHE_MTAIL;
    dep_a.amount_or_shares = 800_000_000;
    let n_da = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &dep_a,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            alice_acct.as_account_info(),
            tail_tv.as_account_info(),
            alice_usdc.as_account_info(),
            tail_uv.as_account_info(),
            tail_rm_e0.as_account_info(),
            alice_tail_e0.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_da],
    )
    .unwrap();
    let alice_e0_shares = read_spl_balance(&alice_tail_e0);
    assert!(alice_e0_shares > 0);

    // Alice queues half of her epoch-0 shares in Ticket #1 (keeps other half unqueued in wallet!)
    let tail_tv_pk = *tail_tv.as_account_info().key();
    let (t1_pk, t1_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tail_tv_pk, &alice_pk, &1u64.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let t1_acct = SvmTestAccount::new(t1_pk, ID, false, true, 2_000_000, WITHDRAW_TICKET_SIZE);
    let mut rw_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw_a.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw_a.tranche_kind = TRANCHE_MTAIL;
    rw_a.ticket_id = 1;
    rw_a.amount_or_shares = alice_e0_shares / 2;
    rw_a.bump = t1_bump;
    let n_rwa = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rw_a,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            alice_acct.as_account_info(),
            tail_tv.as_account_info(),
            t1_acct.as_account_info(),
            alice_tail_e0.as_account_info(),
            tail_qe_e0.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_rwa],
    )
    .unwrap();

    // Init Cluster + Blue-Chip Ledger and wipe mTAIL equity to $0 via 0x25 AbsorbBadDebt!
    let cluster_id = 91u64;
    let (cl_pk, cl_b) =
        derive_pda(&[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()], &ID).unwrap();
    let (lg_pk, lg_b) =
        derive_pda(&[SEED_MARKET_RISK_LEDGER, &1u64.to_le_bytes()], &ID).unwrap();
    let cl_acct =
        SvmTestAccount::new(cl_pk, ID, false, true, 2_000_000, CORRELATION_CLUSTER_SIZE);
    let lg_acct = SvmTestAccount::new(lg_pk, ID, false, true, 2_000_000, MARKET_RISK_LEDGER_SIZE);
    let mut ca = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    ca.sub_op = RISK_SUBOP_INIT_CLUSTER;
    ca.cluster_id = cluster_id;
    ca.bump = cl_b;
    let n_ca = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &ca,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cl_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_ca],
    )
    .unwrap();
    let mut la = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    la.sub_op = RISK_SUBOP_INIT_LEDGER;
    la.market_id = 1;
    la.cluster_id = cluster_id;
    la.market_tier = MARKET_TIER_BLUE_CHIP;
    la.d_eff_micro = 50_000_000_000_000;
    la.bump = lg_b;
    let n_la = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &la,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mkt_acct.as_account_info(),
            lg_acct.as_account_info(),
            cl_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_la],
    )
    .unwrap();

    // Temporarily cap SITG at 0 and lift mTAIL single-mkt/cluster/dd caps to simulate full mTAIL wipe to $0
    sitg_tv.write_pod_mut::<TrancheVaultState>().max_single_market_loss_bps = 0;
    {
        let tv = tail_tv.write_pod_mut::<TrancheVaultState>();
        tv.max_single_market_loss_bps = 10_000;
        tv.max_cluster_loss_bps = 10_000;
        tv.global_dd_halt_bps = 10_000;
    }
    let ins_before_wipe = read_spl_balance(&ins_vault);
    let mut bd_wipe = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd_wipe.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd_wipe.market_id = 1;
    bd_wipe.cluster_id = cluster_id;
    bd_wipe.amount_micro = 1_000_000_000; // wipes all $1,000 in mTAIL!
    let n_bw = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_wipe,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            lg_acct.as_account_info(),
            cl_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            sitg_uv.as_account_info(),
            tail_uv.as_account_info(),
            mlp_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_bw],
    )
    .unwrap();
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().realized_equity_micro, 0);
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().allow_deposit, 0);
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().share_epoch, 1);
    assert_eq!(read_spl_balance(&tail_uv), 0);
    assert_eq!(read_spl_balance(&ins_vault) - ins_before_wipe, 1_000_000_000);

    // Deposit into wiped un-rotated epoch MUST fail DepositsDisabled!
    let mut dep_e0_buf = [0u8; 256];
    let n_da_e0 = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &dep_a,
        &mut dep_e0_buf,
    )
    .unwrap();
    let bob_tail_e0 = make_spl_token_account([0x55u8; 32], tail_rm_e0_pk, bob_pk, 0);
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                bob_acct.as_account_info(),
                tail_tv.as_account_info(),
                bob_usdc.as_account_info(),
                tail_uv.as_account_info(),
                tail_rm_e0.as_account_info(),
                bob_tail_e0.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &dep_e0_buf[..n_da_e0],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DepositsDisabled as u32)
    );

    // RequestWithdraw on wiped vault MUST fail InsufficientVaultLiquidity!
    let (t2_pk, t2_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tail_tv_pk, &alice_pk, &2u64.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let t2_acct = SvmTestAccount::new(t2_pk, ID, false, true, 2_000_000, WITHDRAW_TICKET_SIZE);
    rw_a.ticket_id = 2;
    rw_a.bump = t2_bump;
    let n_rwa2 = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rw_a,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                alice_acct.as_account_info(),
                tail_tv.as_account_info(),
                t2_acct.as_account_info(),
                alice_tail_e0.as_account_info(),
                tail_qe_e0.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_rwa2],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InsufficientVaultLiquidity as u32)
    );

    // Derive fresh epoch-1 mint & escrow PDAs; rotation BEFORE pruning Ticket #1 MUST fail!
    let (tail_rm_e1_pk, tail_rm_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_RECEIPT_MINT,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (tail_qe_e1_pk, tail_qe_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_QUEUE_ESCROW,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let tail_rm_e1 = SvmTestAccount::new(
        tail_rm_e1_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_MINT_LEN,
    );
    let tail_qe_e1 = SvmTestAccount::new(
        tail_qe_e1_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let mut rot = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rot.sub_op = TRANCHE_SUBOP_ROTATE_EPOCH_MINT;
    rot.tranche_kind = TRANCHE_MTAIL;
    rot.bump = tail_rm_e1_b;
    rot._pad[0] = tail_qe_e1_b;
    let n_rot = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rot,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                tail_tv.as_account_info(),
                tail_rm_e1.as_account_info(),
                tail_qe_e1.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_rot],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
    );

    // Prune stale Ticket #1 -> succeeds, burns stale epoch-0 escrow!
    let mut pr_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    pr_a.sub_op = TRANCHE_SUBOP_PRUNE_STALE_OR_DUST;
    pr_a.tranche_kind = TRANCHE_MTAIL;
    let n_pra = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &pr_a,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            tail_tv.as_account_info(),
            t1_acct.as_account_info(),
            tail_qe_e0.as_account_info(),
            tail_rm_e0.as_account_info(),
            tail_uv.as_account_info(),
            alice_usdc.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_pra],
    )
    .unwrap();
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().total_tickets_active, 0);
    assert_eq!(read_spl_balance(&tail_qe_e0), 0);

    // Now 0x35:6 ROTATE_EPOCH_MINT succeeds!
    let n_rot2 = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rot,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            tail_tv.as_account_info(),
            tail_rm_e1.as_account_info(),
            tail_qe_e1.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_rot2],
    )
    .unwrap();
    let tv_rot = tail_tv.read_pod::<TrancheVaultState>();
    assert_eq!(tv_rot.receipt_mint, tail_rm_e1_pk);
    assert_eq!(tv_rot.queue_escrow_ata, tail_qe_e1_pk);
    assert_eq!(tv_rot.active_mint_epoch, 1);
    assert_eq!(tv_rot.total_shares.to_u128(), 0);
    assert_eq!(tv_rot.allow_deposit, 1);

    // Fresh depositor Bob deposits $500 into epoch-1 mint -> mints exact 1:1 500_000_000 shares!
    let bob_tail_e1 = make_spl_token_account([0x56u8; 32], tail_rm_e1_pk, bob_pk, 0);
    let mut dep_b = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_b.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_b.tranche_kind = TRANCHE_MTAIL;
    dep_b.amount_or_shares = 500_000_000;
    let n_db = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &dep_b,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            bob_acct.as_account_info(),
            tail_tv.as_account_info(),
            bob_usdc.as_account_info(),
            tail_uv.as_account_info(),
            tail_rm_e1.as_account_info(),
            bob_tail_e1.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_db],
    )
    .unwrap();
    assert_eq!(read_spl_balance(&bob_tail_e1), 500_000_000);
    assert_eq!(read_spl_balance(&tail_uv), 500_000_000);

    // Alice tries to use her unqueued epoch-0 SPL receipt tokens to drain Bob's fresh USDC -> PERMANENTLY REJECTED (CollateralMintMismatch)!
    let n_rwa2_retry = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rw_a,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                alice_acct.as_account_info(),
                tail_tv.as_account_info(),
                t2_acct.as_account_info(),
                alice_tail_e0.as_account_info(),
                tail_qe_e1.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_rwa2_retry],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::CollateralMintMismatch as u32)
    );

    // 4. Blueprint §4 Senior 72h EMA T-Bill Switch + SOL Basis & mLP Credit-Line Covenants
    //    Push Senior EMA to 200 bps (< 420) via 0x35:5 ticket_id=2 -> T-bill mode ON!
    let mut ema_low = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    ema_low.sub_op = TRANCHE_SUBOP_UPDATE_GATE_AND_IV;
    ema_low.tranche_kind = TRANCHE_MUSD_SENIOR;
    ema_low.ticket_id = 2;
    ema_low.min_shares_or_assets_out = 200; // 2.00% APR < 4.20% floor
    let n_el = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &ema_low,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_el],
    )
    .unwrap();
    assert!(senior_tv.read_pod::<TrancheVaultState>().is_senior_tbill_mode());

    // New SOL basis deploy while T-bill mode ON MUST fail SeniorCovenantBreached!
    let mut basis_dep = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    basis_dep.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    basis_dep.tranche_kind = TRANCHE_MUSD_SENIOR;
    basis_dep.ticket_id = 4;
    basis_dep.amount_or_shares = 500_000_000;
    let n_bdp = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &basis_dep,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                senior_tv.as_account_info(),
            ],
            &ix_buf[..n_bdp],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::SeniorCovenantBreached as u32)
    );

    // Advance 72h & push EMA to 800 bps (>= 420) -> T-bill mode OFF -> SOL basis <= 15% succeeds, > 15% fails!
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = now_ts + 259_200;
    ema_low.min_shares_or_assets_out = 800;
    let n_eh = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &ema_low,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_eh],
    )
    .unwrap();
    assert!(!senior_tv.read_pod::<TrancheVaultState>().is_senior_tbill_mode());
    let n_bdp2 = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &basis_dep,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_bdp2],
    )
    .unwrap();
    assert_eq!(
        senior_tv
            .read_pod::<TrancheVaultState>()
            .senior_basis_notional_micro,
        500_000_000
    );
    // > 15% of $5,150 ($772.50) fails SeniorCovenantBreached
    basis_dep.amount_or_shares = 800_000_000;
    let n_bover = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &basis_dep,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                senior_tv.as_account_info(),
            ],
            &ix_buf[..n_bover],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::SeniorCovenantBreached as u32)
    );
}

#[test]
fn test_stage3_round1_zero_bug_audit_regressions() {
    let admin_pk = [0x01u8; 32];
    let alice_pk = [0x02u8; 32];
    let liq_pk = [0x03u8; 32];
    let cpi_auth_pk = [0x09u8; 32];
    let usdc_mint_pk = [0x04u8; 32];
    let ins_vault_pk = [0x07u8; 32];
    let now_ts = 1_772_000_000i64;
    let market_id = 1u16;

    let (admin_acct, global_acct, mkt_acct, slab_acct, legacy_mlp) = init_global_and_perp_market(
        admin_pk,
        usdc_mint_pk,
        ins_vault_pk,
        now_ts,
        market_id,
        100_000_000,
    );
    let alice_acct = SvmTestAccount::new(alice_pk, [0u8; 32], true, true, 50_000_000, 0);
    let liq_acct = SvmTestAccount::new(liq_pk, [0u8; 32], true, true, 50_000_000, 0);
    let cpi_auth_acct = SvmTestAccount::new(cpi_auth_pk, [0u8; 32], true, true, 50_000_000, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let usdc_mint = make_spl_mint(usdc_mint_pk, 6, admin_pk, 100_000_000_000_000);
    let ins_vault = make_spl_token_account(
        ins_vault_pk,
        usdc_mint_pk,
        *global_acct.as_account_info().key(),
        5_000_000_000, // $5,000 in insurance vault
    );
    // Protocol owns only $1,000 float ($4,000 belongs to user margin collateral!)
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .set_protocol_usdc_float_cents(100_000); // $1,000 in $0.01 units

    let admin_usdc =
        make_spl_token_account([0x61u8; 32], usdc_mint_pk, admin_pk, 50_000_000_000_000);
    let alice_usdc = make_spl_token_account([0x62u8; 32], usdc_mint_pk, alice_pk, 5_000_000_000);

    // Init SITG (admin-only), mTAIL (with cpi_auth), mLP, mUSD-Senior (with cpi_auth, NOT on SITG!)
    let (sitg_tv, sitg_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_SITG,
        0,
        0,
        0,
        10_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (tail_tv, tail_uv, tail_rm_opt, tail_qe_opt) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MTAIL,
        1,
        0,
        0,
        0,
        None,
        MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        cpi_auth_pk,
    );
    let tail_rm_e0 = tail_rm_opt.unwrap();
    let tail_qe_e0 = tail_qe_opt.unwrap();
    let tail_rm_e0_pk = *tail_rm_e0.as_account_info().key();

    let (mlp_tv, mlp_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MLP,
        1,
        0,
        0,
        5_000_000_000,
        Some(&admin_usdc),
        [0u8; 32],
        [0u8; 32],
    );
    let (senior_tv, senior_uv, _, _) = init_tranche_helper(
        &admin_acct,
        &global_acct,
        &usdc_mint,
        &tok_prog,
        &sys_prog,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        5_000_000_000,
        Some(&admin_usdc),
        MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        cpi_auth_pk,
    );

    let mut ix_buf = [0u8; 512];

    // =========================================================================
    // [S3R2-P0-1] NEITHER authorized_cpi_authority NOR admin can source 0x25:1 yield from
    //             omnibus global.insurance_vault; funding MUST come from caller's external USDC ATA!
    // =========================================================================
    let mut ry_cpi = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    ry_cpi.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
    ry_cpi.amount_micro = 500_000_000;
    let n_ry_cpi = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &ry_cpi,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                tail_tv.as_account_info(),
                ins_vault.as_account_info(),
                tail_uv.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_ry_cpi],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(read_spl_balance(&ins_vault), 5_000_000_000);

    // Even admin MUST fail UnauthorizedCaller if passing src_ata == global.insurance_vault!
    ry_cpi.amount_micro = 400_000_000;
    let n_ry_ok = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &ry_cpi,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                sitg_tv.as_account_info(),
                ins_vault.as_account_info(),
                sitg_uv.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_ry_ok],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(read_spl_balance(&ins_vault), 5_000_000_000);
    assert_eq!(
        global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_cents(),
        100_000
    );

    // Admin funding $400 from external admin_usdc ATA succeeds cleanly without touching ins_vault!
    let sitg_pre_ry = read_spl_balance(&sitg_uv);
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            admin_usdc.as_account_info(),
            sitg_uv.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_ry_ok],
    )
    .unwrap();
    assert_eq!(read_spl_balance(&sitg_uv) - sitg_pre_ry, 400_000_000);
    assert_eq!(read_spl_balance(&ins_vault), 5_000_000_000);
    assert_eq!(
        global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_cents(),
        100_000
    );

    // =========================================================================
    // [P2-3] 0x25:2 negative basis shock by Senior-only CPI authority (NOT SITG) MUST fail UnauthorizedCaller
    // =========================================================================
    let mut sb_unauth = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb_unauth.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb_unauth.basis_pnl_micro = -100_000_000;
    let n_sbu = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_unauth,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                cpi_auth_acct.as_account_info(),
                sitg_tv.as_account_info(),
                senior_tv.as_account_info(),
                sitg_uv.as_account_info(),
                senior_uv.as_account_info(),
                ins_vault.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_sbu],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // =========================================================================
    // [P1-2] 0x35:4 ticket_id = 0 and 1 MUST be rejected on mUSD-Senior; pure unwind via ticket_id = 4 succeeds!
    // =========================================================================
    for bad_tid in [0u64, 1u64] {
        let mut bad_lk = zeroed_pod_struct::<ManageTrancheVaultArgs>();
        bad_lk.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
        bad_lk.tranche_kind = TRANCHE_MUSD_SENIOR;
        bad_lk.ticket_id = bad_tid;
        bad_lk.amount_or_shares = 100_000_000;
        let n_blk = encode_instruction_with_opcode(
            InstructionOpcode::ManageTrancheVault,
            &bad_lk,
            &mut ix_buf,
        )
        .unwrap();
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    global_acct.as_account_info(),
                    admin_acct.as_account_info(),
                    senior_tv.as_account_info(),
                ],
                &ix_buf[..n_blk],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::InvalidTrancheKind as u32)
        );
    }

    // Deploy $500 SOL basis via ticket_id = 4, shrink equity so $500 > 15%, then unwind to $100 -> SUCCEEDS!
    let mut b_dep = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    b_dep.sub_op = TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI;
    b_dep.tranche_kind = TRANCHE_MUSD_SENIOR;
    b_dep.ticket_id = 4;
    b_dep.amount_or_shares = 500_000_000;
    let n_bdp = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &b_dep,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_bdp],
    )
    .unwrap();
    // Simulate equity shrink ($5k -> $1k so $500 is 50% > 15% cap) + T-bill mode ON
    {
        let sv = senior_tv.write_pod_mut::<TrancheVaultState>();
        sv.realized_equity_micro = 1_000_000_000;
        sv.set_senior_tbill_mode(true);
    }
    b_dep.amount_or_shares = 100_000_000; // pure unwind ($500 -> $100) MUST succeed!
    let n_buw = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &b_dep,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            senior_tv.as_account_info(),
        ],
        &ix_buf[..n_buw],
    )
    .unwrap();
    assert_eq!(
        senior_tv
            .read_pod::<TrancheVaultState>()
            .senior_basis_notional_micro,
        100_000_000
    );
    // Restore Senior equity & clear T-bill mode for subsequent tests
    {
        let sv = senior_tv.write_pod_mut::<TrancheVaultState>();
        sv.realized_equity_micro = 5_000_000_000;
        sv.set_senior_tbill_mode(false);
    }

    // =========================================================================
    // [P0-1] + [P0-2] + [P0-3 (0x25:0)] + [P2-2] Post-Wipe & Post-Rotation Full Lifecycle
    // =========================================================================
    // Alice deposits $1,000 into mTAIL epoch 0: queues 200M shares in Ticket #1, pledges 500M shares
    // into CollateralExt on her MarginAccount (which holds an underwater long Perp!), keeps 300M in wallet.
    let alice_tail_e0 = make_spl_token_account([0x64u8; 32], tail_rm_e0_pk, alice_pk, 0);
    let mut dep_a = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    dep_a.sub_op = TRANCHE_SUBOP_DEPOSIT;
    dep_a.tranche_kind = TRANCHE_MTAIL;
    dep_a.amount_or_shares = 1_000_000_000;
    let n_da = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &dep_a,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            alice_acct.as_account_info(),
            tail_tv.as_account_info(),
            alice_usdc.as_account_info(),
            tail_uv.as_account_info(),
            tail_rm_e0.as_account_info(),
            alice_tail_e0.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_da],
    )
    .unwrap();

    // Queue Ticket #1 (200M shares)
    let tail_tv_pk = *tail_tv.as_account_info().key();
    let (t1_pk, t1_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tail_tv_pk, &alice_pk, &1u64.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let t1_acct = SvmTestAccount::new(t1_pk, ID, false, true, 2_000_000, WITHDRAW_TICKET_SIZE);
    let mut rw1 = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw1.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw1.tranche_kind = TRANCHE_MTAIL;
    rw1.ticket_id = 1;
    rw1.amount_or_shares = 200_000_000;
    rw1.bump = t1_bump;
    let n_rw1 = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rw1,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            alice_acct.as_account_info(),
            tail_tv.as_account_info(),
            t1_acct.as_account_info(),
            alice_tail_e0.as_account_info(),
            tail_qe_e0.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_rw1],
    )
    .unwrap();

    // Setup Alice & Liquidator MarginAccounts + pledge 500M epoch-0 mTAIL shares into CollateralExt
    let (alice_m_pk, alice_m_bump) =
        derive_pda(&[SEED_MARGIN, &alice_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (liq_m_pk, liq_m_bump) =
        derive_pda(&[SEED_MARGIN, &liq_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let alice_m_acct =
        SvmTestAccount::new(alice_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let liq_m_acct = SvmTestAccount::new(liq_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    {
        let am = alice_m_acct.write_pod_mut::<MarginAccount>();
        am.discriminator = DISC_MARGIN_ACCOUNT;
        am.owner = alice_pk;
        am.bump = alice_m_bump;
        am.usdc_balance_micro = 10_000_000; // $10 cash
        am.perp_positions[0].is_active = 1;
        am.perp_positions[0].market_id = market_id;
        am.perp_positions[0].base_lots = 10; // $1,000 long @ $100 (MM = $50)
        am.perp_positions[0].quote_entry_micro_usdc = -1_000_000_000;
        am.sync_active_masks();

        let lm = liq_m_acct.write_pod_mut::<MarginAccount>();
        lm.discriminator = DISC_MARGIN_ACCOUNT;
        lm.owner = liq_pk;
        lm.bump = liq_m_bump;
        lm.usdc_balance_micro = 50_000_000_000; // $50k cash
    }
    let (ce_pk, ce_bump) = derive_pda(&[SEED_COLLATERAL_EXT, &alice_m_pk], &ID).unwrap();
    let (cv_pk, cv_bump) = derive_pda(&[SEED_COLLATERAL_VAULT, &tail_rm_e0_pk], &ID).unwrap();
    let ce_acct = SvmTestAccount::new(ce_pk, ID, false, true, 2_000_000, COLLATERAL_EXT_SIZE);
    let cv_acct = SvmTestAccount::new(
        cv_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let mut pl_a = zeroed_pod_struct::<ManageCollateralExtArgs>();
    pl_a.sub_op = COLL_EXT_SUBOP_PLEDGE;
    pl_a.source_kind = COLLATERAL_SOURCE_TRANCHE_VAULT_SPL;
    pl_a.bump = ce_bump;
    pl_a.vault_bump = cv_bump;
    pl_a.haircut_bps_hint = 3_500;
    pl_a.amount = 500_000_000;
    let n_pla = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_a,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            alice_acct.as_account_info(),
            alice_m_acct.as_account_info(),
            ce_acct.as_account_info(),
            tail_rm_e0.as_account_info(),
            tail_tv.as_account_info(),
            alice_tail_e0.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_pla],
    )
    .unwrap();
    assert!(ce_acct.read_pod::<CollateralExt>().collateral_value_micro > 300_000_000);

    // Init Cluster + Blue-Chip Ledger, seed mkt_acct with $100 real protocol_fee_micro_usdc (+float)
    // and test [P0-3] 0x25:0 fee_reserve_available_micro without MarketState vs with MarketState!
    let cluster_id = 77u64;
    let (cl_pk, cl_b) =
        derive_pda(&[SEED_CORRELATION_CLUSTER, &cluster_id.to_le_bytes()], &ID).unwrap();
    let (lg_pk, lg_b) =
        derive_pda(&[SEED_MARKET_RISK_LEDGER, &1u64.to_le_bytes()], &ID).unwrap();
    let cl_acct =
        SvmTestAccount::new(cl_pk, ID, false, true, 2_000_000, CORRELATION_CLUSTER_SIZE);
    let lg_acct = SvmTestAccount::new(lg_pk, ID, false, true, 2_000_000, MARKET_RISK_LEDGER_SIZE);
    let mut ca = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    ca.sub_op = RISK_SUBOP_INIT_CLUSTER;
    ca.cluster_id = cluster_id;
    ca.bump = cl_b;
    let n_ca = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &ca,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            cl_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_ca],
    )
    .unwrap();
    let mut la = zeroed_pod_struct::<InitRiskLedgerOrClusterArgs>();
    la.sub_op = RISK_SUBOP_INIT_LEDGER;
    la.market_id = 1;
    la.cluster_id = cluster_id;
    la.market_tier = MARKET_TIER_BLUE_CHIP;
    la.d_eff_micro = 50_000_000_000_000;
    la.bump = lg_b;
    let n_la = encode_instruction_with_opcode(
        InstructionOpcode::InitRiskLedgerOrCluster,
        &la,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            mkt_acct.as_account_info(),
            lg_acct.as_account_info(),
            cl_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_la],
    )
    .unwrap();

    // Seed $100 protocol fees on mkt_acct (+10_000 float units => 70_000 total)
    mkt_acct
        .write_pod_mut::<MarketState>()
        .add_protocol_fee_micro_usdc(100_000_000);
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .set_protocol_usdc_float_cents(70_000);

    // Without MarketState, claiming $100 fee_reserve_available_micro must claim $0 fee reserve!
    // Cap SITG/mTAIL/mLP temporarily at 0 so only Step 1 fee reserve vs ADL runs.
    sitg_tv.write_pod_mut::<TrancheVaultState>().max_single_market_loss_bps = 0;
    tail_tv.write_pod_mut::<TrancheVaultState>().max_single_market_loss_bps = 0;
    mlp_tv.write_pod_mut::<TrancheVaultState>().max_single_market_loss_bps = 0;
    let mut bd_fee = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd_fee.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd_fee.market_id = 1;
    bd_fee.cluster_id = cluster_id;
    bd_fee.amount_micro = 50_000_000;
    bd_fee.fee_reserve_available_micro = 50_000_000;
    let n_bdf = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_fee,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            lg_acct.as_account_info(),
            cl_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
        ],
        &ix_buf[..n_bdf],
    )
    .unwrap();
    assert_eq!(lg_acct.read_pod::<MarketRiskLedger>().fee_res_loss_24h_micro, 0);
    assert_eq!(lg_acct.read_pod::<MarketRiskLedger>().adl_extinguished_total_micro, 50_000_000);

    // WITH writable MarketState + GlobalConfig, Step 1 consumes $50 real fees AND debits global float by 5,000!
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            lg_acct.as_account_info(),
            cl_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_bdf],
    )
    .unwrap();
    assert_eq!(
        lg_acct.read_pod::<MarketRiskLedger>().fee_res_loss_24h_micro,
        50_000_000
    );
    assert_eq!(
        mkt_acct.read_pod::<MarketState>().protocol_fee_micro_usdc(),
        50_000_000
    );
    assert_eq!(
        global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_cents(),
        65_000
    );

    // Now wipe mTAIL to $0 (share_epoch = 1, active_mint_epoch = 0)
    {
        let tv = tail_tv.write_pod_mut::<TrancheVaultState>();
        tv.max_single_market_loss_bps = 10_000;
        tv.max_cluster_loss_bps = 10_000;
        tv.global_dd_halt_bps = 10_000;
    }
    let mut bd_wipe = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    bd_wipe.sub_op = WATERFALL_SUBOP_ABSORB_BAD_DEBT;
    bd_wipe.market_id = 1;
    bd_wipe.cluster_id = cluster_id;
    bd_wipe.amount_micro = 1_000_000_000;
    let n_bw = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &bd_wipe,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            lg_acct.as_account_info(),
            cl_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            sitg_uv.as_account_info(),
            tail_uv.as_account_info(),
            mlp_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_bw],
    )
    .unwrap();
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().share_epoch, 1);
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().realized_equity_micro, 0);

    // [P0-2] Single-tranche 0x25:1 on wiped un-rotated mTAIL MUST fail DepositsDisabled!
    let mut ry_wiped = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    ry_wiped.sub_op = WATERFALL_SUBOP_ROUTE_YIELD;
    ry_wiped.amount_micro = 100_000_000;
    let n_ryw = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &ry_wiped,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                tail_tv.as_account_info(),
                admin_usdc.as_account_info(),
                tail_uv.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_ryw],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DepositsDisabled as u32)
    );

    // [P0-2] 4-tranche batch 0x25:1 redirects wiped mTAIL's 20% share into SITG -> mTAIL stays at $0!
    let sitg_uv_pre = read_spl_balance(&sitg_uv);
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            tail_tv.as_account_info(),
            mlp_tv.as_account_info(),
            senior_tv.as_account_info(),
            admin_usdc.as_account_info(),
            sitg_uv.as_account_info(),
            tail_uv.as_account_info(),
            mlp_uv.as_account_info(),
            senior_uv.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_ryw],
    )
    .unwrap();
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().realized_equity_micro, 0);
    assert_eq!(read_spl_balance(&tail_uv), 0);
    // SITG received 15% + 20% (redirected mTAIL) = 35% of $100 = $35!
    assert_eq!(read_spl_balance(&sitg_uv) - sitg_uv_pre, 35_000_000);

    // [P0-2] Defense-in-depth: even if wiped mTAIL somehow had equity > 0 before rotation,
    //        0x35:1 RequestWithdraw MUST reject with DepositsDisabled (blocks epoch-0 ticket laundering)!
    tail_tv
        .write_pod_mut::<TrancheVaultState>()
        .realized_equity_micro = 50_000_000;
    let (t2_pk, t2_bump) = derive_pda(
        &[SEED_WITHDRAW_TICKET, &tail_tv_pk, &alice_pk, &2u64.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let t2_acct = SvmTestAccount::new(t2_pk, ID, false, true, 2_000_000, WITHDRAW_TICKET_SIZE);
    let mut rw_launder = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rw_launder.sub_op = TRANCHE_SUBOP_REQUEST_WITHDRAW;
    rw_launder.tranche_kind = TRANCHE_MTAIL;
    rw_launder.ticket_id = 2;
    rw_launder.amount_or_shares = 50_000_000;
    rw_launder.bump = t2_bump;
    let n_rwl = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rw_launder,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                alice_acct.as_account_info(),
                tail_tv.as_account_info(),
                t2_acct.as_account_info(),
                alice_tail_e0.as_account_info(),
                tail_qe_e0.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_rwl],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DepositsDisabled as u32)
    );
    tail_tv
        .write_pod_mut::<TrancheVaultState>()
        .realized_equity_micro = 0;

    // [P2-2] 0x35:3 Prune stale Ticket #1 succeeds even when a7_owner_usdc is an UNINITIALIZED 0-byte account!
    let closed_ata_placeholder = SvmTestAccount::new([0xEEu8; 32], [0u8; 32], false, false, 0, 0);
    let mut pr1 = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    pr1.sub_op = TRANCHE_SUBOP_PRUNE_STALE_OR_DUST;
    pr1.tranche_kind = TRANCHE_MTAIL;
    let n_pr1 = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &pr1,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            tail_tv.as_account_info(),
            t1_acct.as_account_info(),
            tail_qe_e0.as_account_info(),
            tail_rm_e0.as_account_info(),
            tail_uv.as_account_info(),
            closed_ata_placeholder.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_pr1],
    )
    .unwrap();
    assert_eq!(tail_tv.read_pod::<TrancheVaultState>().total_tickets_active, 0);

    // [P2-2] 0x35:6 rejects non-zero locked_exposure_micro and resets stale state fields upon rotation!
    let (tail_rm_e1_pk, tail_rm_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_RECEIPT_MINT,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (tail_qe_e1_pk, tail_qe_e1_b) = derive_pda(
        &[
            SEED_TRANCHE_QUEUE_ESCROW,
            &[TRANCHE_MTAIL],
            &1u64.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let tail_rm_e1 = SvmTestAccount::new(
        tail_rm_e1_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_MINT_LEN,
    );
    let tail_qe_e1 = SvmTestAccount::new(
        tail_qe_e1_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    {
        let tv = tail_tv.write_pod_mut::<TrancheVaultState>();
        tv.locked_exposure_micro = 100;
        tv.unrealized_pnl_inv_micro = -500;
        tv.pending_loss_reserve_micro = 700;
        tv.epoch_outflow_used_micro = 900;
        tv.sitg_basis_reserve_micro = 300;
        tv.in_stress_mode = 1;
    }
    let mut rot = zeroed_pod_struct::<ManageTrancheVaultArgs>();
    rot.sub_op = TRANCHE_SUBOP_ROTATE_EPOCH_MINT;
    rot.tranche_kind = TRANCHE_MTAIL;
    rot.bump = tail_rm_e1_b;
    rot._pad[0] = tail_qe_e1_b;
    let n_rot = encode_instruction_with_opcode(
        InstructionOpcode::ManageTrancheVault,
        &rot,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                admin_acct.as_account_info(),
                tail_tv.as_account_info(),
                tail_rm_e1.as_account_info(),
                tail_qe_e1.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_rot],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
    );
    tail_tv.write_pod_mut::<TrancheVaultState>().locked_exposure_micro = 0;
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            tail_tv.as_account_info(),
            tail_rm_e1.as_account_info(),
            tail_qe_e1.as_account_info(),
            tok_prog.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_rot],
    )
    .unwrap();
    let tv_post_rot = tail_tv.read_pod::<TrancheVaultState>();
    assert_eq!(tv_post_rot.active_mint_epoch, 1);
    assert_eq!(tv_post_rot.unrealized_pnl_inv_micro, 0);
    assert_eq!(tv_post_rot.pending_loss_reserve_micro, 0);
    assert_eq!(tv_post_rot.epoch_outflow_used_micro, 0);
    assert_eq!(tv_post_rot.sitg_basis_reserve_micro, 0);
    assert_eq!(tv_post_rot.in_stress_mode, 0);

    // =========================================================================
    // [P0-1] Post-rotation epoch-0 CollateralExt:
    //   - 0x4B:2 refresh values it at $0 (NO CollateralMintMismatch!)
    //   - 0x20 liquidation of underwater zombie Perp SUCCEEDS (NOT frozen!)
    //   - 0x4B:1 unpledge returns dead epoch-0 SPL tokens & clears has_active_collateral_ext()!
    //   - 0x4B:0 new pledge with dead epoch-0 tokens STILL fails CollateralMintMismatch!
    // =========================================================================
    let mut ref_a = zeroed_pod_struct::<ManageCollateralExtArgs>();
    ref_a.sub_op = COLL_EXT_SUBOP_REFRESH_VALUATION;
    let n_ref = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &ref_a,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            liq_acct.as_account_info(),
            alice_m_acct.as_account_info(),
            ce_acct.as_account_info(),
            tail_rm_e0.as_account_info(),
            tail_tv.as_account_info(),
        ],
        &ix_buf[..n_ref],
    )
    .unwrap();
    assert_eq!(ce_acct.read_pod::<CollateralExt>().collateral_value_micro, 0);

    // 0x20 liquidation of Alice's underwater Perp ($10 cash, $0 CollateralExt, $50 MM) MUST SUCCEED!
    let liq_args: LiquidateArgs = zeroed_pod_struct::<LiquidateArgs>();
    let n_lq = encode_instruction_with_opcode(
        InstructionOpcode::LiquidatePartialSpan,
        &liq_args,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            liq_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            slab_acct.as_account_info(),
            alice_m_acct.as_account_info(),
            liq_m_acct.as_account_info(),
            legacy_mlp.as_account_info(),
            ce_acct.as_account_info(),
            tail_tv.as_account_info(),
        ],
        &ix_buf[..n_lq],
    )
    .unwrap();
    assert!(
        alice_m_acct.read_pod::<MarginAccount>().perp_positions[0].base_lots < 10,
        "[P0-1] post-rotation CollateralExt must never freeze 0x20 liquidation"
    );

    // Flatten Alice's margin account & verify 0x4B:1 unpledge cleanly returns dead epoch-0 tokens
    // and clears MarginAccount::has_active_collateral_ext()!
    {
        let am = alice_m_acct.write_pod_mut::<MarginAccount>();
        am.perp_positions[0] = zeroed_pod_struct();
        am.usdc_balance_micro = 0;
        am.sync_active_masks();
    }
    let alice_e0_pre_unp = read_spl_balance(&alice_tail_e0);
    let mut unp_a = zeroed_pod_struct::<ManageCollateralExtArgs>();
    unp_a.sub_op = COLL_EXT_SUBOP_UNPLEDGE;
    unp_a.amount = 500_000_000;
    let n_unp = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &unp_a,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            alice_acct.as_account_info(),
            alice_m_acct.as_account_info(),
            ce_acct.as_account_info(),
            tail_rm_e0.as_account_info(),
            tail_tv.as_account_info(),
            alice_tail_e0.as_account_info(),
            cv_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_unp],
    )
    .unwrap();
    assert_eq!(read_spl_balance(&alice_tail_e0) - alice_e0_pre_unp, 500_000_000);
    assert_eq!(read_spl_balance(&cv_acct), 0);
    assert!(!alice_m_acct
        .read_pod::<MarginAccount>()
        .has_active_collateral_ext());

    // Attempting to re-pledge dead epoch-0 tokens after rotation MUST fail CollateralMintMismatch!
    let n_pla_retry = encode_instruction_with_opcode(
        InstructionOpcode::ManageCollateralExt,
        &pl_a,
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                global_acct.as_account_info(),
                alice_acct.as_account_info(),
                alice_m_acct.as_account_info(),
                ce_acct.as_account_info(),
                tail_rm_e0.as_account_info(),
                tail_tv.as_account_info(),
                alice_tail_e0.as_account_info(),
                cv_acct.as_account_info(),
                tok_prog.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_pla_retry],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::CollateralMintMismatch as u32)
    );

    // =========================================================================
    // [S3R2-P0-2 + S3R2-P2-2] Negative 0x25:2 Excess Basis Shock Spilling Into mUSD-Senior:
    //   Exact 1:1 SPL conservation across partial Senior loss, full Senior wipeout ($0 stranded!),
    //   and double-epoch guard on repeated negative shock!
    // =========================================================================
    let sitg_s0 = sitg_tv.read_pod::<TrancheVaultState>();
    let sen_s0 = senior_tv.read_pod::<TrancheVaultState>();
    let sitg_eq_0 = sitg_s0.realized_equity_micro as u64;
    let sen_eq_0 = sen_s0.realized_equity_micro as u64;
    assert_eq!(read_spl_balance(&sitg_uv), sitg_eq_0);
    assert_eq!(read_spl_balance(&senior_uv), sen_eq_0);
    let max_res = sitg_s0.sitg_basis_reserve_micro.min(sitg_eq_0);
    let after_res = sitg_eq_0 - max_res;
    let max_eq = after_res.saturating_sub(1_000_000); // VIRTUAL_ASSETS = 1_000_000
    let expected_sitg_cov = max_res + max_eq;
    let partial_sen_loss = 1_000_000_000u64; // $1,000 spill into Senior

    let ins_pre_spill = read_spl_balance(&ins_vault);
    let mut sb_spill = zeroed_pod_struct::<ExecuteSafetyWaterfallArgs>();
    sb_spill.sub_op = WATERFALL_SUBOP_SETTLE_SENIOR_BASIS;
    sb_spill.basis_pnl_micro = -((expected_sitg_cov + partial_sen_loss) as i64);
    let n_sbs = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_spill,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            senior_tv.as_account_info(),
            sitg_uv.as_account_info(),
            senior_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_sbs],
    )
    .unwrap();
    let sitg_s1 = sitg_tv.read_pod::<TrancheVaultState>();
    let sen_s1 = senior_tv.read_pod::<TrancheVaultState>();
    assert_eq!(sitg_eq_0 - read_spl_balance(&sitg_uv), expected_sitg_cov);
    assert_eq!(read_spl_balance(&sitg_uv), sitg_s1.realized_equity_micro as u64);
    assert_eq!(sen_eq_0 - read_spl_balance(&senior_uv), partial_sen_loss);
    assert_eq!(read_spl_balance(&senior_uv), sen_s1.realized_equity_micro as u64);
    assert_eq!(
        read_spl_balance(&ins_vault) - ins_pre_spill,
        expected_sitg_cov + partial_sen_loss
    );
    assert_eq!(sen_s1.share_epoch, 0);

    // Step B: Second huge shock wipes remaining Senior equity to exact $0 (ZERO stranded USDC!)
    let sen_rem = sen_s1.realized_equity_micro as u64;
    let ins_pre_wipe = read_spl_balance(&ins_vault);
    sb_spill.basis_pnl_micro = -((sen_rem + 500_000_000) as i64);
    let n_sbw = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_spill,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            senior_tv.as_account_info(),
            sitg_uv.as_account_info(),
            senior_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_sbw],
    )
    .unwrap();
    let sen_s2 = senior_tv.read_pod::<TrancheVaultState>();
    assert_eq!(sen_s2.realized_equity_micro, 0);
    assert_eq!(read_spl_balance(&senior_uv), 0);
    assert_eq!(sen_s2.allow_deposit, 0);
    assert_eq!(sen_s2.share_epoch, 1);
    assert_eq!(read_spl_balance(&ins_vault) - ins_pre_wipe, sen_rem);

    // Step C: Repeat negative shock on already-wiped Senior MUST keep share_epoch == 1 (NOT 2!)
    let ins_pre_rep = read_spl_balance(&ins_vault);
    sb_spill.basis_pnl_micro = -250_000_000;
    let n_sbr = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteSafetyWaterfall,
        &sb_spill,
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            global_acct.as_account_info(),
            admin_acct.as_account_info(),
            sitg_tv.as_account_info(),
            senior_tv.as_account_info(),
            sitg_uv.as_account_info(),
            senior_uv.as_account_info(),
            ins_vault.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_sbr],
    )
    .unwrap();
    let sen_s3 = senior_tv.read_pod::<TrancheVaultState>();
    assert_eq!(sen_s3.share_epoch, 1);
    assert_eq!(sen_s3.realized_equity_micro, 0);
    assert_eq!(read_spl_balance(&senior_uv), 0);
    assert_eq!(read_spl_balance(&ins_vault), ins_pre_rep);
}
