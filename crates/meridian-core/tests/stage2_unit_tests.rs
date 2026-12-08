//! Exhaustive Stage 2 R3.1 unit tests for `crates/meridian-core` (`stage2_state`,
//! `stage2_payloads`, `stage2_clearing`, ABI invariance, `exp3`/`exp5` economic invariants).

use bytemuck::Zeroable;
use meridian_core::{
    apply_tranche_deposit, apply_tranche_withdraw_settlement, check_senior_to_mlp_covenant,
    compute_capped_hourly_fee_credit_micro, compute_collateral_ext_value_micro,
    compute_effective_market_var_cap_micro, compute_effective_trader_dispersion_n_eff_e2,
    compute_structured_collateral_ext_value_micro, compute_tranche_collateral_ext_value_micro,
    compute_tranche_deposit_shares, compute_tranche_withdraw_quote_and_haircut,
    decode_execute_safety_waterfall_args, decode_init_option_series_args,
    decode_init_risk_ledger_or_cluster_args, decode_init_tranche_vault_args,
    decode_manage_collateral_ext_args, decode_manage_tranche_vault_args,
    decode_mark_or_expire_option_series_args, decode_trade_or_settle_option_series_args,
    effective_market_maker_rebate_bps, eval_option_series_mark, evaluate_hardened_4gate_graduation,
    execute_bad_debt_waterfall_6step, init_pod_mut, init_tranche_vault_defaults, parse_opcode,
    read_structured_series_nav_and_mint, route_tranche_yield, settle_senior_basis_shock,
    AlignedI128, AlignedU128, CollateralExt, CorrelationClusterState, ExecuteSafetyWaterfallArgs,
    GlobalConfig, InitOptionSeriesArgs, InitRiskLedgerOrClusterArgs, InitTrancheVaultArgs,
    InstructionOpcode, ManageCollateralExtArgs, ManageTrancheVaultArgs, MarginAccount,
    MarkOrExpireOptionSeriesArgs, MarketRiskLedger, MarketState, MeridianAccountPod, MeridianError,
    OptionSeriesState, TradeOrSettleOptionSeriesArgs, TrancheVaultState, WithdrawNoticeTicket,
    CLOSE_TARGET_COLLATERAL_EXT, CLOSE_TARGET_OPTION_SERIES, CLOSE_TARGET_WITHDRAW_TICKET,
    COLLATERAL_EXT_SIZE, COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
    COLLATERAL_SOURCE_TRANCHE_VAULT_SPL, CORRELATION_CLUSTER_SIZE, DISC_COLLATERAL_EXT,
    DISC_CORRELATION_CLUSTER, DISC_MARKET_RISK_LEDGER, DISC_OPTION_SERIES,
    DISC_STRUCTURED_NOTE_SERIES, DISC_TRANCHE_VAULT, DISC_WITHDRAW_TICKET, DUST_SWEEP_SHARES,
    GLOBAL_CONFIG_SIZE, GRAD_CLAWBACK_LOCK_S, GRAD_MAX_HOURLY_FEE_CREDIT_BPS, GRAD_MIN_N_EFF_E2,
    MARGIN_ACCOUNT_SIZE, MARKET_RISK_LEDGER_SIZE, MARKET_STATE_SIZE, MARKET_TIER_BLUE_CHIP,
    MARKET_TIER_GRADUATED_CAP, MARKET_TIER_PERMISSIONLESS_UNGRADUATED, MICRO_FLAG_GRADUATED,
    MICRO_FLAG_ISOLATED, MICRO_GRAD_MIN_CKPTS, MICRO_GRAD_MIN_REAL_FEES_MICRO, MIN_DEPOSIT_MICRO,
    OPTION_FLAG_SETTLE_FROZEN, OPTION_SERIES_SIZE, OPTION_STATUS_ACTIVE,
    OPTION_STATUS_EXPIRED_MARKED, OPTION_STYLE_BARRIER_DI_PUT, OPTION_STYLE_VANILLA,
    STRUCTURED_NOTE_SERIES_SIZE, STRUCTURED_SERIES_EXPIRY_TS_OFFSET,
    STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET, STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET,
    STRUCTURED_SERIES_RECEIPT_MINT_OFFSET, STRUCTURED_SERIES_SERIES_TYPE_OFFSET,
    STRUCTURED_SERIES_SETTLED_PAYOUT_OFFSET, STRUCTURED_SERIES_STATUS_OFFSET,
    STRUCTURED_SERIES_STRIKE_PRICE_OFFSET, STRUCTURED_SERIES_TEMPLATE_KIND_OFFSET,
    TICKET_STATUS_PENDING, TICKET_STATUS_SWEPT_STALE_OR_DUST, TRANCHE_MLP, TRANCHE_MTAIL,
    TRANCHE_MUSD_SENIOR, TRANCHE_SITG, TRANCHE_VAULT_SIZE, VIRTUAL_ASSETS, VIRTUAL_SHARES,
    WITHDRAW_TICKET_SIZE,
};
use meridian_math::ONE_Q64;

fn alloc_pod<T: MeridianAccountPod>() -> Box<T> {
    let mut b = Box::new(T::zeroed());
    let bytes = bytemuck::bytes_of_mut(&mut *b);
    let _ = init_pod_mut::<T>(bytes).expect("pod init");
    b
}

#[test]
fn test_pod_layouts_sizes_aligns_and_abi_invariance() {
    assert_eq!(core::mem::size_of::<AlignedU128>(), 16);
    assert_eq!(core::mem::align_of::<AlignedU128>(), 8);
    let sample_u128 = 0xDEAD_BEEF_CAFE_BABE_1234_5678_9ABC_DEF0u128;
    assert_eq!(AlignedU128::from_u128(sample_u128).to_u128(), sample_u128);

    assert_eq!(
        core::mem::size_of::<OptionSeriesState>(),
        OPTION_SERIES_SIZE
    );
    assert_eq!(core::mem::size_of::<OptionSeriesState>(), 1_024);
    assert_eq!(core::mem::align_of::<OptionSeriesState>(), 8);

    assert_eq!(core::mem::size_of::<CollateralExt>(), COLLATERAL_EXT_SIZE);
    assert_eq!(core::mem::size_of::<CollateralExt>(), 128);
    assert_eq!(core::mem::align_of::<CollateralExt>(), 8);

    assert_eq!(
        core::mem::size_of::<MarketRiskLedger>(),
        MARKET_RISK_LEDGER_SIZE
    );
    assert_eq!(core::mem::size_of::<MarketRiskLedger>(), 128);
    assert_eq!(core::mem::align_of::<MarketRiskLedger>(), 8);

    assert_eq!(
        core::mem::size_of::<CorrelationClusterState>(),
        CORRELATION_CLUSTER_SIZE
    );
    assert_eq!(core::mem::size_of::<CorrelationClusterState>(), 128);
    assert_eq!(core::mem::align_of::<CorrelationClusterState>(), 8);

    assert_eq!(
        core::mem::size_of::<TrancheVaultState>(),
        TRANCHE_VAULT_SIZE
    );
    assert_eq!(core::mem::size_of::<TrancheVaultState>(), 1_024);
    assert_eq!(core::mem::align_of::<TrancheVaultState>(), 8);

    assert_eq!(
        core::mem::size_of::<WithdrawNoticeTicket>(),
        WITHDRAW_TICKET_SIZE
    );
    assert_eq!(core::mem::size_of::<WithdrawNoticeTicket>(), 128);
    assert_eq!(core::mem::align_of::<WithdrawNoticeTicket>(), 8);

    assert_eq!(&DISC_OPTION_SERIES.to_le_bytes(), b"MERDOPT\x01");
    assert_eq!(&DISC_COLLATERAL_EXT.to_le_bytes(), b"MERDCLX\x01");
    assert_eq!(&DISC_MARKET_RISK_LEDGER.to_le_bytes(), b"MERDMRL\x01");
    assert_eq!(&DISC_CORRELATION_CLUSTER.to_le_bytes(), b"MERDCLR\x01");
    assert_eq!(&DISC_TRANCHE_VAULT.to_le_bytes(), b"MERDTRV\x01");
    assert_eq!(&DISC_WITHDRAW_TICKET.to_le_bytes(), b"MERDWDT\x01");

    // Hard ABI invariance checks on live Stage 1 accounts
    assert_eq!(core::mem::size_of::<MarginAccount>(), MARGIN_ACCOUNT_SIZE);
    assert_eq!(core::mem::size_of::<MarginAccount>(), 1_280);
    assert_eq!(core::mem::align_of::<MarginAccount>(), 8);
    assert_eq!(core::mem::offset_of!(MarginAccount, last_health_slot), 104);
    assert_eq!(core::mem::offset_of!(MarginAccount, perp_positions), 128);
    assert_eq!(core::mem::offset_of!(MarginAccount, outcome_positions), 512);

    assert_eq!(core::mem::size_of::<MarketState>(), MARKET_STATE_SIZE);
    assert_eq!(core::mem::size_of::<MarketState>(), 1_024);
    assert_eq!(core::mem::align_of::<MarketState>(), 8);
    let m = MarketState::zeroed();
    assert_eq!(m._reserved.len(), 41);
    assert_eq!(core::mem::size_of_val(&m._reserved), 328);

    assert_eq!(core::mem::size_of::<GlobalConfig>(), GLOBAL_CONFIG_SIZE);
    assert_eq!(core::mem::size_of::<GlobalConfig>(), 512);
    assert_eq!(core::mem::align_of::<GlobalConfig>(), 8);
}

#[test]
fn test_opcodes_payloads_and_margin_last_health_slot_helpers() {
    let expected = [
        (0x0Au8, InstructionOpcode::InitOptionSeries, 0u8),
        (0x0Bu8, InstructionOpcode::InitTrancheVault, 0u8),
        (0x0Cu8, InstructionOpcode::InitRiskLedgerOrCluster, 0u8),
        (0x15u8, InstructionOpcode::MarkOrExpireOptionSeries, 1u8),
        (0x25u8, InstructionOpcode::ExecuteSafetyWaterfall, 2u8),
        (0x35u8, InstructionOpcode::ManageTrancheVault, 3u8),
        (0x4Bu8, InstructionOpcode::ManageCollateralExt, 4u8),
        (0x4Cu8, InstructionOpcode::TradeOrSettleOptionSeries, 4u8),
    ];
    for (byte, op, tier) in expected {
        assert_eq!(InstructionOpcode::try_from(byte), Ok(op));
        assert_eq!(op.ace_priority_tier(), tier);
        let buf = [byte, 0xAA];
        let (parsed, rest) = parse_opcode(&buf).expect("parse");
        assert_eq!(parsed, op);
        assert_eq!(rest, &[0xAA]);
    }
    assert_eq!(CLOSE_TARGET_OPTION_SERIES, 6);
    assert_eq!(CLOSE_TARGET_WITHDRAW_TICKET, 7);
    assert_eq!(CLOSE_TARGET_COLLATERAL_EXT, 8);

    // Payload sizes & safe decoders
    assert_eq!(core::mem::size_of::<InitOptionSeriesArgs>(), 328);
    assert_eq!(core::mem::size_of::<InitTrancheVaultArgs>(), 88);
    assert_eq!(core::mem::size_of::<InitRiskLedgerOrClusterArgs>(), 120);
    assert_eq!(core::mem::size_of::<MarkOrExpireOptionSeriesArgs>(), 152);
    assert_eq!(core::mem::size_of::<ExecuteSafetyWaterfallArgs>(), 64);
    assert_eq!(core::mem::size_of::<ManageTrancheVaultArgs>(), 40);
    assert_eq!(core::mem::size_of::<ManageCollateralExtArgs>(), 32);
    assert_eq!(core::mem::size_of::<TradeOrSettleOptionSeriesArgs>(), 32);

    assert_eq!(
        decode_init_option_series_args(&[0u8; 327]),
        Err(MeridianError::PayloadTooShort)
    );
    assert!(decode_init_option_series_args(&[0u8; 328]).is_ok());
    assert!(decode_init_tranche_vault_args(&[0u8; 88]).is_ok());
    assert!(decode_init_risk_ledger_or_cluster_args(&[0u8; 120]).is_ok());
    assert!(decode_mark_or_expire_option_series_args(&[0u8; 152]).is_ok());
    assert!(decode_execute_safety_waterfall_args(&[0u8; 64]).is_ok());
    assert!(decode_manage_tranche_vault_args(&[0u8; 40]).is_ok());
    assert!(decode_manage_collateral_ext_args(&[0u8; 32]).is_ok());
    assert!(decode_trade_or_settle_option_series_args(&[0u8; 32]).is_ok());

    // MarginAccount last_health_slot active pledge helper
    let mut margin = alloc_pod::<MarginAccount>();
    assert!(!margin.has_active_collateral_ext());
    assert_eq!(margin.collateral_ext_cached_value_micro(), 0);
    margin.set_collateral_ext_pledge(true, 45_000_000);
    assert!(margin.has_active_collateral_ext());
    assert_eq!(margin.collateral_ext_cached_value_micro(), 45_000_000);
    margin.set_collateral_ext_pledge(false, 0);
    assert!(!margin.has_active_collateral_ext());
    assert_eq!(margin.last_health_slot, 0);
}

#[test]
fn test_structured_series_inspection_and_collateral_ext_haircut_floors() {
    let now_ts = 1_700_000_000i64;
    let mut buf = [0u8; STRUCTURED_NOTE_SERIES_SIZE];
    buf[0..8].copy_from_slice(&DISC_STRUCTURED_NOTE_SERIES.to_le_bytes());
    let mint = [0x77u8; 32];
    buf[STRUCTURED_SERIES_RECEIPT_MINT_OFFSET..STRUCTURED_SERIES_RECEIPT_MINT_OFFSET + 32]
        .copy_from_slice(&mint);
    buf[STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET..STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET + 8]
        .copy_from_slice(&1_000_000u64.to_le_bytes()); // $1.00 par
    buf[STRUCTURED_SERIES_EXPIRY_TS_OFFSET..STRUCTURED_SERIES_EXPIRY_TS_OFFSET + 8]
        .copy_from_slice(&(now_ts + 86_400).to_le_bytes());
    buf[STRUCTURED_SERIES_STRIKE_PRICE_OFFSET..STRUCTURED_SERIES_STRIKE_PRICE_OFFSET + 8]
        .copy_from_slice(&150_000_000u64.to_le_bytes()); // $150 SOL Reverse Convertible strike
    buf[STRUCTURED_SERIES_TEMPLATE_KIND_OFFSET] = 4; // TEMPLATE_REVERSE_CONVERTIBLE
    buf[STRUCTURED_SERIES_SERIES_TYPE_OFFSET] = 0; // SERIES_TYPE_FIXED
    buf[STRUCTURED_SERIES_STATUS_OFFSET] = 1; // SERIES_STATUS_ACTIVE

    let (nav, read_mint, status) = read_structured_series_nav_and_mint(&buf).expect("valid series");
    assert_eq!(nav, 1_000_000);
    assert_eq!(read_mint, mint);
    assert_eq!(status, 1);

    // Reject wrong size or wrong discriminator
    assert_eq!(
        read_structured_series_nav_and_mint(&buf[..511]),
        Err(MeridianError::InvalidAccountSize)
    );
    let mut bad_disc = buf;
    bad_disc[0] ^= 1;
    assert_eq!(
        read_structured_series_nav_and_mint(&bad_disc),
        Err(MeridianError::InvalidDiscriminator)
    );

    // Active Reverse Convertible at par ($150 spot >= $150 strike), 1000 bps floor -> 90% LTV = $90.00
    let (val_note, hc_note, mint_out, st_out) = compute_structured_collateral_ext_value_micro(
        &buf,
        100_000_000,
        6,
        200,
        150_000_000,
        now_ts,
        true,
    )
    .expect("note val");
    assert_eq!(hc_note, 1_000);
    assert_eq!(val_note, 90_000_000);
    assert_eq!(mint_out, mint);
    assert_eq!(st_out, 1);

    // -80% SOL spot crash ($150 -> $30) with stale par nav_per_share_micro MUST drop valuation to $18.00!
    let (val_crash, _, _, _) = compute_structured_collateral_ext_value_micro(
        &buf,
        100_000_000,
        6,
        200,
        30_000_000,
        now_ts,
        false,
    )
    .expect("crashed note val");
    assert_eq!(val_crash, 18_000_000); // 100 * ($30/$150 = $0.20) * 0.90 = $18.00

    // Expired active note: rejected on new pledge, valued at $0 on existing positions
    assert_eq!(
        compute_structured_collateral_ext_value_micro(
            &buf,
            100_000_000,
            6,
            200,
            150_000_000,
            now_ts + 86_400,
            true,
        ),
        Err(MeridianError::OptionSeriesExpired)
    );
    let (val_exp, _, _, _) = compute_structured_collateral_ext_value_micro(
        &buf,
        100_000_000,
        6,
        200,
        150_000_000,
        now_ts + 86_400,
        false,
    )
    .expect("expired existing");
    assert_eq!(val_exp, 0);

    // KO / Credit Default / Settled states rejected on new pledge; terminal payout honored on existing
    let mut ko_buf = buf;
    ko_buf[STRUCTURED_SERIES_STATUS_OFFSET] = 7; // SERIES_STATUS_KNOCKED_OUT
    assert_eq!(
        compute_structured_collateral_ext_value_micro(
            &ko_buf,
            100_000_000,
            6,
            200,
            150_000_000,
            now_ts,
            true,
        ),
        Err(MeridianError::InvalidCollateralSource)
    );
    let mut ki_buf = buf;
    ki_buf[STRUCTURED_SERIES_STATUS_OFFSET] = 3; // SERIES_STATUS_KNOCKED_IN
    ki_buf[STRUCTURED_SERIES_SETTLED_PAYOUT_OFFSET..STRUCTURED_SERIES_SETTLED_PAYOUT_OFFSET + 8]
        .copy_from_slice(&220_000u64.to_le_bytes()); // $0.22 settled payout
    let (val_ki, _, _, _) = compute_structured_collateral_ext_value_micro(
        &ki_buf,
        100_000_000,
        6,
        200,
        150_000_000,
        now_ts,
        false,
    )
    .expect("terminal settled payout");
    assert_eq!(val_ki, 19_800_000); // 100 * $0.22 * 0.90 = $19.80

    // Invalid status (0 or > 9) rejected unconditionally
    let mut bad_st = buf;
    bad_st[STRUCTURED_SERIES_STATUS_OFFSET] = 10;
    assert_eq!(
        compute_structured_collateral_ext_value_micro(
            &bad_st,
            100_000_000,
            6,
            200,
            150_000_000,
            now_ts,
            false,
        ),
        Err(MeridianError::InvalidCollateralSource)
    );

    // mUSD-Senior haircut floor >= 1000 bps
    let mut senior = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(
        &mut senior,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        100_000_000,
        1_700_000_000,
    )
    .expect("init senior");
    let (val_sr, hc_sr) =
        compute_tranche_collateral_ext_value_micro(&senior, 100_000_000, 6, 500).expect("sr val");
    assert_eq!(hc_sr, 1_000);
    assert_eq!(val_sr, 90_000_000);

    // mTAIL & mLP haircut floor >= 3500 bps (hint=1000 clamped to 3500 -> 65% LTV)
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(
        &mut m_tail,
        TRANCHE_MTAIL,
        1,
        0,
        0,
        100_000_000,
        1_700_000_000,
    )
    .expect("init mTAIL");
    let (val_tail, hc_tail) =
        compute_tranche_collateral_ext_value_micro(&m_tail, 100_000_000, 6, 1_000)
            .expect("tail val");
    assert_eq!(hc_tail, 3_500);
    assert_eq!(val_tail, 65_000_000);

    // SITG cannot be pledged
    let mut sitg = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 0, 0, 0, 100_000_000, 1_700_000_000)
        .expect("init sitg");
    assert_eq!(
        compute_tranche_collateral_ext_value_micro(&sitg, 10_000_000, 6, 5_000),
        Err(MeridianError::InvalidCollateralSource)
    );
    assert_eq!(
        compute_collateral_ext_value_micro(
            100_000_000,
            1_050_000,
            6,
            COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
            0,
            200,
        ),
        Ok((94_500_000, 1_000))
    );
    assert_eq!(
        compute_collateral_ext_value_micro(
            10_000_000,
            1_000_000,
            8,
            COLLATERAL_SOURCE_TRANCHE_VAULT_SPL,
            TRANCHE_MLP,
            3_500,
        ),
        Err(MeridianError::InvalidCollateralSource)
    );
}

#[test]
fn test_erc4626_virtual_shares_deposit_sandwich_and_withdrawal_haircuts() {
    let mut sitg = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(
        &mut sitg,
        TRANCHE_SITG,
        0,
        0,
        0,
        5_000_000_000,
        1_700_000_000,
    )
    .expect("sitg");
    assert_eq!(sitg.allow_deposit, 0);
    assert_eq!(
        compute_tranche_deposit_shares(&sitg, MIN_DEPOSIT_MICRO, 1),
        Err(MeridianError::DepositsDisabled)
    );

    let mut m_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 0, 1_700_000_000).expect("mlp");
    assert_eq!(m_lp.notice_sec, 259_200);
    assert_eq!(m_lp.epoch_sec, 43_200);

    // Below minimum deposit rejected
    assert_eq!(
        compute_tranche_deposit_shares(&m_lp, MIN_DEPOSIT_MICRO - 1, 1),
        Err(MeridianError::DepositBelowMinimum)
    );

    // First deposit $1,000 -> virtual shares/assets prevent inflation attack
    let expected_s1 = 1_000_000_000u128 * VIRTUAL_SHARES / VIRTUAL_ASSETS;
    let s1 = apply_tranche_deposit(&mut m_lp, 1_000_000_000, 1).expect("dep1");
    assert_eq!(s1 as u128, expected_s1);
    assert_eq!(m_lp.total_shares.to_u128(), expected_s1);

    // Attacker front-runs +$500 positive unrealized inventory PnL:
    // Deposit NAV includes +unrealized_pnl_inv_micro ($1,500), withdraw NAV excludes it ($1,000)!
    m_lp.unrealized_pnl_inv_micro = 500_000_000;
    let s_attacker = apply_tranche_deposit(&mut m_lp, 1_500_000_000, 1).expect("dep attacker");
    // Attacker pays $1.50/share -> gets ~1,000 shares (~1_000_333_111 with 1e6 virtual offset), NOT 1,500 shares!
    assert!(s_attacker > 999_000_000 && s_attacker < 1_001_000_000);

    // Now test queued withdrawals, gate halving (Q > 25%), haircuts & partial FIFO settle
    let mut vault = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut vault, TRANCHE_MTAIL, 1, 0, 0, 0, 1_700_000_000)
        .expect("mtail");
    let _ = apply_tranche_deposit(&mut vault, 1_000_000_000, 1).expect("seed mtail"); // 1,000 shares, $1,000
    vault.locked_exposure_micro = 850_000_000; // 85% utilization (> 70% kink)
    vault.in_stress_mode = 1;
    vault.endogenous_group_iv_bps = 15_000; // > 120% IV -> halves epoch cap (1500 -> 750 bps) + IV addon

    let mut ticket = alloc_pod::<WithdrawNoticeTicket>();
    ticket.tranche_kind = TRANCHE_MTAIL;
    ticket.shares = AlignedU128::from_u128(300_000_000); // 30% queue (> 25%)
    ticket.requested_ts_s = 1_700_000_000;
    ticket.earliest_settle_ts_s = 1_700_000_000 + vault.notice_sec as i64;
    ticket.share_epoch_at_req = vault.share_epoch;
    ticket.status = TICKET_STATUS_PENDING;
    vault.queued_shares_total = AlignedU128::from_u128(300_000_000);
    vault.total_tickets_active = 1;

    // Before maturity -> rejected
    assert_eq!(
        compute_tranche_withdraw_quote_and_haircut(
            &vault,
            &ticket,
            1_000_000_000,
            ticket.earliest_settle_ts_s - 1,
        ),
        Err(MeridianError::WithdrawNoticeNotMatured)
    );

    // At maturity: effective cap halved to 250 bps ($25 out of $1000), so $300 ticket partially settles!
    let q1 = compute_tranche_withdraw_quote_and_haircut(
        &vault,
        &ticket,
        1_000_000_000,
        ticket.earliest_settle_ts_s,
    )
    .expect("q1");
    assert!(!q1.is_swept_stale_or_dust);
    assert_eq!(q1.effective_epoch_cap_bps, 250);
    assert!(q1.settle_shares < 300_000_000 && q1.settle_shares > 0);
    assert!(q1.haircut_bps > vault.base_exit_fee_bps);
    assert!(q1.net_payout_micro < q1.gross_assets_micro);

    let eq_before = vault.realized_equity_micro;
    apply_tranche_withdraw_settlement(&mut vault, &mut ticket, &q1);
    assert_eq!(ticket.status, TICKET_STATUS_PENDING); // still queued for remainder!
    assert_eq!(
        vault.realized_equity_micro,
        eq_before - q1.net_payout_micro as i64
    );
    assert_eq!(vault.cum_exit_haircuts_micro, q1.haircut_micro);

    // Stale epoch sweep & dust sweep test
    let mut dust_ticket = alloc_pod::<WithdrawNoticeTicket>();
    dust_ticket.tranche_kind = TRANCHE_MTAIL;
    dust_ticket.shares = AlignedU128::from_u128(DUST_SWEEP_SHARES);
    dust_ticket.share_epoch_at_req = vault.share_epoch;
    dust_ticket.status = TICKET_STATUS_PENDING;
    vault.queued_shares_total = vault.queued_shares_total.saturating_add(DUST_SWEEP_SHARES);
    vault.total_tickets_active += 1;

    let q_dust = compute_tranche_withdraw_quote_and_haircut(
        &vault,
        &dust_ticket,
        1_000_000_000,
        1_700_000_000,
    )
    .expect("dust");
    assert!(q_dust.is_swept_stale_or_dust);
    assert_eq!(q_dust.net_payout_micro, 0);
    apply_tranche_withdraw_settlement(&mut vault, &mut dust_ticket, &q_dust);
    assert_eq!(dust_ticket.status, TICKET_STATUS_SWEPT_STALE_OR_DUST);

    // Stale share_epoch sweep after wipe
    vault.share_epoch += 1;
    let q_stale = compute_tranche_withdraw_quote_and_haircut(
        &vault,
        &ticket,
        1_000_000_000,
        ticket.earliest_settle_ts_s + 86_400,
    )
    .expect("stale");
    assert!(q_stale.is_swept_stale_or_dust);
    assert_eq!(q_stale.net_payout_micro, 0);
    apply_tranche_withdraw_settlement(&mut vault, &mut ticket, &q_stale);
    assert_eq!(ticket.status, TICKET_STATUS_SWEPT_STALE_OR_DUST);
    assert_eq!(vault.total_tickets_active, 0);

    // Senior -> mLP <= 13.2% equity & <= 85% cancelable CLOB cash covenant
    let mut senior = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(
        &mut senior,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        50_000_000_000,
        1_700_000_000,
    )
    .expect("senior");
    m_lp.instant_cancelable_clob_cash_micro = 10_000_000_000;
    // 13.2% of $50k = $6,600 binds first when CLOB cash is $10k (85% = $8,500)
    assert!(check_senior_to_mlp_covenant(&senior, &m_lp, 6_600_000_000).is_ok());
    assert_eq!(
        check_senior_to_mlp_covenant(&senior, &m_lp, 6_600_000_001),
        Err(MeridianError::SeniorCovenantBreached)
    );
    // When CLOB cash is $5k (85% = $4,250 < $6,600), 1-slot CLOB cash covenant binds!
    m_lp.instant_cancelable_clob_cash_micro = 5_000_000_000;
    assert!(check_senior_to_mlp_covenant(&senior, &m_lp, 4_250_000_000).is_ok());
    assert_eq!(
        check_senior_to_mlp_covenant(&senior, &m_lp, 4_250_000_001),
        Err(MeridianError::SeniorCovenantBreached)
    );

    // Test 2 (P1): TrancheVault withdrawal caps settle_shares proportionally to liquid_usdc_balance
    // ($1,000 vault, $900 locked, $100 liquid USDC -> 500M share ticket burns only ~101M shares for $100!)
    let mut illiq = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut illiq, TRANCHE_MUSD_SENIOR, 1, 0, 0, 0, 1_700_000_000)
        .expect("init senior illiq");
    let _ = apply_tranche_deposit(&mut illiq, 1_000_000_000, 1).expect("dep $1000");
    let mut t_illiq = alloc_pod::<WithdrawNoticeTicket>();
    t_illiq.tranche_kind = TRANCHE_MUSD_SENIOR;
    t_illiq.shares = AlignedU128::from_u128(500_000_000);
    t_illiq.requested_ts_s = 1_700_000_000;
    t_illiq.earliest_settle_ts_s = 1_700_000_000 + illiq.notice_sec as i64;
    t_illiq.share_epoch_at_req = illiq.share_epoch;
    t_illiq.status = TICKET_STATUS_PENDING;
    illiq.queued_shares_total = AlignedU128::from_u128(500_000_000);
    illiq.total_tickets_active = 1;

    let q_liq = compute_tranche_withdraw_quote_and_haircut(
        &illiq,
        &t_illiq,
        100_000_000, // Only $100 liquid USDC ($900 locked)
        t_illiq.earliest_settle_ts_s,
    )
    .expect("partial liquid settle");
    assert!(q_liq.settle_shares > 90_000_000 && q_liq.settle_shares < 110_000_000);
    assert!(q_liq.net_payout_micro > 99_000_000 && q_liq.net_payout_micro <= 100_000_000);
    assert!(q_liq.remaining_ticket_shares > 380_000_000);
    apply_tranche_withdraw_settlement(&mut illiq, &mut t_illiq, &q_liq);
    assert_eq!(t_illiq.status, TICKET_STATUS_PENDING);
    assert_eq!(
        compute_tranche_withdraw_quote_and_haircut(
            &illiq,
            &t_illiq,
            0,
            t_illiq.earliest_settle_ts_s + illiq.epoch_sec as i64,
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );
}

#[test]
fn test_bad_debt_waterfall_tiers_anomaly_and_senior_basis_reserve() {
    let mut sitg = alloc_pod::<TrancheVaultState>();
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    let mut senior = alloc_pod::<TrancheVaultState>();

    init_tranche_vault_defaults(
        &mut sitg,
        TRANCHE_SITG,
        0,
        0,
        0,
        3_500_000_000_000,
        1_700_000_000,
    )
    .expect("sitg");
    sitg.sitg_basis_reserve_micro = 1_500_000_000_000;
    init_tranche_vault_defaults(
        &mut m_tail,
        TRANCHE_MTAIL,
        1,
        0,
        0,
        10_000_000_000_000,
        1_700_000_000,
    )
    .expect("mtail");
    init_tranche_vault_defaults(
        &mut m_lp,
        TRANCHE_MLP,
        1,
        0,
        0,
        20_000_000_000_000,
        1_700_000_000,
    )
    .expect("mlp");
    init_tranche_vault_defaults(
        &mut senior,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        50_000_000_000_000,
        1_700_000_000,
    )
    .expect("senior");

    let mut cluster = alloc_pod::<CorrelationClusterState>();
    cluster.cluster_id = 1;

    // 1. Ungraduated permissionless market (market_tier == 0): 0 vault drain -> 100% ADL
    let mut ungrad_ledger = alloc_pod::<MarketRiskLedger>();
    ungrad_ledger.market_id = 100;
    ungrad_ledger.cluster_id = 1;
    ungrad_ledger.d_eff_micro = 1_000_000_000_000;
    ungrad_ledger.market_tier = MARKET_TIER_PERMISSIONLESS_UNGRADUATED;
    let out_ungrad = execute_bad_debt_waterfall_6step(
        &mut ungrad_ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        10_000_000_000,
        0,
        1_700_000_010,
    )
    .expect("ungrad");
    assert_eq!(out_ungrad.sitg_absorbed_micro, 0);
    assert_eq!(out_ungrad.m_tail_absorbed_micro, 0);
    assert_eq!(out_ungrad.m_lp_absorbed_micro, 0);
    assert_eq!(out_ungrad.adl_extinguished_micro, 10_000_000_000);

    // 2. Graduated market (market_tier == 1): cap = 0.80 * (F_burned + B_active)
    let mut grad_ledger = alloc_pod::<MarketRiskLedger>();
    grad_ledger.market_id = 101;
    grad_ledger.cluster_id = 1;
    grad_ledger.d_eff_micro = 5_000_000_000_000;
    grad_ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
    grad_ledger.grad_net_burned_fees_micro = 4_000_000_000; // $4k
    grad_ledger.grad_active_bond_micro = 1_000_000_000; // $1k -> 0.80 * $5k = $4k cap
    let out_grad = execute_bad_debt_waterfall_6step(
        &mut grad_ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        10_000_000_000, // $10k bad debt
        0,
        1_700_000_020,
    )
    .expect("grad");
    assert_eq!(
        out_grad.sitg_absorbed_micro
            + out_grad.m_tail_absorbed_micro
            + out_grad.m_lp_absorbed_micro,
        4_000_000_000
    );
    assert_eq!(out_grad.adl_extinguished_micro, 6_000_000_000);

    // 3. Blue-chip 6-step waterfall (Fee Reserve -> SITG -> mTAIL -> mLP -> ADL), Senior 100% exempt
    let mut bc_ledger = alloc_pod::<MarketRiskLedger>();
    bc_ledger.market_id = 1;
    bc_ledger.cluster_id = 1;
    bc_ledger.d_eff_micro = 50_000_000_000_000; // $50M -> 8% threshold = $4M
    bc_ledger.market_tier = MARKET_TIER_BLUE_CHIP;
    let out_bc = execute_bad_debt_waterfall_6step(
        &mut bc_ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        3_000_000_000_000, // $3M (< $4M anomaly threshold)
        200_000_000_000,   // $200k fee reserve
        1_700_000_030,
    )
    .expect("blue chip");
    assert!(!out_bc.anomaly_triggered);
    assert_eq!(out_bc.fee_reserve_used_micro, 200_000_000_000);
    assert!(out_bc.sitg_absorbed_micro > 0);
    assert!(out_bc.m_tail_absorbed_micro > 0);
    assert!(out_bc.m_lp_absorbed_micro > 0);
    assert_eq!(senior.realized_equity_micro, 50_000_000_000_000); // untouched!

    // 4. 0.08 * D_eff anomaly fast-path on next bad debt inside 10m window (> $4M total)
    let out_anom = execute_bad_debt_waterfall_6step(
        &mut bc_ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        1_500_000_000_000, // $3M + $1.5M = $4.5M > $4M (8% D_eff)
        100_000_000_000,
        1_700_000_060,
    )
    .expect("anomaly");
    assert!(out_anom.anomaly_triggered);
    assert_eq!(bc_ledger.in_anomaly_cooldown, 1);
    assert_eq!(out_anom.sitg_absorbed_micro, 0);
    assert_eq!(out_anom.adl_extinguished_micro, 1_500_000_000_000);

    // 5. Senior basis shock hits sitg_basis_reserve_micro FIRST, then SITG equity, then Senior
    let shock1 =
        settle_senior_basis_shock(&mut sitg, &mut senior, -500_000_000_000).expect("shock1");
    assert_eq!(shock1.sitg_reserve_used_micro, 500_000_000_000);
    assert_eq!(shock1.sitg_equity_used_micro, 0);
    assert_eq!(shock1.senior_loss_micro, 0);
    assert_eq!(senior.realized_equity_micro, 50_000_000_000_000);

    // Positive yield routing
    route_tranche_yield(&mut senior, 250_000_000).expect("yield");
    assert_eq!(senior.realized_equity_micro, 50_000_250_000_000);
}

#[test]
fn test_option_series_svi_bs_barrier_di_marks_and_expiry_freeze() {
    let mut series = alloc_pod::<OptionSeriesState>();
    series.series_id = 42;
    series.underlying_market_id = 1;
    series.cluster_id = 1;
    series.init_ts_s = 1_700_000_000;
    series.expiry_ts_s = 1_700_000_000 + 30 * 86_400; // 30d
    series.notional_unit_micro = 1_000_000; // 1 unit
    series.option_style = OPTION_STYLE_BARRIER_DI_PUT;
    series.strike_q64 = AlignedI128::from_i128(200 * ONE_Q64);
    series.barrier_q64 = AlignedI128::from_i128(160 * ONE_Q64);
    series.r_q64 = AlignedI128::from_i128((ONE_Q64 * 5) / 100); // 5%
    series.q_q64 = AlignedI128::ZERO;
    series.dt_obs_q64 = AlignedI128::from_i128(ONE_Q64 / 365);
    // Flat SVI surface: w = 0.04 => iv ~ sqrt(0.04 / (30/365)) ~ 69.7%
    series.svi_a_q64 = AlignedI128::from_i128((ONE_Q64 * 4) / 100);
    series.svi_b_q64 = AlignedI128::from_i128(ONE_Q64 / 20);
    series.svi_rho_q64 = AlignedI128::from_i128(-(ONE_Q64 * 25) / 100); // -2500 bps skew
    series.svi_m_q64 = AlignedI128::ZERO;
    series.svi_sigma_q64 = AlignedI128::from_i128(ONE_Q64 / 10);

    // Unbreached at S = $200 > H = $160
    eval_option_series_mark(&mut series, 200 * ONE_Q64, 1_700_000_000, false).expect("mark1");
    assert_eq!(series.status, OPTION_STATUS_ACTIVE);
    assert_eq!(series.barrier_breached, 0);
    assert_eq!(series.implied_skew_bps, -2_500);
    assert!(series.call_mark_micro > 0 && series.put_mark_micro > 0);
    assert!(series.barrier_di_put_mark_micro > 0);
    assert!(series.barrier_di_put_mark_micro <= series.put_mark_micro);
    assert!(series.mark_iv_bps > 0);

    // Breach barrier at S = $155 <= H = $160 -> latches barrier_breached = 1 and equals Vanilla Put
    eval_option_series_mark(&mut series, 155 * ONE_Q64, 1_700_100_000, false).expect("mark2");
    assert_eq!(series.barrier_breached, 1);
    assert_eq!(series.barrier_breach_ts_s, 1_700_100_000);
    assert_eq!(series.barrier_di_put_mark_micro, series.put_mark_micro);

    // Expiry freeze at S = $170 (K = $200 -> put payoff = $30, call = $0, barrier breached so DI put = $30)
    let exp_ts = series.expiry_ts_s;
    assert_eq!(
        eval_option_series_mark(&mut series, 170 * ONE_Q64, exp_ts, false),
        Err(MeridianError::OptionSeriesExpired)
    );
    eval_option_series_mark(&mut series, 170 * ONE_Q64, exp_ts, true).expect("freeze");
    assert_eq!(series.status, OPTION_STATUS_EXPIRED_MARKED);
    assert_ne!(series.flags & OPTION_FLAG_SETTLE_FROZEN, 0);
    assert_eq!(series.settlement_payout_call_micro, 0);
    assert_eq!(series.settlement_payout_put_micro, 30_000_000);
    assert_eq!(series.settlement_payout_barrier_put_micro, 30_000_000);

    // Vanilla call check on micro-price scale ($0.001)
    let mut micro_series = alloc_pod::<OptionSeriesState>();
    micro_series.series_id = 43;
    micro_series.expiry_ts_s = 1_700_000_000 + 30 * 86_400;
    micro_series.notional_unit_micro = 1_000_000_000; // 1,000 units
    micro_series.option_style = OPTION_STYLE_VANILLA;
    micro_series.strike_q64 = AlignedI128::from_i128(ONE_Q64 / 1000);
    micro_series.svi_a_q64 = AlignedI128::from_i128((ONE_Q64 * 4) / 100);
    micro_series.svi_sigma_q64 = AlignedI128::from_i128(ONE_Q64 / 10);
    eval_option_series_mark(&mut micro_series, ONE_Q64 / 1000, 1_700_000_000, false)
        .expect("micro scale");
    assert!(micro_series.call_mark_micro > 0);
}

#[test]
fn test_stage2a_effective_market_var_cap_4legs_and_sybil_ev_proof() {
    let now_ts = 1_760_000_000i64;
    let mut ledger = alloc_pod::<MarketRiskLedger>();
    ledger.market_id = 0x8001;
    ledger.cluster_id = 1;

    // Ungraduated permissionless market -> always $0 vault backstop
    ledger.market_tier = MARKET_TIER_PERMISSIONLESS_UNGRADUATED;
    ledger.d_eff_micro = 1_000_000_000_000;
    ledger.grad_net_burned_fees_micro = 50_000_000_000;
    ledger.grad_active_bond_micro = 50_000_000_000;
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 500_000_000_000, now_ts),
        0
    );

    // Graduated market: test all 4 distinct binding legs
    ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
    ledger.d_eff_micro = 100_000_000_000; // $100k -> 0.25*D_eff = $25k, 0.08*D_eff = $8k
    ledger.grad_net_burned_fees_micro = 40_000_000_000; // $40k
    ledger.grad_active_bond_micro = 10_000_000_000; // $10k -> 0.80*(F+B) = $40k

    // Leg 1: `agg_tranche_cap_micro` binds ($5k < $25k < $40k)
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 5_000_000_000, now_ts),
        5_000_000_000
    );

    // Leg 3: `0.25 * D_eff` binds ($25k < $40k < $100k)
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts),
        25_000_000_000
    );

    // Leg 2: `0.80 * (F_burned + B_active)` binds ($2.4k < $25k < $100k)
    ledger.grad_net_burned_fees_micro = 2_500_000_000; // $2,500
    ledger.grad_active_bond_micro = 500_000_000; // $500 -> 0.80 * $3,000 = $2,400
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts),
        2_400_000_000
    );

    // Leg 4a: `0.08 * D_eff` anomaly fast-path via active cooldown
    ledger.grad_net_burned_fees_micro = 40_000_000_000;
    ledger.grad_active_bond_micro = 10_000_000_000;
    ledger.in_anomaly_cooldown = 1;
    ledger.anomaly_cooldown_until_ts_s = now_ts + 300;
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts),
        8_000_000_000
    );
    // Once cooldown expires (`now_ts >= until`) and 10m bad debt is 0 -> returns to `0.25 * D_eff` ($25k)
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts + 300),
        25_000_000_000
    );

    // Leg 4b: `0.08 * D_eff` anomaly fast-path via active `agg_bad_debt_10m_micro > floor(0.08 * D_eff)`
    // and `[P2-1]` automatic expiry after `>= ANOMALY_WINDOW_SEC` (600s)!
    ledger.in_anomaly_cooldown = 0;
    ledger.anomaly_window_start_ts_s = now_ts;
    ledger.agg_bad_debt_10m_micro = 8_000_000_001;
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts),
        8_000_000_000
    );
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts + 599),
        8_000_000_000
    );
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts + 600),
        25_000_000_000
    );

    // Blue-chip tier enforces `min(agg_tranche_cap_micro, R_anomaly_fastpath)` only
    let mut bc = alloc_pod::<MarketRiskLedger>();
    bc.market_tier = MARKET_TIER_BLUE_CHIP;
    bc.d_eff_micro = 25_000_000_000_000; // $25M -> 8% = $2M
    bc.grad_net_burned_fees_micro = 0;
    bc.grad_active_bond_micro = 0;
    assert_eq!(
        compute_effective_market_var_cap_micro(&bc, 5_000_000_000_000, now_ts),
        5_000_000_000_000
    );
    bc.in_anomaly_cooldown = 1;
    bc.anomaly_cooldown_until_ts_s = now_ts + 600;
    assert_eq!(
        compute_effective_market_var_cap_micro(&bc, 5_000_000_000_000, now_ts),
        2_000_000_000_000
    );

    // Verify `execute_bad_debt_waterfall_6step` enforces the `0.25 * D_eff` leg on `MARKET_TIER_GRADUATED_CAP`
    let mut sitg = alloc_pod::<TrancheVaultState>();
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    let mut senior = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 0, 0, 0, 500_000_000_000, now_ts)
        .expect("sitg");
    init_tranche_vault_defaults(&mut m_tail, TRANCHE_MTAIL, 1, 0, 0, 1_000_000_000_000, now_ts)
        .expect("mtail");
    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 2_000_000_000_000, now_ts)
        .expect("mlp");
    init_tranche_vault_defaults(
        &mut senior,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        5_000_000_000_000,
        now_ts,
    )
    .expect("senior");

    let mut cluster = alloc_pod::<CorrelationClusterState>();
    cluster.cluster_id = 7;
    let mut depth_bound_ledger = alloc_pod::<MarketRiskLedger>();
    depth_bound_ledger.market_id = 0x8002;
    depth_bound_ledger.cluster_id = 7;
    depth_bound_ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
    depth_bound_ledger.d_eff_micro = 100_000_000_000; // $100k -> 0.25*D_eff = $25k, 0.08*D_eff = $8k
    depth_bound_ledger.grad_net_burned_fees_micro = 40_000_000_000; // 0.80*(F+B) = $40k > $25k
    depth_bound_ledger.grad_active_bond_micro = 10_000_000_000;

    // 4 shocks of $7.5k each separated by 601s (never tripping 10m $8k anomaly) => total $30k bad debt
    // capped strictly at $25k (`0.25 * D_eff`) across SITG + mTAIL + mLP, with $5k ADL & $0 Senior loss!
    let mut total_absorbed: u64 = 0;
    let mut total_adl: u64 = 0;
    for i in 0..4i64 {
        let out = execute_bad_debt_waterfall_6step(
            &mut depth_bound_ledger,
            &mut cluster,
            &mut sitg,
            &mut m_tail,
            &mut m_lp,
            7_500_000_000,
            0,
            now_ts + i * 601,
        )
        .expect("shock");
        assert!(!out.anomaly_triggered);
        total_absorbed +=
            out.sitg_absorbed_micro + out.m_tail_absorbed_micro + out.m_lp_absorbed_micro;
        total_adl += out.adl_extinguished_micro;
    }
    assert_eq!(total_absorbed, 25_000_000_000);
    assert_eq!(total_adl, 5_000_000_000);
    assert_eq!(senior.realized_equity_micro, 5_000_000_000_000);

    // 50-wallet Sybil wash-graduation economic proof across TVLs $1M..$50M (`EV <= -20%` Day 1-30 AND Day 32)
    let tvls_micro: [u64; 5] = [
        1_000_000_000_000,  // $1M
        5_000_000_000_000,  // $5M
        10_000_000_000_000, // $10M
        25_000_000_000_000, // $25M
        50_000_000_000_000, // $50M
    ];
    for tvl in tvls_micro {
        // Aggregate vault cap (~5% of TVL across SITG + mTAIL + mLP)
        let agg_cap = tvl / 20;
        let f_burned = MICRO_GRAD_MIN_REAL_FEES_MICRO; // $2,500 net burned (0% pre-grad rebate!)
        let b_active = 500_000_000u64; // $500 creator bond

        // Day 1-30: bond locked & slashable (`cost = F + B = $3,000`)
        let mut sybil_ledger = alloc_pod::<MarketRiskLedger>();
        sybil_ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
        sybil_ledger.d_eff_micro = 100_000_000_000; // $100k
        sybil_ledger.grad_net_burned_fees_micro = f_burned;
        sybil_ledger.grad_active_bond_micro = b_active;
        let max_extract_day1_30 =
            compute_effective_market_var_cap_micro(&sybil_ledger, agg_cap, now_ts);
        let cost_day1_30 = f_burned + b_active;
        assert_eq!(max_extract_day1_30, 2_400_000_000);
        // Exact integer proof: `max_extract / cost <= 0.80` => `EV <= -20.00%`!
        assert!(max_extract_day1_30 * 100 <= 80 * cost_day1_30);

        // Day 32 post-reclaim: `grad_active_bond_micro -> 0` immediately (`cost = F = $2,500`)
        sybil_ledger.grad_active_bond_micro = 0;
        let max_extract_day32 =
            compute_effective_market_var_cap_micro(&sybil_ledger, agg_cap, now_ts + GRAD_CLAWBACK_LOCK_S + 86_400);
        assert_eq!(max_extract_day32, 2_000_000_000);
        assert!(max_extract_day32 * 100 <= 80 * f_burned);
    }
}

#[test]
fn test_stage2a_hardened_4gate_dispersion_velocity_and_zero_pregrad_rebate() {
    assert_eq!(GRAD_MAX_HOURLY_FEE_CREDIT_BPS, 500);
    assert_eq!(GRAD_MIN_N_EFF_E2, 1_000);
    assert_eq!(GRAD_CLAWBACK_LOCK_S, 30 * 86_400);

    // 1. Herfindahl dispersion `N_eff_e2 = floor(10^10 / sum(s_i^2))`
    assert_eq!(compute_effective_trader_dispersion_n_eff_e2(&[]), 0);
    assert_eq!(compute_effective_trader_dispersion_n_eff_e2(&[10_000]), 100); // 1 whale -> 1.00 (REJECT)
    assert_eq!(
        compute_effective_trader_dispersion_n_eff_e2(&[2_000; 5]),
        500
    ); // 5 equal -> 5.00 (REJECT)
    assert_eq!(
        compute_effective_trader_dispersion_n_eff_e2(&[1_000; 10]),
        1_000
    ); // 10 equal -> 10.00 (PASS)
    assert_eq!(
        compute_effective_trader_dispersion_n_eff_e2(&[500; 20]),
        2_000
    ); // 20 equal -> 20.00 (PASS)
    // 1 whale (55%) + 9 dust wallets (5% each) -> N_eff = 3.07 < 10.00 (REJECT)
    assert_eq!(
        compute_effective_trader_dispersion_n_eff_e2(&[
            5_500, 500, 500, 500, 500, 500, 500, 500, 500, 500
        ]),
        307
    );
    // Malformed share sums (`!= 10_000`) fail closed to `0`
    assert_eq!(
        compute_effective_trader_dispersion_n_eff_e2(&[5_000, 4_999]),
        0
    );
    assert_eq!(
        compute_effective_trader_dispersion_n_eff_e2(&[5_000, 5_001]),
        0
    );

    // 2. `5%/hr` graduation fee-credit velocity cap (`$125/hr` for `$2,500` min fees)
    assert_eq!(
        compute_capped_hourly_fee_credit_micro(2_500_000_000, 0, MICRO_GRAD_MIN_REAL_FEES_MICRO),
        0
    );
    assert_eq!(
        compute_capped_hourly_fee_credit_micro(2_500_000_000, -100, MICRO_GRAD_MIN_REAL_FEES_MICRO),
        0
    );
    assert_eq!(
        compute_capped_hourly_fee_credit_micro(
            2_500_000_000,
            1_800,
            MICRO_GRAD_MIN_REAL_FEES_MICRO
        ),
        62_500_000 // $62.50 in 30m
    );
    assert_eq!(
        compute_capped_hourly_fee_credit_micro(
            2_500_000_000,
            3_600,
            MICRO_GRAD_MIN_REAL_FEES_MICRO
        ),
        125_000_000 // $125.00 max in 1h (5% of $2,500)
    );
    assert_eq!(
        compute_capped_hourly_fee_credit_micro(50_000_000, 3_600, MICRO_GRAD_MIN_REAL_FEES_MICRO),
        50_000_000 // Below hourly cap -> full credit
    );
    assert_eq!(
        compute_capped_hourly_fee_credit_micro(
            2_500_000_000,
            20 * 3_600,
            MICRO_GRAD_MIN_REAL_FEES_MICRO
        ),
        2_500_000_000 // Full $2,500 requires >= 20h
    );
    // Extreme overflow inputs never panic
    assert_eq!(
        compute_capped_hourly_fee_credit_micro(u64::MAX, i64::MAX, u64::MAX),
        u64::MAX
    );

    // 3. Hardened 4-Gate graduation evaluator
    let pass_n_eff = compute_effective_trader_dispersion_n_eff_e2(&[1_000; 10]);
    let fail_n_eff = compute_effective_trader_dispersion_n_eff_e2(&[2_000; 5]);
    assert!(evaluate_hardened_4gate_graduation(
        MICRO_GRAD_MIN_CKPTS as u32,
        MICRO_GRAD_MIN_REAL_FEES_MICRO,
        50_000_000_000,
        pass_n_eff,
        0,
    )
    .is_ok());
    assert_eq!(
        evaluate_hardened_4gate_graduation(72, MICRO_GRAD_MIN_REAL_FEES_MICRO, 50_000_000_000, pass_n_eff, 0),
        Err(MeridianError::InvalidLeverageParameters)
    );
    assert_eq!(
        evaluate_hardened_4gate_graduation(
            73,
            MICRO_GRAD_MIN_REAL_FEES_MICRO - 1,
            50_000_000_000,
            pass_n_eff,
            0
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );
    assert_eq!(
        evaluate_hardened_4gate_graduation(73, MICRO_GRAD_MIN_REAL_FEES_MICRO, 0, pass_n_eff, 0),
        Err(MeridianError::InvalidLeverageParameters)
    );
    assert_eq!(
        evaluate_hardened_4gate_graduation(
            73,
            MICRO_GRAD_MIN_REAL_FEES_MICRO,
            50_000_000_000,
            fail_n_eff,
            0
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );
    assert_eq!(
        evaluate_hardened_4gate_graduation(
            73,
            MICRO_GRAD_MIN_REAL_FEES_MICRO,
            50_000_000_000,
            pass_n_eff,
            1
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 4. Pre-graduation micro-slab markets strictly grant `0%` maker rebates
    let mut mkt = alloc_pod::<MarketState>();
    mkt.base_maker_rebate_bps = -5;
    mkt._pad_dcr = MICRO_FLAG_ISOLATED as u16;
    assert!(mkt.is_micro_slab_pre_grad());
    assert_eq!(effective_market_maker_rebate_bps(&mkt), 0);

    // Once graduated (or on a core market), configured rebate applies
    mkt._pad_dcr = (MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED) as u16;
    assert!(!mkt.is_micro_slab_pre_grad());
    assert_eq!(effective_market_maker_rebate_bps(&mkt), 5);

    mkt._pad_dcr = 0; // Core market
    assert_eq!(effective_market_maker_rebate_bps(&mkt), 5);
    mkt.base_maker_rebate_bps = 2; // Positive = no rebate
    assert_eq!(effective_market_maker_rebate_bps(&mkt), 0);
}

#[test]
fn test_stage2a_round1_audit_p0_p1_p2_invariants() {
    use meridian_core::{
        execute_hybrid_trade_with_markets, init_global_config, init_market_and_slab_full,
        manage_micro_slab, place_maker_order_with_markets, run_micro_slab_waterfall,
        set_micro_mode, HybridTradeArgs, InitGlobalArgs, InitMarketArgs, ManageMicroSlabArgs,
        MicroSlabInitExt, OrderbookSlab, PlaceMakerArgs, INSTRUMENT_LINEAR_PERP,
        MICRO_ACTION_CLAIM_CREATOR_FEES, MICRO_FLAG_BOND_RECLAIMED, MICRO_FLAG_BOND_SLASHED,
        MICRO_FLAG_WIND_DOWN, MICRO_GRAD_BOND_LOCK_S, MICRO_MIN_BOND_MICRO_USDC,
        MICRO_MODE_MIRROR_MASK, ORDER_FLAG_POST_ONLY, RESOLUTION_PERPETUAL, TIF_FILL_OR_KILL,
    };

    let now_ts = 1_760_000_000i64;

    // -------------------------------------------------------------------------
    // 1. [S2A-P0-3] Lifetime `R_eff` conservation bound across 24h resets
    //    (zero same-day double subtraction AND Day-2 cannot re-drain 0.80*(F+B)!)
    // -------------------------------------------------------------------------
    let mut sitg = alloc_pod::<TrancheVaultState>();
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 0, 0, 0, 500_000_000_000, now_ts)
        .expect("sitg");
    init_tranche_vault_defaults(&mut m_tail, TRANCHE_MTAIL, 1, 0, 0, 1_000_000_000_000, now_ts)
        .expect("mtail");
    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 2_000_000_000_000, now_ts)
        .expect("mlp");

    let mut cluster = alloc_pod::<CorrelationClusterState>();
    cluster.cluster_id = 11;

    let mut ledger = alloc_pod::<MarketRiskLedger>();
    ledger.market_id = 0x8020;
    ledger.cluster_id = 11;
    ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
    ledger.d_eff_micro = 100_000_000_000; // $100k -> 0.25*D_eff = $25k, 0.08*D_eff = $8k
    ledger.grad_net_burned_fees_micro = MICRO_GRAD_MIN_REAL_FEES_MICRO; // $2,500
    ledger.grad_active_bond_micro = 500_000_000; // $500 -> 0.80*(F+B) = $2,400

    // Day 1 Shock #1 ($1,000) + Day 1 Shock #2 at +601s ($2,000):
    // Must absorb exact $1,000 + $1,400 = $2,400 (ZERO double-subtraction!) with $600 ADL.
    let out1 = execute_bad_debt_waterfall_6step(
        &mut ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        1_000_000_000,
        0,
        now_ts,
    )
    .expect("day1 shock1");
    assert_eq!(
        out1.sitg_absorbed_micro + out1.m_tail_absorbed_micro + out1.m_lp_absorbed_micro,
        1_000_000_000
    );
    assert_eq!(out1.adl_extinguished_micro, 0);
    assert_eq!(ledger.cum_grad_backstop_drawn_micro(), 1_000_000_000);
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, now_ts + 601),
        1_400_000_000
    );

    let out2 = execute_bad_debt_waterfall_6step(
        &mut ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        2_000_000_000,
        0,
        now_ts + 601,
    )
    .expect("day1 shock2");
    assert_eq!(
        out2.sitg_absorbed_micro + out2.m_tail_absorbed_micro + out2.m_lp_absorbed_micro,
        1_400_000_000
    );
    assert_eq!(out2.adl_extinguished_micro, 600_000_000);
    assert_eq!(ledger.cum_grad_backstop_drawn_micro(), 2_400_000_000);

    // Day 2 (+86,400s): 24h loss counters reset to 0, yet lifetime conservation MUST block re-drain!
    let day2_ts = now_ts + 86_400 + 601;
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, day2_ts),
        0
    );
    let out3 = execute_bad_debt_waterfall_6step(
        &mut ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        5_000_000_000,
        0,
        day2_ts,
    )
    .expect("day2 shock3");
    assert_eq!(
        out3.sitg_absorbed_micro + out3.m_tail_absorbed_micro + out3.m_lp_absorbed_micro,
        0
    );
    assert_eq!(out3.adl_extinguished_micro, 5_000_000_000);
    assert_eq!(ledger.sitg_loss_24h_micro, 0);
    assert_eq!(ledger.cum_grad_backstop_drawn_micro(), 2_400_000_000);

    // Genuine new burned fees (+$1,000) unlock ONLY +$800 (0.80 * $1,000), never past draws!
    ledger.grad_net_burned_fees_micro += 1_000_000_000;
    assert_eq!(
        compute_effective_market_var_cap_micro(&ledger, 100_000_000_000, day2_ts + 601),
        800_000_000
    );

    // Sub-cent ceiling rounding & dollar-scale transition on `MarketRiskLedger._pad`
    let mut scale_ledger = alloc_pod::<MarketRiskLedger>();
    scale_ledger.add_cum_grad_backstop_drawn_micro(1);
    assert_eq!(scale_ledger.cum_grad_backstop_drawn_micro(), 10_000);
    scale_ledger.add_cum_grad_backstop_drawn_micro(30_000_000_000_000); // $30M -> dollar scale
    assert!(scale_ledger.cum_grad_backstop_drawn_micro() >= 30_000_000_010_000);

    // -------------------------------------------------------------------------
    // 2. [S2A-P0-2] `MICRO_MODE_MIRROR_MASK` preserves `BOND_SLASHED | BOND_RECLAIMED`
    //    across `set_micro_mode` AND `run_micro_slab_waterfall`!
    // -------------------------------------------------------------------------
    assert_ne!(
        MICRO_MODE_MIRROR_MASK & (MICRO_FLAG_BOND_SLASHED as u16),
        0
    );
    assert_ne!(
        MICRO_MODE_MIRROR_MASK & (MICRO_FLAG_BOND_RECLAIMED as u16),
        0
    );
    let mut wf_mkt = alloc_pod::<MarketState>();
    let mut wf_slab = alloc_pod::<OrderbookSlab>();
    set_micro_mode(
        &mut wf_mkt,
        &mut wf_slab.header,
        MICRO_FLAG_ISOLATED | MICRO_FLAG_BOND_RECLAIMED,
    );
    assert_ne!(
        wf_mkt.micro_slab_mode() & (MICRO_FLAG_BOND_RECLAIMED as u16),
        0
    );
    wf_slab.header.set_micro_bond_micro_usdc(200_000_000);
    wf_slab.header.set_micro_iso_unbacked_micro(500_000_000);
    run_micro_slab_waterfall(&mut wf_mkt, &mut wf_slab.header, now_ts);
    let mirrored = wf_mkt.micro_slab_mode();
    assert_ne!(mirrored & (MICRO_FLAG_BOND_SLASHED as u16), 0);
    assert_ne!(mirrored & (MICRO_FLAG_BOND_RECLAIMED as u16), 0);
    assert_ne!(mirrored & (MICRO_FLAG_WIND_DOWN as u16), 0);

    // -------------------------------------------------------------------------
    // 3. [S2A-P0-1] Pre-grad CLOB fill grants `0` maker rebate, enforces `5%/hr`
    //    fee-credit velocity cap, rejects `d_eff == 0` graduation, and locks
    //    post-grad creator fees for full 30 days (`MICRO_GRAD_BOND_LOCK_S`)!
    // -------------------------------------------------------------------------
    assert_eq!(MICRO_GRAD_BOND_LOCK_S, 30 * 86_400);
    assert_eq!(MICRO_GRAD_BOND_LOCK_S, GRAD_CLAWBACK_LOCK_S);

    let mut global = alloc_pod::<GlobalConfig>();
    init_global_config(
        &mut global,
        [1u8; 32],
        [[2u8; 32]; 5],
        now_ts,
        &InitGlobalArgs {
            usdc_mint: [3u8; 32],
            jitosol_mint: [4u8; 32],
            jito_stake_pool: [5u8; 32],
            insurance_vault: [6u8; 32],
            pyth_lazer_storage: [7u8; 32],
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [150_000_000, 60_000_000_000, 100_000_000],
            group_maint_radius_bps: [500, 500, 500],
            group_init_radius_bps: [1_000, 1_000, 1_000],
            sol_lazer_feed_id: 1,
            sol_maint_weight_bps: 8_500,
            sol_init_weight_bps: 8_000,
            jitosol_maint_weight_bps: 8_500,
            jitosol_init_weight_bps: 8_000,
            tee_quorum_threshold: 1,
            bump: 255,
            _pad: [0; 6],
        },
    )
    .expect("global");

    let mut creator = alloc_pod::<MarginAccount>();
    creator.owner = [0x11u8; 32];
    creator.set_margin_key_prefix(0x1111_0001);
    creator.usdc_balance_micro = 50_000_000_000;

    let mut maker = alloc_pod::<MarginAccount>();
    maker.owner = [0x22u8; 32];
    maker.set_margin_key_prefix(0x2222_0002);
    maker.usdc_balance_micro = 50_000_000_000;

    let mut taker = alloc_pod::<MarginAccount>();
    taker.owner = [0x33u8; 32];
    taker.set_margin_key_prefix(0x3333_0003);
    taker.usdc_balance_micro = 50_000_000_000;

    let mut micro_mkt = alloc_pod::<MarketState>();
    let mut micro_slab = alloc_pod::<OrderbookSlab>();
    let micro_args = InitMarketArgs {
        market_id: 0x8030,
        instrument_kind: INSTRUMENT_LINEAR_PERP,
        risk_group_id: 2,
        resolution_kind: RESOLUTION_PERPETUAL,
        comparison_op: 0,
        bump: 200,
        vault_bump: 199,
        slab_bump: 198,
        _pad0: [0; 3],
        pyth_lazer_feed_id: 77,
        base_taker_fee_bps: 20,    // 20 bps taker fee
        base_maker_rebate_bps: -5, // Configured -5 bps rebate -> MUST be 0 pre-grad!
        amm_f_base_bps: 10,
        init_mark_prob_or_price_bps: 100, // $100
        lot_size_micro_usdc: 1_000_000,
        expiry_ts_s: 0,
        parametric_strike_micro_usdc: 0,
        amm_initial_l_lots: 0,
        init_d_eff_micro_usdc: 0,
        resolution_spec_hash: [0u8; 32],
    };
    init_market_and_slab_full(
        &mut global,
        &mut micro_mkt,
        &mut micro_slab,
        [80u8; 32],
        [81u8; 32],
        [82u8; 32],
        [0u8; 32],
        now_ts,
        &micro_args,
        None,
        None,
        None,
        None,
        None,
        Some((
            MicroSlabInitExt {
                bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC * 10, // $5,000 bond -> $500k OI cap
                creator_subaccount_id: 0,
                _pad: [0; 6],
            },
            &mut creator,
            &[],
        )),
    )
    .expect("init micro");
    // Give enough organic depth for $100k notional flash-wash test
    micro_mkt.d_eff_micro_usdc = 500_000_000_000;
    micro_mkt.d_raw_last_micro_usdc = 500_000_000_000;

    let tick_100 = (100 - micro_slab.header.base_global_tick) as u16;
    let maker_usdc_pre = maker.usdc_balance_micro;
    place_maker_order_with_markets(
        &global,
        now_ts + 3_600,
        &mut micro_mkt,
        &mut micro_slab,
        &mut maker,
        &[],
        &PlaceMakerArgs {
            side: 0, // Ask
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 1_000, // $100,000 notional -> 20 bps raw fee = $200, 80% net = $160 > $125/hr cap!
            client_id: 1,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .expect("place ask");
    let mut mkrs: [&mut MarginAccount; 1] = [&mut *maker];
    let fill = execute_hybrid_trade_with_markets(
        &global,
        now_ts + 3_600,
        &mut micro_mkt,
        &mut micro_slab,
        &mut taker,
        &mut mkrs,
        &[],
        &HybridTradeArgs {
            side: 1, // Buy
            is_no: 0,
            limit_price_bps: tick_100,
            max_lots: 1_000,
            tif: TIF_FILL_OR_KILL,
        },
    )
    .expect("pregrad fill");
    // 1. Pre-grad maker rebate MUST be strictly 0!
    assert_eq!(fill.maker_rebate_micro_usdc, 0);
    assert_eq!(maker.usdc_balance_micro, maker_usdc_pre);
    // 2. OI-expanding fill charges 20 bps + 5 bps surcharge = 25 bps ($250 raw -> $200 net protocol
    //    fee + $50 creator fee, 0 conservation drift), yet graduation credit is strictly capped at 5%/hr = $125.00!
    assert_eq!(micro_mkt.protocol_fee_micro_usdc(), 200_000_000);
    assert_eq!(micro_slab.header.micro_cum_real_fees_micro(), 125_000_000);
    assert_eq!(micro_slab.header.micro_creator_fee_accrued_micro(), 50_000_000);

    // Second burst trade in same 1h window credits $0 additional graduation fees!
    place_maker_order_with_markets(
        &global,
        now_ts + 3_600,
        &mut micro_mkt,
        &mut micro_slab,
        &mut maker,
        &[],
        &PlaceMakerArgs {
            side: 1, // Bid (closes both positions)
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 1_000,
            client_id: 2,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .expect("place bid");
    let mut mkrs2: [&mut MarginAccount; 1] = [&mut *maker];
    let _ = execute_hybrid_trade_with_markets(
        &global,
        now_ts + 3_600,
        &mut micro_mkt,
        &mut micro_slab,
        &mut taker,
        &mut mkrs2,
        &[],
        &HybridTradeArgs {
            side: 0, // Sell
            is_no: 0,
            limit_price_bps: tick_100,
            max_lots: 1_000,
            tif: TIF_FILL_OR_KILL,
        },
    )
    .expect("second fill");
    assert_eq!(micro_slab.header.micro_cum_real_fees_micro(), 125_000_000);

    // 3. `0x47:0` MUST reject graduation when `d_eff_micro_usdc == 0` OR `N_eff < 10.00` (`999`)!
    micro_slab.header.set_micro_grad_ckpt_count(MICRO_GRAD_MIN_CKPTS);
    micro_slab
        .header
        .set_micro_cum_real_fees_micro(MICRO_GRAD_MIN_REAL_FEES_MICRO);
    micro_mkt.last_lazer_ts_us = ((now_ts + 3_610) as u64) * 1_000_000;
    micro_mkt.d_eff_micro_usdc = 0;
    assert_eq!(
        manage_micro_slab(
            now_ts + 3_610,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &[0x99u8; 32],
            None,
            None,
            &[],
            &ManageMicroSlabArgs::with_grad_dispersion(0, 1_500, now_ts + 3_610),
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // Restore positive `d_eff_micro_usdc`, verify `N_eff = 9.99` (`999`) is rejected!
    micro_mkt.d_eff_micro_usdc = 100_000_000_000;
    let grad_ts = now_ts + 3_610;
    assert_eq!(
        manage_micro_slab(
            grad_ts,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &[0x99u8; 32],
            None,
            None,
            &[],
            &ManageMicroSlabArgs::with_grad_dispersion(0, 999, grad_ts),
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // Pre-graduation creator fee claim MUST be rejected while live (`[P1-6]`)
    let creator_owner = creator.owner;
    assert_eq!(
        manage_micro_slab(
            grad_ts - 1,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_CLAIM_CREATOR_FEES,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // `N_eff = 15.00` (`1_500`) -> graduation succeeds, creator fees locked for 30d!
    manage_micro_slab(
        grad_ts,
        &global,
        &mut micro_mkt,
        &mut micro_slab,
        &[0x99u8; 32],
        None,
        None,
        &[],
        &ManageMicroSlabArgs::with_grad_dispersion(0, 1_500, grad_ts),
    )
    .expect("graduate");
    // Day 7+10s (< 30d): creator fee claim MUST be rejected!
    assert_eq!(
        manage_micro_slab(
            grad_ts + 7 * 86_400 + 10,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_CLAIM_CREATOR_FEES,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );
    // Day 30: creator fee claim succeeds!
    let claimed = manage_micro_slab(
        grad_ts + MICRO_GRAD_BOND_LOCK_S,
        &global,
        &mut micro_mkt,
        &mut micro_slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_CLAIM_CREATOR_FEES,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
    )
    .expect("claim post 30d");
    assert!(claimed >= 40_000_000);
}

#[test]
fn test_stage2_audit_tranche_closed_form_zero_payout_and_dust_maturity() {
    let t0 = 1_760_000_000i64;

    // 1. [P1-1] O(1) closed-form partial liquid withdraw at extreme haircut (h = 9_400 bps, L = 5)
    //    across 10^12 shares ($1M vault) completes instantaneously with exact net_payout <= L!
    let mut vault = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut vault, TRANCHE_MTAIL, 1, 0, 0, 0, t0).expect("init mtail");
    let _ = apply_tranche_deposit(&mut vault, 1_000_000_000_000, 1).expect("dep $1M");
    vault.base_exit_fee_bps = 9_400; // 94% haircut -> keep_bps = 600
    vault.max_util_haircut_bps = 0;
    vault.max_queue_haircut_bps = 0;
    vault.iv_catalyst_addon_bps = 0;
    vault.stress_addon_bps = 0;

    let mut big_ticket = alloc_pod::<WithdrawNoticeTicket>();
    big_ticket.tranche_kind = TRANCHE_MTAIL;
    big_ticket.shares = AlignedU128::from_u128(100_000_000_000); // $100k shares
    big_ticket.requested_ts_s = t0;
    big_ticket.earliest_settle_ts_s = t0 + vault.notice_sec as i64;
    big_ticket.share_epoch_at_req = vault.share_epoch;
    big_ticket.status = TICKET_STATUS_PENDING;
    vault.queued_shares_total = big_ticket.shares;
    vault.total_tickets_active = 1;

    let q_extreme = compute_tranche_withdraw_quote_and_haircut(
        &vault,
        &big_ticket,
        5, // L = 5 micro-USDC
        big_ticket.earliest_settle_ts_s,
    )
    .expect("O(1) closed-form partial withdraw");
    assert!(!q_extreme.is_swept_stale_or_dust);
    assert_eq!(q_extreme.haircut_bps, 9_400);
    assert_eq!(q_extreme.gross_assets_micro, 83);
    assert_eq!(q_extreme.haircut_micro, 78);
    assert_eq!(q_extreme.net_payout_micro, 5);
    assert!(q_extreme.settle_shares > 0 && q_extreme.settle_shares < 100);

    // 2. [P1-1] Zero-payout guard outside liquid branch: deep drawdown MUST NOT burn non-dust shares for $0!
    let mut wiped_like = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut wiped_like, TRANCHE_MLP, 1, 0, 0, 0, t0).expect("init mlp");
    let _ = apply_tranche_deposit(&mut wiped_like, 1_000_000_000_000, 1).expect("dep $1M");
    let mut small_non_dust = alloc_pod::<WithdrawNoticeTicket>();
    small_non_dust.tranche_kind = TRANCHE_MLP;
    small_non_dust.shares = AlignedU128::from_u128(DUST_SWEEP_SHARES + 1);
    small_non_dust.requested_ts_s = t0;
    small_non_dust.earliest_settle_ts_s = t0 + wiped_like.notice_sec as i64;
    small_non_dust.share_epoch_at_req = wiped_like.share_epoch;
    small_non_dust.status = TICKET_STATUS_PENDING;
    // Set realized_equity_micro = 10_000 so epoch_cap_micro > 0, while
    // 1_000_001 shares * (10_000 + 1_000_000) / (1e13 + 1e6) == 0 micro-USDC gross -> net_payout_micro == 0!
    wiped_like.total_shares = AlignedU128::from_u128(10_000_000_000_000);
    wiped_like.realized_equity_micro = 10_000;
    assert_eq!(
        compute_tranche_withdraw_quote_and_haircut(
            &wiped_like,
            &small_non_dust,
            10_000_000, // plenty of liquid USDC
            small_non_dust.earliest_settle_ts_s,
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );

    // 3. [P1-3] Same-epoch dust ticket CANNOT be pruned before maturity, while stale-epoch CAN!
    let mut dust = alloc_pod::<WithdrawNoticeTicket>();
    dust.tranche_kind = TRANCHE_MTAIL;
    dust.shares = AlignedU128::from_u128(DUST_SWEEP_SHARES);
    dust.requested_ts_s = t0;
    dust.earliest_settle_ts_s = t0 + 100;
    dust.share_epoch_at_req = vault.share_epoch;
    dust.status = TICKET_STATUS_PENDING;
    assert_eq!(
        compute_tranche_withdraw_quote_and_haircut(&vault, &dust, 1_000_000, t0 + 99),
        Err(MeridianError::WithdrawNoticeNotMatured)
    );
    let q_dust_mature =
        compute_tranche_withdraw_quote_and_haircut(&vault, &dust, 1_000_000, t0 + 100)
            .expect("mature dust prune");
    assert!(q_dust_mature.is_swept_stale_or_dust);
    assert_eq!(q_dust_mature.net_payout_micro, 0);

    // Stale share_epoch remains immediately prunable even before `earliest_settle_ts_s`
    vault.share_epoch += 1;
    let q_stale_early =
        compute_tranche_withdraw_quote_and_haircut(&vault, &dust, 1_000_000, t0)
            .expect("stale epoch immediate prune");
    assert!(q_stale_early.is_swept_stale_or_dust);
}

#[test]
fn test_stage2_audit_mbasis_staleness_i64_clamp_and_deff_zero_anomaly() {
    let t0 = 1_760_000_000i64;

    // 1. [P1-5] mBASIS-SOL staleness enforcement via `last_funding_check_ts_s` (offset +0x0D8 = 216)
    let mut mbasis = [0u8; STRUCTURED_NOTE_SERIES_SIZE];
    mbasis[0..8].copy_from_slice(&DISC_STRUCTURED_NOTE_SERIES.to_le_bytes());
    let mint = [0x88u8; 32];
    mbasis[STRUCTURED_SERIES_RECEIPT_MINT_OFFSET..STRUCTURED_SERIES_RECEIPT_MINT_OFFSET + 32]
        .copy_from_slice(&mint);
    mbasis[STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET..STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET + 8]
        .copy_from_slice(&1_000_000u64.to_le_bytes()); // $1.00 par
    mbasis[STRUCTURED_SERIES_TEMPLATE_KIND_OFFSET] = 0; // TEMPLATE_MBASIS_SOL
    mbasis[STRUCTURED_SERIES_SERIES_TYPE_OFFSET] = 1; // SERIES_TYPE_OPEN_ENDED_VAULT
    mbasis[STRUCTURED_SERIES_STATUS_OFFSET] = 1; // ACTIVE

    // Unchecked (last_funding_check_ts_s == 0): new pledge rejected, existing -> $0
    assert_eq!(
        compute_structured_collateral_ext_value_micro(
            &mbasis,
            100_000_000,
            6,
            1_000,
            150_000_000,
            t0,
            true,
        ),
        Err(MeridianError::OracleStaleOrInvalid)
    );
    let (val_unck, _, _, _) = compute_structured_collateral_ext_value_micro(
        &mbasis,
        100_000_000,
        6,
        1_000,
        150_000_000,
        t0,
        false,
    )
    .expect("unchecked existing");
    assert_eq!(val_unck, 0);

    // Fresh (age == 36_000s = 10h): both new pledge and existing get full $90.00 (90% LTV)
    mbasis[STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET..STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET + 8]
        .copy_from_slice(&(t0 - 36_000).to_le_bytes());
    let (val_fresh, _, _, _) = compute_structured_collateral_ext_value_micro(
        &mbasis,
        100_000_000,
        6,
        1_000,
        150_000_000,
        t0,
        true,
    )
    .expect("fresh mbasis pledge");
    assert_eq!(val_fresh, 90_000_000);

    // Mid-stale (36_001s > 10h, <= 24h): new pledge rejected, existing gets 10% staleness markdown ($81.00)
    mbasis[STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET..STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET + 8]
        .copy_from_slice(&(t0 - 36_001).to_le_bytes());
    assert_eq!(
        compute_structured_collateral_ext_value_micro(
            &mbasis,
            100_000_000,
            6,
            1_000,
            150_000_000,
            t0,
            true,
        ),
        Err(MeridianError::OracleStaleOrInvalid)
    );
    let (val_mid, _, _, _) = compute_structured_collateral_ext_value_micro(
        &mbasis,
        100_000_000,
        6,
        1_000,
        150_000_000,
        t0,
        false,
    )
    .expect("mid-stale existing");
    assert_eq!(val_mid, 81_000_000);

    // Hard-stale (> 24h = 86_401s): existing drops to $0 so 0x20 stays liquidatable & 0x42 cannot withdraw
    mbasis[STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET..STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET + 8]
        .copy_from_slice(&(t0 - 86_401).to_le_bytes());
    let (val_hard, _, _, _) = compute_structured_collateral_ext_value_micro(
        &mbasis,
        100_000_000,
        6,
        1_000,
        150_000_000,
        t0,
        false,
    )
    .expect("hard-stale existing");
    assert_eq!(val_hard, 0);

    // 2. [P2-1] Collateral valuation clamps strictly to `i64::MAX` (no negative wrap on `as i64`)
    let (clamped_ext, _) = compute_collateral_ext_value_micro(
        u64::MAX,
        u64::MAX,
        6,
        COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
        0,
        1_000,
    )
    .expect("clamped ext");
    assert_eq!(clamped_ext, i64::MAX as u64);

    let mut huge_vault = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut huge_vault, TRANCHE_MUSD_SENIOR, 1, 0, 0, 0, t0)
        .expect("init huge");
    huge_vault.realized_equity_micro = i64::MAX;
    huge_vault.total_shares = AlignedU128::from_u128(1_000_000);
    let (clamped_tv, _) =
        compute_tranche_collateral_ext_value_micro(&huge_vault, u64::MAX, 6, 1_000)
            .expect("clamped tv");
    assert_eq!(clamped_tv, i64::MAX as u64);

    // 3. [P2-3] `d_eff_micro == 0` fails closed into anomaly cooldown in `execute_bad_debt_waterfall_6step`
    let mut sitg = alloc_pod::<TrancheVaultState>();
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 0, 0, 0, 50_000_000_000, t0)
        .expect("sitg");
    init_tranche_vault_defaults(&mut m_tail, TRANCHE_MTAIL, 1, 0, 0, 50_000_000_000, t0)
        .expect("mtail");
    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 50_000_000_000, t0).expect("mlp");
    let mut cluster = alloc_pod::<CorrelationClusterState>();
    cluster.cluster_id = 9;
    let mut zero_deff_ledger = alloc_pod::<MarketRiskLedger>();
    zero_deff_ledger.market_id = 99;
    zero_deff_ledger.cluster_id = 9;
    zero_deff_ledger.market_tier = MARKET_TIER_BLUE_CHIP;
    zero_deff_ledger.d_eff_micro = 0;

    let out = execute_bad_debt_waterfall_6step(
        &mut zero_deff_ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        1_000_000,
        10_000_000,
        t0,
    )
    .expect("zero deff fail-closed");
    assert!(out.anomaly_triggered);
    assert_eq!(out.adl_extinguished_micro, 1_000_000);
    assert_eq!(out.fee_reserve_used_micro, 0);
    assert_eq!(out.sitg_absorbed_micro, 0);
    assert_eq!(out.m_tail_absorbed_micro, 0);
    assert_eq!(out.m_lp_absorbed_micro, 0);
    assert_eq!(zero_deff_ledger.in_anomaly_cooldown, 1);
}

#[test]
fn test_stage2a_round3_final_zero_bug_fixes() {
    use meridian_core::{
        clearing::manage_micro_slab,
        payloads::{ManageMicroSlabArgs, MICRO_ACTION_CLAIM_CREATOR_FEES},
        state::{
            set_micro_mode, OrderbookSlab, DCR_STATE_FINALIZED, INSTRUMENT_BINARY_OUTCOME,
            INSTRUMENT_LINEAR_PERP, MARKET_STATUS_ACTIVE, MARKET_STATUS_REDUCE_ONLY,
            MARKET_STATUS_RESOLVED, MICRO_FLAG_BOND_RECLAIMED, MICRO_MIN_MARKET_ID,
            RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PERPETUAL,
        },
    };

    let t0 = 1_760_000_000i64;
    let global = alloc_pod::<GlobalConfig>();

    // -------------------------------------------------------------------------
    // 1. [P0] Forbid `CollateralExt` coexistence with ANY micro-slab (pre-grad & graduated)
    // -------------------------------------------------------------------------
    let mut pre_grad_micro = alloc_pod::<MarketState>();
    pre_grad_micro.market_id = MICRO_MIN_MARKET_ID + 1;
    pre_grad_micro.instrument_kind = INSTRUMENT_LINEAR_PERP;
    pre_grad_micro.resolution_kind = RESOLUTION_PERPETUAL;
    pre_grad_micro.market_status = MARKET_STATUS_ACTIVE;
    pre_grad_micro._pad_dcr = MICRO_FLAG_ISOLATED as u16;

    let mut grad_micro = alloc_pod::<MarketState>();
    grad_micro.market_id = MICRO_MIN_MARKET_ID + 2;
    grad_micro.instrument_kind = INSTRUMENT_LINEAR_PERP;
    grad_micro.resolution_kind = RESOLUTION_PERPETUAL;
    grad_micro.market_status = MARKET_STATUS_ACTIVE;
    grad_micro._pad_dcr = (MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED) as u16;

    let mut core_mkt = alloc_pod::<MarketState>();
    core_mkt.market_id = 1;
    core_mkt.instrument_kind = INSTRUMENT_LINEAR_PERP;
    core_mkt.resolution_kind = RESOLUTION_PERPETUAL;
    core_mkt.market_status = MARKET_STATUS_ACTIVE;

    let mut margin = alloc_pod::<MarginAccount>();
    margin.usdc_balance_micro = 500_000_000;
    margin.set_collateral_ext_pledge(true, 100_000_000);
    assert!(margin.has_active_collateral_ext());

    // Pre-grad entry gate & slot allocator reject active CollateralExt
    assert_eq!(
        margin.verify_pre_grad_micro_entry_gate(pre_grad_micro.market_id),
        Err(MeridianError::UnauthorizedCaller)
    );
    assert_eq!(
        margin.find_or_alloc_perp_slot_for(&pre_grad_micro, &[&pre_grad_micro]),
        Err(MeridianError::UnauthorizedCaller)
    );
    // Graduated micro-slab slot allocator ALSO rejects active CollateralExt
    assert_eq!(
        margin.find_or_alloc_perp_slot_for(&grad_micro, &[&grad_micro]),
        Err(MeridianError::UnauthorizedCaller)
    );
    // Non-micro core Perp + active CollateralExt continues working 100%
    let core_idx = margin
        .find_or_alloc_perp_slot_for(&core_mkt, &[&core_mkt])
        .expect("core perp with CollateralExt must succeed");
    assert_eq!(core_idx, 0);
    assert!(!margin.has_active_micro_perp_slot(&[&core_mkt]));

    // Clear CollateralExt -> entering graduated micro-slab succeeds and `has_active_micro_perp_slot` triggers
    margin.set_collateral_ext_pledge(false, 0);
    let micro_idx = margin
        .find_or_alloc_perp_slot_for(&grad_micro, &[&core_mkt, &grad_micro])
        .expect("graduated micro without CollateralExt succeeds");
    assert!(margin.has_active_micro_perp_slot(&[]));
    assert!(margin.has_active_micro_perp_slot(&[&grad_micro]));

    // Inactive anomaly-profit-armed micro-slab slot ALSO triggers `has_active_micro_perp_slot`
    margin.perp_positions[micro_idx].is_active = 0;
    margin.set_perp_slot_anomaly_profit(micro_idx, true);
    assert!(margin.has_active_micro_perp_slot(&[]));
    margin.set_perp_slot_anomaly_profit(micro_idx, false);
    assert!(!margin.has_active_micro_perp_slot(&[]));

    // -------------------------------------------------------------------------
    // 2. [P1] `0x47:1` (`MICRO_ACTION_CLAIM_CREATOR_FEES`) on Binary / DCR micro-slabs
    // -------------------------------------------------------------------------
    let mut bin_mkt = alloc_pod::<MarketState>();
    let mut bin_slab = alloc_pod::<OrderbookSlab>();
    let mut creator = alloc_pod::<MarginAccount>();
    let creator_owner = [0xC1u8; 32];
    let creator_pfx = 0x1122_3344_5566_7788u64;
    creator.owner = creator_owner;
    creator.set_margin_key_prefix(creator_pfx);

    bin_mkt.market_id = MICRO_MIN_MARKET_ID + 10;
    bin_mkt.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
    bin_mkt.resolution_kind = RESOLUTION_NON_PARAMETRIC_DCR;
    bin_mkt.market_status = MARKET_STATUS_ACTIVE;
    bin_slab.header.market_id = bin_mkt.market_id;
    bin_slab.header.set_micro_creator_margin_prefix(creator_pfx);
    bin_slab.header.set_micro_creator_fee_accrued_micro(25_000_000);
    set_micro_mode(&mut bin_mkt, &mut bin_slab.header, MICRO_FLAG_ISOLATED);

    let claim_args = ManageMicroSlabArgs {
        action: MICRO_ACTION_CLAIM_CREATOR_FEES,
        _pad: [0; 7],
        amount_micro_usdc: 0,
    };

    // Live unresolved Binary/DCR micro-slab MUST reject creator fee claim
    assert_eq!(
        manage_micro_slab(
            t0,
            &global,
            &mut bin_mkt,
            &mut bin_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &claim_args,
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // Resolved Binary/DCR micro-slab (never graduated, WIND_DOWN == 0) MUST allow creator fee claim!
    bin_mkt.market_status = MARKET_STATUS_RESOLVED;
    bin_mkt.dcr_state = DCR_STATE_FINALIZED;
    let claimed_res = manage_micro_slab(
        t0 + 10,
        &global,
        &mut bin_mkt,
        &mut bin_slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &claim_args,
    )
    .expect("resolved Binary/DCR micro-slab creator fee claim must succeed");
    assert_eq!(claimed_res, 25_000_000);
    assert_eq!(creator.usdc_balance_micro, 25_000_000);
    assert_eq!(bin_slab.header.micro_creator_fee_accrued_micro(), 0);

    // Bond-reclaimed Binary micro-slab (e.g. empty abort, status REDUCE_ONLY) ALSO allows fee claim
    bin_mkt.market_status = MARKET_STATUS_REDUCE_ONLY;
    bin_slab.header.set_micro_creator_fee_accrued_micro(10_000_000);
    set_micro_mode(
        &mut bin_mkt,
        &mut bin_slab.header,
        MICRO_FLAG_ISOLATED | MICRO_FLAG_BOND_RECLAIMED,
    );
    let claimed_recl = manage_micro_slab(
        t0 + 20,
        &global,
        &mut bin_mkt,
        &mut bin_slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &claim_args,
    )
    .expect("bond-reclaimed Binary micro-slab creator fee claim must succeed");
    assert_eq!(claimed_recl, 10_000_000);
    assert_eq!(creator.usdc_balance_micro, 35_000_000);

    // Pre-grad LinearPerp micro-slab STILL rejects creator fee claim while active!
    let mut perp_slab = alloc_pod::<OrderbookSlab>();
    perp_slab.header.market_id = pre_grad_micro.market_id;
    perp_slab.header.set_micro_creator_margin_prefix(creator_pfx);
    perp_slab.header.set_micro_creator_fee_accrued_micro(15_000_000);
    set_micro_mode(&mut pre_grad_micro, &mut perp_slab.header, MICRO_FLAG_ISOLATED);
    assert_eq!(
        manage_micro_slab(
            t0 + 30,
            &global,
            &mut pre_grad_micro,
            &mut perp_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &claim_args,
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // -------------------------------------------------------------------------
    // 3. [P2] `0x35` `apply_tranche_withdraw_settlement` reduces `peak_equity_24h_micro`
    // -------------------------------------------------------------------------
    let mut sitg = alloc_pod::<TrancheVaultState>();
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 0, 0, 0, 0, t0).expect("sitg");
    init_tranche_vault_defaults(&mut m_tail, TRANCHE_MTAIL, 1, 0, 0, 0, t0).expect("mtail");
    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 0, t0).expect("mlp");

    let shares_minted = apply_tranche_deposit(&mut m_lp, 1_000_000_000, 1).expect("dep $1000");
    assert_eq!(m_lp.realized_equity_micro, 1_000_000_000);
    assert_eq!(m_lp.peak_equity_24h_micro, 1_000_000_000);
    // Configure generous epoch outflow (even after 50% bank-run halving at >=25% queue, 40% allows full 30% withdraw)
    m_lp.max_epoch_outflow_bps = 8_000;
    m_lp.global_dd_halt_bps = 1_500;
    m_lp.max_single_market_loss_bps = 2_000;
    m_lp.max_cluster_loss_bps = 5_000;

    let wd_shares = (shares_minted as u128) * 3 / 10;
    m_lp.queued_shares_total = AlignedU128::from_u128(wd_shares);
    m_lp.total_tickets_active = 1;
    let mut ticket = alloc_pod::<WithdrawNoticeTicket>();
    ticket.tranche_kind = TRANCHE_MLP;
    ticket.shares = AlignedU128::from_u128(wd_shares);
    ticket.requested_ts_s = t0;
    ticket.earliest_settle_ts_s = t0 + 10;
    ticket.share_epoch_at_req = m_lp.share_epoch;
    ticket.status = TICKET_STATUS_PENDING;

    let quote = compute_tranche_withdraw_quote_and_haircut(&m_lp, &ticket, 1_000_000_000, t0 + 10)
        .expect("wd quote");
    assert!(quote.net_payout_micro > 250_000_000);
    apply_tranche_withdraw_settlement(&mut m_lp, &mut ticket, &quote);
    assert_eq!(
        m_lp.peak_equity_24h_micro,
        1_000_000_000u64 - quote.net_payout_micro,
        "LP withdraw must reduce peak_equity_24h_micro by net_payout_micro"
    );
    assert_eq!(
        m_lp.realized_equity_micro as u64,
        1_000_000_000u64 - quote.net_payout_micro
    );

    // Legitimate LP withdrawal MUST NOT falsely trigger global_dd_halt_bps on subsequent bad debt!
    let mut cluster = alloc_pod::<CorrelationClusterState>();
    cluster.cluster_id = 33;
    let mut ledger = alloc_pod::<MarketRiskLedger>();
    ledger.market_id = 1;
    ledger.cluster_id = 33;
    ledger.market_tier = MARKET_TIER_BLUE_CHIP;
    ledger.d_eff_micro = 100_000_000_000;

    let wf = execute_bad_debt_waterfall_6step(
        &mut ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        50_000_000, // $50 bad debt (< 15% of remaining ~$700 equity)
        0,
        t0 + 20,
    )
    .expect("waterfall post-withdraw");
    assert_eq!(wf.m_lp_absorbed_micro, 50_000_000);
    assert_eq!(wf.adl_extinguished_micro, 0);
}

#[test]
fn test_stage2a_round4_final_closer_regressions() {
    use meridian_core::{
        execute_hybrid_trade_with_markets, governance::validate_close_market_and_slab,
        init_global_config, init_market_and_slab_full, manage_micro_slab,
        place_maker_order_with_markets, run_micro_slab_waterfall, set_micro_mode, HybridTradeArgs,
        InitGlobalArgs, InitMarketArgs, ManageMicroSlabArgs, MicroSlabInitExt, OrderbookSlab,
        PlaceMakerArgs, INSTRUMENT_LINEAR_PERP, MARKET_STATUS_REDUCE_ONLY,
        MICRO_ACTION_CLAIM_CREATOR_FEES, MICRO_ACTION_RECLAIM_BOND, MICRO_FLAG_BOND_RECLAIMED,
        MICRO_FLAG_BOND_SLASHED, MICRO_FLAG_WIND_DOWN, MICRO_MIN_BOND_MICRO_USDC,
        ORDER_FLAG_POST_ONLY, RESOLUTION_PERPETUAL, TIF_FILL_OR_KILL,
    };

    let t0 = 1_760_000_000i64;

    // -------------------------------------------------------------------------
    // 1. [P1-2] `0x35` Proportional `peak_equity_24h_micro` Scaling
    // -------------------------------------------------------------------------
    let mut sitg = alloc_pod::<TrancheVaultState>();
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 0, 0, 0, 0, t0).expect("sitg");
    init_tranche_vault_defaults(&mut m_tail, TRANCHE_MTAIL, 1, 0, 0, 0, t0).expect("mtail");
    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 0, t0).expect("mlp");

    let _ = apply_tranche_deposit(&mut m_lp, 1_000_000_000, 1).expect("dep $1000");
    m_lp.global_dd_halt_bps = 1_500; // 15% global DD halt
    m_lp.max_single_market_loss_bps = 5_000;
    m_lp.max_cluster_loss_bps = 5_000;
    m_lp.max_epoch_outflow_bps = 8_000;

    // 1a. Deposit AFTER a 15% drawdown MUST scale `peak_equity_24h_micro` proportionally so the
    //     15% `global_dd_halt_bps` remains strictly tripped!
    m_lp.realized_equity_micro = 850_000_000; // 15% DD (peak = $1,000)
    let _ = apply_tranche_deposit(&mut m_lp, 850_000_000, 1).expect("dep $850 at 15% dd");
    assert_eq!(m_lp.realized_equity_micro, 1_700_000_000);
    assert_eq!(
        m_lp.peak_equity_24h_micro, 2_000_000_000,
        "deposit after 15% DD must proportionally scale peak_equity_24h_micro to preserve 15% DD"
    );

    let mut cluster = alloc_pod::<CorrelationClusterState>();
    cluster.cluster_id = 44;
    let mut ledger = alloc_pod::<MarketRiskLedger>();
    ledger.market_id = 1;
    ledger.cluster_id = 44;
    ledger.market_tier = MARKET_TIER_BLUE_CHIP;
    ledger.d_eff_micro = 100_000_000_000;

    let wf_halted = execute_bad_debt_waterfall_6step(
        &mut ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp,
        50_000_000,
        0,
        t0 + 10,
    )
    .expect("waterfall while halted");
    assert_eq!(
        wf_halted.m_lp_absorbed_micro, 0,
        "capital inflow must NEVER loosen a tripped global_dd_halt_bps"
    );
    assert_eq!(wf_halted.adl_extinguished_micro, 50_000_000);

    // 1b. Routine withdrawal at 14% drawdown MUST scale `peak_equity_24h_micro` proportionally
    //     and MUST NOT falsely trip the 15% `global_dd_halt_bps`!
    let mut m_lp2 = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut m_lp2, TRANCHE_MLP, 1, 0, 0, 0, t0).expect("mlp2");
    let minted2 = apply_tranche_deposit(&mut m_lp2, 1_000_000_000, 1).expect("dep2 $1000");
    m_lp2.global_dd_halt_bps = 1_500;
    m_lp2.max_single_market_loss_bps = 5_000;
    m_lp2.max_cluster_loss_bps = 5_000;
    m_lp2.max_epoch_outflow_bps = 8_000;
    m_lp2.base_exit_fee_bps = 0;
    m_lp2.max_util_haircut_bps = 0;
    m_lp2.max_queue_haircut_bps = 0;
    m_lp2.iv_catalyst_addon_bps = 0;
    m_lp2.stress_addon_bps = 0;
    m_lp2.realized_equity_micro = 860_000_000; // 14% DD (< 15% halt)

    let wd_shares2 = (minted2 as u128) / 4;
    m_lp2.queued_shares_total = AlignedU128::from_u128(wd_shares2);
    m_lp2.total_tickets_active = 1;
    let mut ticket2 = alloc_pod::<WithdrawNoticeTicket>();
    ticket2.tranche_kind = TRANCHE_MLP;
    ticket2.shares = AlignedU128::from_u128(wd_shares2);
    ticket2.requested_ts_s = t0;
    ticket2.earliest_settle_ts_s = t0 + 10;
    ticket2.share_epoch_at_req = m_lp2.share_epoch;
    ticket2.status = TICKET_STATUS_PENDING;

    let quote2 =
        compute_tranche_withdraw_quote_and_haircut(&m_lp2, &ticket2, 1_000_000_000, t0 + 10)
            .expect("wd quote at 14% dd");
    assert!(quote2.net_payout_micro > 200_000_000);
    apply_tranche_withdraw_settlement(&mut m_lp2, &mut ticket2, &quote2);
    // Proportional peak preserves 14% DD (~$750M peak for ~$645M equity -> ~$6.45M headroom before 15%!)
    let wf_ok = execute_bad_debt_waterfall_6step(
        &mut ledger,
        &mut cluster,
        &mut sitg,
        &mut m_tail,
        &mut m_lp2,
        5_000_000,
        0,
        t0 + 20,
    )
    .expect("waterfall at 14% dd post-withdraw");
    assert_eq!(
        wf_ok.m_lp_absorbed_micro, 5_000_000,
        "routine withdrawal at 14% DD must NOT falsely trip 15% global_dd_halt_bps"
    );
    assert_eq!(wf_ok.adl_extinguished_micro, 0);

    // -------------------------------------------------------------------------
    // 2. [P1-3] Slashed / Wind-Down Perp Micro-Slab Fee Routing & Rent Unbrick
    // -------------------------------------------------------------------------
    let mut global = alloc_pod::<GlobalConfig>();
    init_global_config(
        &mut global,
        [1u8; 32],
        [[2u8; 32]; 5],
        t0,
        &InitGlobalArgs {
            usdc_mint: [3u8; 32],
            jitosol_mint: [4u8; 32],
            jito_stake_pool: [5u8; 32],
            insurance_vault: [6u8; 32],
            pyth_lazer_storage: [7u8; 32],
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [150_000_000, 60_000_000_000, 100_000_000],
            group_maint_radius_bps: [500, 500, 500],
            group_init_radius_bps: [1_000, 1_000, 1_000],
            sol_lazer_feed_id: 1,
            sol_maint_weight_bps: 8_500,
            sol_init_weight_bps: 8_000,
            jitosol_maint_weight_bps: 8_500,
            jitosol_init_weight_bps: 8_000,
            tee_quorum_threshold: 1,
            bump: 255,
            _pad: [0; 6],
        },
    )
    .expect("global");

    let mut creator = alloc_pod::<MarginAccount>();
    creator.owner = [0xC1u8; 32];
    creator.set_margin_key_prefix(0x4141_0001);
    creator.usdc_balance_micro = 50_000_000_000;

    let mut maker = alloc_pod::<MarginAccount>();
    maker.owner = [0xC2u8; 32];
    maker.set_margin_key_prefix(0x4242_0002);
    maker.usdc_balance_micro = 50_000_000_000;

    let mut taker = alloc_pod::<MarginAccount>();
    taker.owner = [0xC3u8; 32];
    taker.set_margin_key_prefix(0x4343_0003);
    taker.usdc_balance_micro = 50_000_000_000;

    let mut micro_mkt = alloc_pod::<MarketState>();
    let mut micro_slab = alloc_pod::<OrderbookSlab>();
    let init_args = InitMarketArgs {
        market_id: 0x8040,
        instrument_kind: INSTRUMENT_LINEAR_PERP,
        risk_group_id: 2,
        resolution_kind: RESOLUTION_PERPETUAL,
        comparison_op: 0,
        bump: 201,
        vault_bump: 200,
        slab_bump: 199,
        _pad0: [0; 3],
        pyth_lazer_feed_id: 78,
        base_taker_fee_bps: 20,
        base_maker_rebate_bps: 0,
        amm_f_base_bps: 10,
        init_mark_prob_or_price_bps: 100,
        lot_size_micro_usdc: 1_000_000,
        expiry_ts_s: 0,
        parametric_strike_micro_usdc: 0,
        amm_initial_l_lots: 0,
        init_d_eff_micro_usdc: 0,
        resolution_spec_hash: [0u8; 32],
    };
    init_market_and_slab_full(
        &mut global,
        &mut micro_mkt,
        &mut micro_slab,
        [81u8; 32],
        [82u8; 32],
        [83u8; 32],
        [0u8; 32],
        t0,
        &init_args,
        None,
        None,
        None,
        None,
        None,
        Some((
            MicroSlabInitExt {
                bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
                creator_subaccount_id: 0,
                _pad: [0; 6],
            },
            &mut creator,
            &[],
        )),
    )
    .expect("init micro perp");
    micro_mkt.d_eff_micro_usdc = 500_000_000_000;
    micro_mkt.d_raw_last_micro_usdc = 500_000_000_000;

    let tick_100 = (100 - micro_slab.header.base_global_tick) as u16;
    place_maker_order_with_markets(
        &global,
        t0 + 5,
        &mut micro_mkt,
        &mut micro_slab,
        &mut maker,
        &[],
        &PlaceMakerArgs {
            side: 0, // Ask
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 100,
            client_id: 1,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .expect("open ask");
    let mut mkrs: [&mut MarginAccount; 1] = [&mut *maker];
    execute_hybrid_trade_with_markets(
        &global,
        t0 + 5,
        &mut micro_mkt,
        &mut micro_slab,
        &mut taker,
        &mut mkrs,
        &[],
        &HybridTradeArgs {
            side: 1, // Buy
            is_no: 0,
            limit_price_bps: tick_100,
            max_lots: 100,
            tif: TIF_FILL_OR_KILL,
        },
    )
    .expect("open fill");
    let creator_fees_before_slash = micro_slab.header.micro_creator_fee_accrued_micro();
    assert!(creator_fees_before_slash > 0);
    assert_eq!(micro_mkt.open_interest_lots, 100);

    // $0.01 bad-debt griefing slash -> sets MICRO_FLAG_BOND_SLASHED while leaving $499.99 bond!
    micro_slab.header.set_micro_iso_unbacked_micro(10_000);
    run_micro_slab_waterfall(&mut micro_mkt, &mut micro_slab.header, t0 + 10);
    assert_ne!(
        micro_slab.header.micro_isolation_flags() & MICRO_FLAG_BOND_SLASHED,
        0
    );
    assert!(!micro_mkt.is_micro_slab_wind_down());
    assert_eq!(
        micro_slab.header.micro_bond_micro_usdc(),
        MICRO_MIN_BOND_MICRO_USDC - 10_000
    );
    assert_eq!(micro_slab.header.micro_iso_pool_micro(), 10_000);
    assert_eq!(micro_slab.header.micro_iso_unbacked_micro(), 0);

    // Position-transfer trade (`next_oi == prev_oi`, fee-bearing) on slashed market MUST route
    // 100% of fees to protocol (`creator_slice == 0`), followed by OI-reducing close to 0!
    let mut taker2 = alloc_pod::<MarginAccount>();
    taker2.owner = [0xC4u8; 32];
    taker2.set_margin_key_prefix(0x4343_0004);
    taker2.usdc_balance_micro = 50_000_000_000;
    let prot_before_xfer = micro_mkt.protocol_fee_micro_usdc();
    place_maker_order_with_markets(
        &global,
        t0 + 15,
        &mut micro_mkt,
        &mut micro_slab,
        &mut taker2,
        &[],
        &PlaceMakerArgs {
            side: 1, // Bid by fresh taker2 (transfers taker's long -> next_oi == prev_oi == 100)
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 100,
            client_id: 2,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .expect("xfer bid");
    let mut mkrs_x: [&mut MarginAccount; 1] = [&mut *taker2];
    let xfer_fill = execute_hybrid_trade_with_markets(
        &global,
        t0 + 15,
        &mut micro_mkt,
        &mut micro_slab,
        &mut taker,
        &mut mkrs_x,
        &[],
        &HybridTradeArgs {
            side: 0, // Sell to close taker's long into taker2
            is_no: 0,
            limit_price_bps: tick_100,
            max_lots: 100,
            tif: TIF_FILL_OR_KILL,
        },
    )
    .expect("xfer fill");
    assert!(xfer_fill.protocol_fee_micro_usdc > 0);
    assert_eq!(
        micro_slab.header.micro_creator_fee_accrued_micro(),
        creator_fees_before_slash,
        "slashed/wind-down Perp micro-slab MUST NOT accrue new creator fees into slab._reserved[7]"
    );
    assert_eq!(
        micro_mkt.protocol_fee_micro_usdc() - prot_before_xfer,
        xfer_fill.protocol_fee_micro_usdc,
        "100% of trade fees on slashed micro-slab must route to sweepable protocol fees"
    );
    assert_eq!(micro_mkt.open_interest_lots, 100);

    // Now close taker2's long against maker's short -> OI drops to 0
    place_maker_order_with_markets(
        &global,
        t0 + 16,
        &mut micro_mkt,
        &mut micro_slab,
        &mut maker,
        &[],
        &PlaceMakerArgs {
            side: 1, // Bid to close maker's short
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 100,
            client_id: 3,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .expect("close bid");
    let mut mkrs2: [&mut MarginAccount; 1] = [&mut *maker];
    execute_hybrid_trade_with_markets(
        &global,
        t0 + 16,
        &mut micro_mkt,
        &mut micro_slab,
        &mut taker2,
        &mut mkrs2,
        &[],
        &HybridTradeArgs {
            side: 0, // Sell to close taker2's long
            is_no: 0,
            limit_price_bps: tick_100,
            max_lots: 100,
            tif: TIF_FILL_OR_KILL,
        },
    )
    .expect("close fill");
    assert_eq!(micro_mkt.open_interest_lots, 0);

    let creator_owner = creator.owner;
    let reclaim_args = ManageMicroSlabArgs {
        action: MICRO_ACTION_RECLAIM_BOND,
        _pad: [0; 7],
        amount_micro_usdc: 0,
    };
    let claim_args = ManageMicroSlabArgs {
        action: MICRO_ACTION_CLAIM_CREATOR_FEES,
        _pad: [0; 7],
        amount_micro_usdc: 0,
    };

    // While iso_pool > 0, BOTH bond reclaim and creator fee claim MUST reject!
    assert_eq!(
        manage_micro_slab(
            t0 + 20,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &reclaim_args,
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );
    assert_eq!(
        manage_micro_slab(
            t0 + 20,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &claim_args,
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // Once iso_pool == 0 (and OI == 0, orders == 0, u_unb == 0): residual bond + fees + rent unbrick!
    micro_slab.header.set_micro_iso_pool_micro(0);
    let reclaimed = manage_micro_slab(
        t0 + 25,
        &global,
        &mut micro_mkt,
        &mut micro_slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &reclaim_args,
    )
    .expect("slashed flat pre-grad bond reclaim");
    assert_eq!(reclaimed, MICRO_MIN_BOND_MICRO_USDC - 10_000);
    assert_eq!(micro_slab.header.micro_bond_micro_usdc(), 0);
    assert_eq!(micro_mkt.market_status, MARKET_STATUS_REDUCE_ONLY);
    assert!(micro_mkt.is_micro_slab_wind_down());
    assert_ne!(
        micro_slab.header.micro_isolation_flags() & MICRO_FLAG_BOND_RECLAIMED,
        0
    );
    assert_ne!(
        micro_slab.header.micro_isolation_flags() & MICRO_FLAG_BOND_SLASHED,
        0
    );

    let claimed = manage_micro_slab(
        t0 + 26,
        &global,
        &mut micro_mkt,
        &mut micro_slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &claim_args,
    )
    .expect("slashed flat creator fee claim");
    assert_eq!(claimed, creator_fees_before_slash);
    assert_eq!(micro_slab.header.micro_creator_fee_accrued_micro(), 0);

    // Sweep protocol fees -> 0x09 CloseAccountRent validator passes cleanly!
    let prot_tot = micro_mkt.protocol_fee_micro_usdc();
    micro_mkt.sub_protocol_fee_micro_usdc(prot_tot);
    validate_close_market_and_slab(&micro_mkt, &micro_slab).expect("rent close unbricked");

    // Also verify Vector A: WIND_DOWN | BOND_SLASHED WITHOUT BOND_RECLAIMED can still drain residual slab[7] once flat!
    set_micro_mode(
        &mut micro_mkt,
        &mut micro_slab.header,
        MICRO_FLAG_ISOLATED | MICRO_FLAG_WIND_DOWN | MICRO_FLAG_BOND_SLASHED,
    );
    micro_slab.header.set_micro_creator_fee_accrued_micro(5_000_000);
    let claimed_wd = manage_micro_slab(
        t0 + 30,
        &global,
        &mut micro_mkt,
        &mut micro_slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &claim_args,
    )
    .expect("wind-down slashed flat creator fee claim");
    assert_eq!(claimed_wd, 5_000_000);
    assert_eq!(micro_slab.header.micro_creator_fee_accrued_micro(), 0);
    validate_close_market_and_slab(&micro_mkt, &micro_slab).expect("wind-down rent close");
}

#[test]
fn test_stage3_mtuve_defaults_wipe_rotation_ema_tbill_bankrun_and_jelly_sybil() {
    use meridian_core::{
        check_senior_basis_covenant, compute_4tranche_yield_split,
        update_senior_basis_ema_and_tbill_switch, SENIOR_EMA_WINDOW_SEC,
        SENIOR_MAX_BASIS_ALLOC_BPS, SENIOR_MAX_MLP_CREDIT_LINE_BPS, SENIOR_TBILL_FLOOR_APR_BPS,
        TRANCHE_FLAG_SENIOR_TBILL_MODE, TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
    };

    assert_eq!(TRANCHE_SUBOP_ROTATE_EPOCH_MINT, 6);
    assert_eq!(SENIOR_TBILL_FLOOR_APR_BPS, 420);
    assert_eq!(SENIOR_MAX_BASIS_ALLOC_BPS, 1_500);
    assert_eq!(SENIOR_MAX_MLP_CREDIT_LINE_BPS, 1_320);
    assert_eq!(SENIOR_EMA_WINDOW_SEC, 259_200);

    // Zero-ABI-drift layout & field offset assertions on TrancheVaultState
    assert_eq!(core::mem::size_of::<TrancheVaultState>(), 1_024);
    assert_eq!(core::mem::align_of::<TrancheVaultState>(), 8);
    assert_eq!(core::mem::offset_of!(TrancheVaultState, flags), 179);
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

    let t0 = 1_770_000_000i64;

    // 1. [S3-P2-1] Blueprint §4.2 Exact Defaults across all 4 tranches + SITG 30% ($1.5M) Basis Reserve
    let mut sitg = alloc_pod::<TrancheVaultState>();
    let mut m_tail = alloc_pod::<TrancheVaultState>();
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    let mut senior = alloc_pod::<TrancheVaultState>();

    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 1, 0, 0, 5_000_000_000_000, t0)
        .expect("sitg");
    assert_eq!(sitg.allow_deposit, 0);
    assert_eq!(sitg.max_single_market_loss_bps, 1_000);
    assert_eq!(sitg.max_cluster_loss_bps, 3_000);
    assert_eq!(sitg.max_util_cap_bps, 7_000);
    assert_eq!(sitg.sitg_basis_reserve_micro, 1_500_000_000_000); // exact $1.5M (30% of $5M)

    init_tranche_vault_defaults(&mut m_tail, TRANCHE_MTAIL, 1, 0, 0, 12_000_000_000_000, t0)
        .expect("mTAIL");
    assert_eq!(m_tail.notice_sec, 604_800); // 7d
    assert_eq!(m_tail.epoch_sec, 86_400); // 24h
    assert_eq!(m_tail.max_epoch_outflow_bps, 500); // 5%
    assert_eq!(m_tail.max_single_market_loss_bps, 250); // 2.5%
    assert_eq!(m_tail.max_cluster_loss_bps, 900); // 9.0%
    assert_eq!(m_tail.max_util_cap_bps, 8_000); // 80%

    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 33_000_000_000_000, t0)
        .expect("mLP");
    assert_eq!(m_lp.notice_sec, 259_200); // 72h
    assert_eq!(m_lp.epoch_sec, 43_200); // 12h
    assert_eq!(m_lp.max_epoch_outflow_bps, 1_000); // 10%
    assert_eq!(m_lp.max_single_market_loss_bps, 200); // 2.0%
    assert_eq!(m_lp.max_cluster_loss_bps, 600); // 6.0%
    assert_eq!(m_lp.global_dd_halt_bps, 1_500); // 15%
    assert_eq!(m_lp.max_util_cap_bps, 8_000); // 80%

    init_tranche_vault_defaults(
        &mut senior,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        50_000_000_000_000,
        t0,
    )
    .expect("Senior");
    assert_eq!(senior.notice_sec, 86_400); // 24h
    assert_eq!(senior.epoch_sec, 21_600); // 6h
    assert_eq!(senior.max_epoch_outflow_bps, 2_000); // 20%
    assert_eq!(senior.max_single_market_loss_bps, 0);
    assert_eq!(senior.max_cluster_loss_bps, 0);
    assert_eq!(senior.max_util_cap_bps, 2_820); // <=15% basis + <=13.2% mLP credit line

    // 4-tranche yield split conservation & SITG 30% basis reserve replenishment
    let (y_sitg, y_tail, y_lp, y_sen) = compute_4tranche_yield_split(1_000_000_003);
    assert_eq!(y_sitg + y_tail + y_lp + y_sen, 1_000_000_003);
    assert_eq!(y_tail, 200_000_000);
    assert_eq!(y_lp, 550_000_001);
    assert_eq!(y_sen, 100_000_000);
    assert_eq!(y_sitg, 150_000_002);

    // Senior -$187.5K basis shock absorbed 100% by SITG Basis Reserve -> Senior $0 loss!
    let basis_shock =
        settle_senior_basis_shock(&mut sitg, &mut senior, -187_500_000_000).expect("basis shock");
    assert_eq!(basis_shock.sitg_reserve_used_micro, 187_500_000_000);
    assert_eq!(basis_shock.sitg_equity_used_micro, 0);
    assert_eq!(basis_shock.senior_loss_micro, 0);
    assert_eq!(senior.realized_equity_micro, 50_000_000_000_000);
    assert_eq!(
        sitg.sitg_basis_reserve_micro,
        1_500_000_000_000 - 187_500_000_000
    );
    assert_eq!(
        sitg.realized_equity_micro,
        5_000_000_000_000 - 187_500_000_000
    );

    // Yield routed to SITG replenishes sitg_basis_reserve_micro by 30% of SITG yield!
    let res_before_y = sitg.sitg_basis_reserve_micro;
    route_tranche_yield(&mut sitg, 100_000_000_000).expect("sitg yield");
    assert_eq!(sitg.sitg_basis_reserve_micro - res_before_y, 30_000_000_000);

    // 2. [S3-P0-1] Full tranche wipe -> allow_deposit = 0, share_epoch bumped, deposit & withdraw blocked!
    let mut wipe_sitg = alloc_pod::<TrancheVaultState>();
    let mut wipe_tail = alloc_pod::<TrancheVaultState>();
    let mut wipe_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut wipe_sitg, TRANCHE_SITG, 0, 0, 0, 0, t0).expect("ws");
    init_tranche_vault_defaults(&mut wipe_tail, TRANCHE_MTAIL, 1, 0, 0, 0, t0).expect("wt");
    init_tranche_vault_defaults(&mut wipe_lp, TRANCHE_MLP, 1, 0, 0, 0, t0).expect("wl");
    let wt_shares = apply_tranche_deposit(&mut wipe_tail, 100_000_000, 1).expect("dep $100");
    // Allow full 100% single-mkt/cluster/dd absorption to simulate catastrophic multi-shock wipe to 0
    wipe_tail.max_single_market_loss_bps = 10_000;
    wipe_tail.max_cluster_loss_bps = 10_000;
    wipe_tail.global_dd_halt_bps = 10_000;
    let mut wt_cluster = alloc_pod::<CorrelationClusterState>();
    wt_cluster.cluster_id = 88;
    let mut wt_ledger = alloc_pod::<MarketRiskLedger>();
    wt_ledger.market_id = 88;
    wt_ledger.cluster_id = 88;
    wt_ledger.market_tier = MARKET_TIER_BLUE_CHIP;
    wt_ledger.d_eff_micro = 100_000_000_000;

    // Queue a pending ticket before wipe
    let mut pending_t = alloc_pod::<WithdrawNoticeTicket>();
    pending_t.tranche_kind = TRANCHE_MTAIL;
    pending_t.shares = AlignedU128::from_u128((wt_shares / 2) as u128);
    pending_t.requested_ts_s = t0;
    pending_t.earliest_settle_ts_s = t0 + wipe_tail.notice_sec as i64;
    pending_t.share_epoch_at_req = 0;
    pending_t.status = TICKET_STATUS_PENDING;
    wipe_tail.queued_shares_total = pending_t.shares;
    wipe_tail.total_tickets_active = 1;

    let wf_wipe = execute_bad_debt_waterfall_6step(
        &mut wt_ledger,
        &mut wt_cluster,
        &mut wipe_sitg,
        &mut wipe_tail,
        &mut wipe_lp,
        100_000_000,
        0,
        t0 + 10,
    )
    .expect("wipe waterfall");
    assert_eq!(wf_wipe.m_tail_absorbed_micro, 100_000_000);
    assert_ne!(wf_wipe.wipe_epochs_bumped_mask & (1 << 1), 0);
    assert_eq!(wipe_tail.realized_equity_micro, 0);
    assert_eq!(wipe_tail.allow_deposit, 0);
    assert_eq!(wipe_tail.share_epoch, 1);

    // Deposits fail-closed even if allow_deposit were forcibly set to 1 before mint rotation!
    assert_eq!(
        apply_tranche_deposit(&mut wipe_tail, 100_000_000, 1),
        Err(MeridianError::DepositsDisabled)
    );
    wipe_tail.allow_deposit = 1;
    assert_eq!(
        apply_tranche_deposit(&mut wipe_tail, 100_000_000, 1),
        Err(MeridianError::DepositsDisabled)
    );
    wipe_tail.allow_deposit = 0;

    // Active (same-epoch) withdraw quote on zero-equity vault fails InsufficientVaultLiquidity
    let mut fake_same_epoch_t = Box::new(*pending_t);
    fake_same_epoch_t.share_epoch_at_req = 1;
    assert_eq!(
        compute_tranche_withdraw_quote_and_haircut(
            &wipe_tail,
            &fake_same_epoch_t,
            100_000_000,
            fake_same_epoch_t.earliest_settle_ts_s,
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );
    // Stale epoch-0 ticket STILL prunes cleanly with 0 payout!
    let q_prune = compute_tranche_withdraw_quote_and_haircut(&wipe_tail, &pending_t, 0, t0 + 11)
        .expect("stale prune must work");
    assert!(q_prune.is_swept_stale_or_dust);
    assert_eq!(q_prune.net_payout_micro, 0);
    apply_tranche_withdraw_settlement(&mut wipe_tail, &mut pending_t, &q_prune);
    assert_eq!(pending_t.status, TICKET_STATUS_SWEPT_STALE_OR_DUST);
    assert_eq!(wipe_tail.total_tickets_active, 0);
    assert_eq!(wipe_tail.queued_shares_total.to_u128(), 0);

    // 3. Blueprint §4 Senior 72h EMA T-Bill Switch & <= 13.2% mLP Credit + <= 15% SOL Basis Covenants
    assert!(!senior.is_senior_tbill_mode());
    // First observation: +9.00% APR (900 bps >= 420) -> T-bill mode OFF
    assert!(!update_senior_basis_ema_and_tbill_switch(&mut senior, 900, t0).expect("ema1"));
    assert_eq!(senior.senior_basis_ema_apr_bps, 900);
    assert_eq!(senior.flags & TRANCHE_FLAG_SENIOR_TBILL_MODE, 0);

    // SOL basis <= 15% ($7.5M on $50M) succeeds; > 15% fails!
    assert!(check_senior_basis_covenant(&senior, 7_500_000_000_000).is_ok());
    assert_eq!(
        check_senior_basis_covenant(&senior, 7_500_000_000_001),
        Err(MeridianError::SeniorCovenantBreached)
    );
    senior.senior_basis_notional_micro = 7_500_000_000_000;
    senior.locked_exposure_micro = 7_500_000_000_000;

    // mLP credit line <= 13.2% ($6.6M on $50M) + CLOB cash covenant succeeds -> combined 28.2% exact!
    m_lp.instant_cancelable_clob_cash_micro = 8_000_000_000_000; // 85% = $6.8M >= $6.6M
    assert!(check_senior_to_mlp_covenant(&senior, &m_lp, 6_600_000_000_000).is_ok());
    assert_eq!(
        check_senior_to_mlp_covenant(&senior, &m_lp, 6_600_000_000_001),
        Err(MeridianError::SeniorCovenantBreached)
    );

    // 36h transient dip to +1.00% (100 bps): EMA = 900 + (-800 * 0.5) = 500 >= 420 -> STILL OFF
    assert!(
        !update_senior_basis_ema_and_tbill_switch(&mut senior, 100, t0 + 129_600).expect("ema2")
    );
    assert_eq!(senior.senior_basis_ema_apr_bps, 500);

    // Another 36h at +1.00%: EMA = 500 + (-400 * 0.5) = 300 < 420 -> T-BILL MODE FLIPS ON!
    assert!(update_senior_basis_ema_and_tbill_switch(&mut senior, 100, t0 + 259_200).expect("ema3"));
    assert_eq!(senior.senior_basis_ema_apr_bps, 300);
    assert!(senior.is_senior_tbill_mode());

    // While T-bill mode is ON: unwinding basis (7.5M -> 5.0M) is ALLOWED, increasing (5.0M -> 5.1M) is BLOCKED!
    assert!(check_senior_basis_covenant(&senior, 5_000_000_000_000).is_ok());
    senior.senior_basis_notional_micro = 5_000_000_000_000;
    senior.locked_exposure_micro = 5_000_000_000_000;
    assert_eq!(
        check_senior_basis_covenant(&senior, 5_100_000_000_000),
        Err(MeridianError::SeniorCovenantBreached)
    );

    // After 72h recovery at +7.50% (750 bps >= 420): T-bill mode turns OFF -> new basis deploy restored!
    assert!(
        !update_senior_basis_ema_and_tbill_switch(&mut senior, 750, t0 + 259_200 * 2)
            .expect("ema4")
    );
    assert!(!senior.is_senior_tbill_mode());
    assert!(check_senior_basis_covenant(&senior, 7_500_000_000_000).is_ok());

    // 4. Blueprint §4.3 B: 80% Coordinated Bank Run on mLP under normal IV = 110% <= 120%
    //    Cap halves 10% -> 5%, haircut = 634 bps (6.35%), ~95.32% TVL retained!
    let mut run_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut run_lp, TRANCHE_MLP, 1, 0, 0, 0, t0).expect("run_lp");
    let run_shares = apply_tranche_deposit(&mut run_lp, 10_000_000_000_000, 1).expect("dep $10M");
    run_lp.endogenous_group_iv_bps = 11_000; // 110% <= 120% (normal IV)
    let q_80pct = ((run_shares as u128) * 80) / 100;
    run_lp.queued_shares_total = AlignedU128::from_u128(q_80pct);
    run_lp.total_tickets_active = 1;
    let mut run_ticket = alloc_pod::<WithdrawNoticeTicket>();
    run_ticket.tranche_kind = TRANCHE_MLP;
    run_ticket.shares = AlignedU128::from_u128(q_80pct);
    run_ticket.requested_ts_s = t0;
    run_ticket.earliest_settle_ts_s = t0 + run_lp.notice_sec as i64;
    run_ticket.share_epoch_at_req = 0;
    run_ticket.status = TICKET_STATUS_PENDING;

    let q_run = compute_tranche_withdraw_quote_and_haircut(
        &run_lp,
        &run_ticket,
        10_000_000_000_000,
        run_ticket.earliest_settle_ts_s,
    )
    .expect("80% bank run quote");
    assert_eq!(q_run.effective_epoch_cap_bps, 500); // 10% halved -> 5%
    assert_eq!(q_run.haircut_bps, 634); // 0.50% + ((80-15)/85)^2 * 10% = 6.3477% -> 634 bps (6.35%)
    let retained_bps = ((10_000_000_000_000u128 - q_run.net_payout_micro as u128) * 10_000)
        / 10_000_000_000_000u128;
    assert_eq!(retained_bps, 9_531); // 95.31% TVL retained!

    // 5. Blueprint §4.3 C: JELLY +400% Sybil Invariance (1-wallet vs 10-wallet vs 50-wallet splits)
    let mut results = [0u64; 3];
    for (idx, splits) in [1u64, 10u64, 50u64].into_iter().enumerate() {
        let mut s0 = alloc_pod::<TrancheVaultState>();
        let mut s1 = alloc_pod::<TrancheVaultState>();
        let mut s2 = alloc_pod::<TrancheVaultState>();
        let mut s3 = alloc_pod::<TrancheVaultState>();
        init_tranche_vault_defaults(&mut s0, TRANCHE_SITG, 0, 0, 0, 5_000_000_000_000, t0).unwrap();
        init_tranche_vault_defaults(&mut s1, TRANCHE_MTAIL, 1, 0, 0, 12_000_000_000_000, t0)
            .unwrap();
        init_tranche_vault_defaults(&mut s2, TRANCHE_MLP, 1, 0, 0, 33_000_000_000_000, t0).unwrap();
        init_tranche_vault_defaults(&mut s3, TRANCHE_MUSD_SENIOR, 1, 0, 0, 50_000_000_000_000, t0)
            .unwrap();
        let mut cl = alloc_pod::<CorrelationClusterState>();
        cl.cluster_id = 77;
        let mut jl = alloc_pod::<MarketRiskLedger>();
        jl.market_id = 77;
        jl.cluster_id = 77;
        jl.market_tier = MARKET_TIER_BLUE_CHIP;
        jl.d_eff_micro = 2_000_000_000_000; // $2M D_eff -> 8% anomaly cap = $160K

        let total_jelly_debt = 4_100_000_000_000u64; // $4.1M squeeze
        let per_wallet = total_jelly_debt / splits;
        let mut vault_drain = 0u64;
        for w in 0..splits {
            let out = execute_bad_debt_waterfall_6step(
                &mut jl,
                &mut cl,
                &mut s0,
                &mut s1,
                &mut s2,
                per_wallet,
                0,
                t0 + (w as i64),
            )
            .unwrap();
            assert_eq!(out.m_lp_absorbed_micro, 0, "JELLY split must never drain mLP");
            vault_drain +=
                out.sitg_absorbed_micro + out.m_tail_absorbed_micro + out.m_lp_absorbed_micro;
        }
        assert_eq!(s2.realized_equity_micro, 33_000_000_000_000); // mLP $0 loss
        assert_eq!(s3.realized_equity_micro, 50_000_000_000_000); // Senior $0 loss
        assert!(vault_drain <= 160_000_000_000, "strictly <= 0.08 * D_eff ($160K)");
        assert_eq!(jl.in_anomaly_cooldown, 1);
        results[idx] = vault_drain;
    }
    // 1-wallet and 10-wallet ($410k > $160k) immediately trip on tx 1 ($0 vault drain);
    // 50-wallet ($82k/tx) drains at most 1 tx ($82k <= $160k) before tx 2 ($164k > $160k) trips ADL!
    assert_eq!(results[0], 0);
    assert_eq!(results[1], 0);
    assert_eq!(results[2], 82_000_000_000);
}

#[test]
fn test_stage3_round1_audit_regressions() {
    use meridian_core::stage2_clearing::{
        check_senior_basis_covenant, update_senior_basis_ema_and_tbill_switch,
    };

    let t0 = 1_771_000_000i64;

    // 1. [P1-1] route_tranche_yield MUST NEVER shrink SITG sitg_basis_reserve_micro
    //    when prior Perp bad-debt draws reduced SITG equity so reserve > 30% of equity.
    let mut sitg = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg, TRANCHE_SITG, 0, 0, 0, 5_000_000_000_000, t0)
        .expect("sitg");
    assert_eq!(sitg.sitg_basis_reserve_micro, 1_500_000_000_000);
    // Simulate $1M Perp bad-debt draw from SITG non-reserve equity -> equity = $4M, reserve = $1.5M (37.5%)
    sitg.realized_equity_micro = 4_000_000_000_000;
    route_tranche_yield(&mut sitg, 100_000_000).expect("sitg yield");
    assert_eq!(sitg.realized_equity_micro, 4_000_100_000_000);
    assert_eq!(
        sitg.sitg_basis_reserve_micro, 1_500_000_000_000,
        "[P1-1] SITG basis reserve must never shrink on yield routing"
    );
    // When reserve < 30% of equity (e.g. after basis shock), yield still replenishes by 30%
    sitg.sitg_basis_reserve_micro = 1_000_000_000_000;
    route_tranche_yield(&mut sitg, 100_000_000_000).expect("sitg yield replenish");
    assert_eq!(sitg.sitg_basis_reserve_micro, 1_030_000_000_000);

    // 2. [P1-3] Senior 5-minute crank EMA convergence via exact remainder carry in _pad_senior_ema
    let mut senior = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(
        &mut senior,
        TRANCHE_MUSD_SENIOR,
        1,
        0,
        0,
        50_000_000_000_000,
        t0,
    )
    .expect("senior");
    assert!(!update_senior_basis_ema_and_tbill_switch(&mut senior, 500, t0).expect("ema init"));
    assert_eq!(senior.senior_basis_ema_apr_bps, 500);
    assert_eq!(senior._pad_senior_ema, [0u8; 4]);

    // Crank every 5 minutes (300s) with obs = 200 bps (< 420 floor). Without remainder carry,
    // (-300 * 300) / 259_200 == 0 every crank (Zeno freeze at 500 bps!). With remainder carry,
    // EMA smoothly decays below 420 bps and triggers T-bill mode within 48h!
    let mut ts = t0;
    for _ in 0..576 {
        ts += 300;
        let _ = update_senior_basis_ema_and_tbill_switch(&mut senior, 200, ts).expect("ema 5m");
    }
    assert!(
        senior.senior_basis_ema_apr_bps < 420,
        "[P1-3] 5m cranks must not Zeno-freeze; got ema={}",
        senior.senior_basis_ema_apr_bps
    );
    assert!(senior.is_senior_tbill_mode());
    // Verify even a 1-bps gap (201 -> 200) converges cleanly without sticking
    senior.senior_basis_ema_apr_bps = 201;
    senior._pad_senior_ema = [0u8; 4];
    for _ in 0..864 {
        ts += 300;
        let _ = update_senior_basis_ema_and_tbill_switch(&mut senior, 200, ts).expect("ema 1bps");
    }
    assert_eq!(senior.senior_basis_ema_apr_bps, 200);
    assert_eq!(senior._pad_senior_ema, [0u8; 4]);

    // 3. [P1-2] Senior pure unwinds MUST succeed even when equity shrank, CLOB cash = 0, and T-bill mode is ON
    let mut m_lp = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut m_lp, TRANCHE_MLP, 1, 0, 0, 10_000_000_000_000, t0)
        .expect("mlp");
    m_lp.instant_cancelable_clob_cash_micro = 0; // CLOB cash dropped to $0!
    senior.realized_equity_micro = 10_000_000_000_000; // equity shrank $50M -> $10M!
    senior.senior_loan_to_mlp_micro = 6_000_000_000_000; // 60% > 13.2%
    senior.senior_basis_notional_micro = 7_000_000_000_000; // 70% > 15.0%
    senior.locked_exposure_micro = 13_000_000_000_000;
    senior.set_senior_tbill_mode(true);

    // Pure unwinds (< current) MUST succeed!
    assert!(check_senior_to_mlp_covenant(&senior, &m_lp, 5_000_000_000_000).is_ok());
    assert!(check_senior_to_mlp_covenant(&senior, &m_lp, 0).is_ok());
    assert!(check_senior_basis_covenant(&senior, 6_000_000_000_000).is_ok());
    assert!(check_senior_basis_covenant(&senior, 0).is_ok());
    // Non-unwinds (>= current while breached) MUST still fail!
    assert_eq!(
        check_senior_to_mlp_covenant(&senior, &m_lp, 6_000_000_000_000),
        Err(MeridianError::SeniorCovenantBreached)
    );
    assert_eq!(
        check_senior_basis_covenant(&senior, 7_000_000_000_000),
        Err(MeridianError::SeniorCovenantBreached)
    );

    // 4. [P0-2] Post-wipe un-rotated vaults reject route_tranche_yield & positive settle_senior_basis_shock
    let mut wiped_tail = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut wiped_tail, TRANCHE_MTAIL, 1, 0, 0, 0, t0).expect("wt");
    wiped_tail.share_epoch = 1;
    wiped_tail.active_mint_epoch = 0;
    assert_eq!(
        route_tranche_yield(&mut wiped_tail, 100_000_000),
        Err(MeridianError::DepositsDisabled)
    );

    let mut wiped_senior = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut wiped_senior, TRANCHE_MUSD_SENIOR, 1, 0, 0, 0, t0)
        .expect("ws");
    wiped_senior.share_epoch = 1;
    wiped_senior.active_mint_epoch = 0;
    assert_eq!(
        route_tranche_yield(&mut wiped_senior, 100_000_000),
        Err(MeridianError::DepositsDisabled)
    );
    assert_eq!(
        settle_senior_basis_shock(&mut sitg, &mut wiped_senior, 50_000_000),
        Err(MeridianError::DepositsDisabled)
    );

    // 5. [S3R2-P2-2] Already-wiped Senior vault MUST NOT double-bump `share_epoch` (`1 -> 2`)
    //    on a second negative `settle_senior_basis_shock` prior to mint rotation!
    let mut sitg2 = alloc_pod::<TrancheVaultState>();
    let mut sen2 = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg2, TRANCHE_SITG, 0, 0, 0, 100_000_000, t0).expect("s2");
    init_tranche_vault_defaults(&mut sen2, TRANCHE_MUSD_SENIOR, 1, 0, 0, 500_000_000, t0)
        .expect("sen2");
    assert_eq!(sen2.share_epoch, 0);
    assert_eq!(sen2.active_mint_epoch, 0);
    assert!(sen2.total_shares.to_u128() > 0);

    // First catastrophic negative basis shock exhausts SITG and wipes Senior ($500 -> $0):
    // share_epoch bumps 0 -> 1 and allow_deposit becomes 0.
    let shock_wipe = settle_senior_basis_shock(&mut sitg2, &mut sen2, -1_000_000_000)
        .expect("wipe senior");
    assert_eq!(shock_wipe.senior_loss_micro, 500_000_000);
    assert_eq!(sen2.realized_equity_micro, 0);
    assert_eq!(sen2.allow_deposit, 0);
    assert_eq!(sen2.share_epoch, 1);

    // Second negative basis shock on already-wiped Senior MUST leave share_epoch == 1 (NOT 2)!
    let shock_repeat = settle_senior_basis_shock(&mut sitg2, &mut sen2, -250_000_000)
        .expect("repeat shock");
    assert_eq!(shock_repeat.senior_loss_micro, 0);
    assert_eq!(sen2.realized_equity_micro, 0);
    assert_eq!(sen2.share_epoch, 1);

    // 6. [S3R2-P0-1] Checked float underflow on `0x04 GOV_ACTION_SWEEP_PROTOCOL_FEES`
    //    rejects underfunded `protocol_usdc_float` with `InsufficientVaultLiquidity`!
    let mut g_uf = alloc_pod::<meridian_core::GlobalConfig>();
    meridian_core::init_global_config(
        &mut g_uf,
        [1u8; 32],
        [[2u8; 32]; 5],
        t0,
        &meridian_core::InitGlobalArgs {
            usdc_mint: [3u8; 32],
            jitosol_mint: [4u8; 32],
            jito_stake_pool: [5u8; 32],
            insurance_vault: [6u8; 32],
            pyth_lazer_storage: [7u8; 32],
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [150_000_000, 60_000_000_000, 100_000_000],
            group_maint_radius_bps: [500, 500, 500],
            group_init_radius_bps: [1_000, 1_000, 1_000],
            sol_lazer_feed_id: 1,
            sol_maint_weight_bps: 8_500,
            sol_init_weight_bps: 8_000,
            jitosol_maint_weight_bps: 8_500,
            jitosol_init_weight_bps: 8_000,
            tee_quorum_threshold: 1,
            bump: 255,
            _pad: [0; 6],
        },
    )
    .expect("g_uf");
    let mut tl_uf = alloc_pod::<meridian_core::GovernanceTimelock>();
    let mut mkt_uf = alloc_pod::<MarketState>();
    mkt_uf.add_protocol_fee_micro_usdc(50_000_000); // $50 fee, while protocol_usdc_float == $0
    assert_eq!(
        meridian_core::update_global_config(
            &mut g_uf,
            &mut tl_uf,
            [1u8; 32],
            t0,
            Some(&mut mkt_uf),
            None,
            &meridian_core::UpdateGlobalConfigArgs {
                action: meridian_core::GOV_ACTION_SWEEP_PROTOCOL_FEES,
                slot_idx: 0,
                u8_arg: 0,
                timelock_bump: 250,
                _pad: [0; 4],
                amount_or_delay: 0,
                pubkey_arg: [0u8; 32],
            },
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );
}

#[test]
fn test_stage3_round3_backstop_telescoping_and_checked_i64_regressions() {
    use meridian_core::{
        deposit_liquidity_vault_lp, init_global_config, init_or_fund_liquidity_vault_with_float,
        withdraw_liquidity_vault_lp, InitGlobalArgs, InitOrFundVaultArgs, LiquidityVault,
        LpPosition, VAULT_KIND_BACKSTOP_MLP,
    };

    let t0 = 1_750_000_000i64;
    let make_dollar_global = || -> Box<GlobalConfig> {
        let mut g = alloc_pod::<GlobalConfig>();
        init_global_config(
            &mut g,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [150_000_000, 60_000_000_000, 100_000_000],
                group_maint_radius_bps: [500, 500, 500],
                group_init_radius_bps: [1_000, 1_000, 1_000],
                sol_lazer_feed_id: 1,
                sol_maint_weight_bps: 8_500,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_500,
                jitosol_init_weight_bps: 8_000,
                tee_quorum_threshold: 1,
                bump: 255,
                _pad: [0; 6],
            },
        )
        .expect("init global");
        g.enable_dollar_float_scale().expect("dollar scale");
        g
    };

    let mk_vault_args = |deposit: u64| InitOrFundVaultArgs {
        vault_kind: VAULT_KIND_BACKSTOP_MLP,
        bump: 250,
        market_id: 0,
        max_single_market_cap_bps: 2_000,
        max_group_cap_bps: 5_000,
        max_utilization_bps: 8_000,
        cooldown_seconds: 100,
        deposit_amount_micro_usdc: deposit,
    };

    // 1. [Forensic P1-1] Exact telescoping floor-unit accounting on BackstopMlpVault:
    //    Sub-dollar deposits telescope across $1 boundaries AND 100 dust 1-micro-USDC
    //    withdrawals in dollar-scale mode deduct 0 excess units from protocol_usdc_float_cents!
    let mut g_dust = make_dollar_global();
    let mut v_dust = alloc_pod::<LiquidityVault>();
    let vault_pk = [0x55u8; 32];
    let mut lp_m = alloc_pod::<MarginAccount>();
    lp_m.owner = [0x11u8; 32];
    lp_m.usdc_balance_micro = 5_000_000_000;
    let mut lp_pos = alloc_pod::<LpPosition>();

    // Seed $1,000.50 via LP deposit -> floor($1,000.50 / $1) == 1_000 units
    deposit_liquidity_vault_lp(
        &mut g_dust,
        &mut v_dust,
        vault_pk,
        &mut lp_m,
        &mut lp_pos,
        t0,
        &mk_vault_args(1_000_500_000),
    )
    .expect("seed 1000.50");
    assert_eq!(g_dust.protocol_usdc_float_cents(), 1_000);

    // Sub-dollar $0.50 deposit crosses $1,001.00 -> telescopes +1 unit (1_000 -> 1_001)
    init_or_fund_liquidity_vault_with_float(&mut g_dust, &mut v_dust, &mk_vault_args(500_000))
        .expect("sub-dollar legacy deposit");
    assert_eq!(v_dust.total_equity_micro_usdc, 1_001_000_000);
    assert_eq!(g_dust.protocol_usdc_float_cents(), 1_001);

    // Another sub-dollar $0.50 LP deposit stays inside $1,001.xx -> +0 units (still 1_001)
    deposit_liquidity_vault_lp(
        &mut g_dust,
        &mut v_dust,
        vault_pk,
        &mut lp_m,
        &mut lp_pos,
        t0,
        &mk_vault_args(500_000),
    )
    .expect("sub-dollar lp deposit");
    assert_eq!(v_dust.total_equity_micro_usdc, 1_001_500_000);
    assert_eq!(g_dust.protocol_usdc_float_cents(), 1_001);

    // 100 dust 1-micro-USDC withdrawals stay in $1,001.4999 -> MUST deduct 0 excess units!
    for _ in 0..100 {
        let w = withdraw_liquidity_vault_lp(
            &mut g_dust,
            &mut v_dust,
            vault_pk,
            &mut lp_m,
            &mut lp_pos,
            t0 + 200,
            1,
        )
        .expect("dust withdraw");
        assert_eq!(w, 1);
    }
    assert_eq!(v_dust.total_equity_micro_usdc, 1_001_499_900);
    assert_eq!(g_dust.protocol_usdc_float_cents(), 1_001);

    // Crossing the $1,001.00 boundary ($1,001.4999 -> $1,000.9999) deducts exact 1 unit!
    let w_cross = withdraw_liquidity_vault_lp(
        &mut g_dust,
        &mut v_dust,
        vault_pk,
        &mut lp_m,
        &mut lp_pos,
        t0 + 200,
        500_000,
    )
    .expect("boundary cross withdraw");
    assert_eq!(w_cross, 500_000);
    assert_eq!(v_dust.total_equity_micro_usdc, 1_000_999_900);
    assert_eq!(g_dust.protocol_usdc_float_cents(), 1_000);

    // 2. [Adversarial P0-1] Dollar-scale $3.125B float / $2.500B borrowed (80% exact cap)
    //    MUST reject BOTH $1 and $819M LP withdrawals with InsufficientVaultLiquidity
    //    (no u64::saturating_mul(10_000) overflow bypass!).
    let mut g_big = make_dollar_global();
    let mut v_big = alloc_pod::<LiquidityVault>();
    let mut lp_big = alloc_pod::<MarginAccount>();
    lp_big.owner = [0x22u8; 32];
    lp_big.usdc_balance_micro = 4_000_000_000_000_000; // $4.0B
    let mut pos_big = alloc_pod::<LpPosition>();

    deposit_liquidity_vault_lp(
        &mut g_big,
        &mut v_big,
        vault_pk,
        &mut lp_big,
        &mut pos_big,
        t0,
        &mk_vault_args(3_125_000_000_000_000), // $3.125B
    )
    .expect("seed $3.125B");
    assert_eq!(g_big.protocol_usdc_float_cents(), 3_125_000_000);
    assert_eq!(g_big.protocol_usdc_borrow_cap_cents(), 2_500_000_000);
    g_big.set_total_borrowed_usdc_cents(2_500_000_000); // $2.500B exact 80% cap

    // Reject $1 withdrawal
    assert_eq!(
        withdraw_liquidity_vault_lp(
            &mut g_big,
            &mut v_big,
            vault_pk,
            &mut lp_big,
            &mut pos_big,
            t0 + 200,
            1_000_000,
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );
    // Reject $819M withdrawal (old saturating_mul(10_000) bypass size)
    assert_eq!(
        withdraw_liquidity_vault_lp(
            &mut g_big,
            &mut v_big,
            vault_pk,
            &mut lp_big,
            &mut pos_big,
            t0 + 200,
            819_000_000_000_000,
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );
    assert_eq!(g_big.protocol_usdc_float_cents(), 3_125_000_000);
    assert_eq!(v_big.total_equity_micro_usdc, 3_125_000_000_000_000);

    // 3. Quantization boundary (`float=99, borrowed=79`): withdrawing fractional micro-USDC
    //    that crosses a unit boundary MUST reject instead of overshooting `borrow_cap = 78`!
    let mut g_q = make_dollar_global();
    let mut v_q = alloc_pod::<LiquidityVault>();
    let mut lp_q = alloc_pod::<MarginAccount>();
    lp_q.owner = [0x33u8; 32];
    lp_q.usdc_balance_micro = 200_000_000;
    let mut pos_q = alloc_pod::<LpPosition>();

    deposit_liquidity_vault_lp(
        &mut g_q,
        &mut v_q,
        vault_pk,
        &mut lp_q,
        &mut pos_q,
        t0,
        &mk_vault_args(99_000_001), // $99.000001 -> float = 99, borrow_cap = 79
    )
    .expect("seed 99.000001");
    assert_eq!(g_q.protocol_usdc_float_cents(), 99);
    assert_eq!(g_q.protocol_usdc_borrow_cap_cents(), 79);
    g_q.set_total_borrowed_usdc_cents(79);

    // 1 micro-USDC withdrawal stays at $99.000000 -> sub_units == 0 -> allowed!
    assert_eq!(
        withdraw_liquidity_vault_lp(
            &mut g_q,
            &mut v_q,
            vault_pk,
            &mut lp_q,
            &mut pos_q,
            t0 + 200,
            1,
        ),
        Ok(1)
    );
    assert_eq!(g_q.protocol_usdc_float_cents(), 99);

    // 2 micro-USDC withdrawal crosses $99.00 -> $98.999998 (sub_units == 1, next_cap == 78 < 79) -> REJECTED!
    assert_eq!(
        withdraw_liquidity_vault_lp(
            &mut g_q,
            &mut v_q,
            vault_pk,
            &mut lp_q,
            &mut pos_q,
            t0 + 200,
            2,
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );
    assert_eq!(g_q.protocol_usdc_float_cents(), 99);
    assert!(g_q.total_borrowed_usdc_cents() <= g_q.protocol_usdc_borrow_cap_cents());

    // 4. [Forensic P2-1] Checked `i64` overflow in `init_tranche_vault_defaults` & `settle_senior_basis_shock`
    let mut tv_ovf = alloc_pod::<TrancheVaultState>();
    assert_eq!(
        init_tranche_vault_defaults(
            &mut tv_ovf,
            TRANCHE_SITG,
            0,
            0,
            0,
            (i64::MAX as u64) + 1,
            t0,
        ),
        Err(MeridianError::MathOverflow)
    );
    tv_ovf.realized_equity_micro = i64::MAX - 10;
    assert_eq!(
        init_tranche_vault_defaults(&mut tv_ovf, TRANCHE_SITG, 0, 0, 0, 100, t0),
        Err(MeridianError::MathOverflow)
    );

    let mut sitg_ovf = alloc_pod::<TrancheVaultState>();
    let mut sen_ovf = alloc_pod::<TrancheVaultState>();
    init_tranche_vault_defaults(&mut sitg_ovf, TRANCHE_SITG, 0, 0, 0, 100_000_000, t0)
        .expect("sitg_ovf");
    init_tranche_vault_defaults(&mut sen_ovf, TRANCHE_MUSD_SENIOR, 1, 0, 0, 100_000_000, t0)
        .expect("sen_ovf");
    sen_ovf.realized_equity_micro = i64::MAX - 50;
    assert_eq!(
        settle_senior_basis_shock(&mut sitg_ovf, &mut sen_ovf, 100),
        Err(MeridianError::MathOverflow)
    );
    assert_eq!(sen_ovf.realized_equity_micro, i64::MAX - 50);
}
