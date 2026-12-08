#![deny(clippy::float_arithmetic)]

//! End-to-End Program Tests for Phases 1, 2, and 3:
//! - P0-2: Official Mainnet Pyth Lazer (`0x93C7_D375` variable-length `PayloadFeedData`, `381 B`
//!   `Storage @ 81 + 40*i` with `expires_at`, `PYTH_LAZER_PROGRAM_ID` owner check, `ed25519_ix_idx < cur_ix_idx`)
//! - P1-1: Hardened `0x41` VRF V2 (`sha256(batch_payload)` commitment, `0..=4` slot window, M-of-5 mixing)
//! - Phase 1: `0x06` 64-outcome Hyper-Simplex + `0x48` trade + `0x07` promoted `CompactBinarySlab` +
//!   `0x08` Pyth range settlement + `0x49` redeem + `0x34` LP withdraw + `0x04` fee sweep + `0x09 CloseAccountRent`
//! - Phase 2 & 3: `0x05` Withdrawable Safety Vault LPs (`VaultWithdrawExt`), `0x04` timelocked governance

use meridian_core::{
    error::MeridianError,
    payloads::{
        encode_instruction_with_opcode, CloseAccountArgs, CompactSlabTradeArgs, HyperSimplexLpArgs,
        HyperSimplexTradeArgs, InitCompactBinaryArgs, InitGlobalArgs, InitHyperSimplexArgs,
        InitOrFundVaultArgs, ManageMicroSlabArgs, PlaceCompactOrderArgs, RedeemHyperSimplexArgs,
        ResolveHyperSimplexArgs, UpdateGlobalConfigArgs, VaultWithdrawExt,
        CLOSE_TARGET_COMPACT_SLAB, CLOSE_TARGET_HYPER_MARKET, CLOSE_TARGET_HYPER_POSITION,
        CLOSE_TARGET_LP_POSITION, GOV_ACTION_ENABLE_DOLLAR_SCALE, GOV_ACTION_SWEEP_PROTOCOL_FEES,
        HYPER_RESOLVE_DCR_PROPOSE, HYPER_RESOLVE_ELIMINATE_OUTCOME, HYPER_RESOLVE_PYTH_RANGE,
        MICRO_ACTION_RECLAIM_BOND, TIF_FILL_OR_KILL,
    },
    state::{
        CompactBinarySlab, GlobalConfig, HyperSimplexMarket, HyperSimplexPosition, LiquidityVault,
        LpPosition, MarginAccount, COMPARE_GREATER_OR_EQUAL, RESOLUTION_NON_PARAMETRIC_DCR,
        RESOLUTION_PARAMETRIC_PYTH, VAULT_KIND_BACKSTOP_MLP,
    },
    InstructionOpcode, COMPACT_SLAB_SIZE, GLOBAL_CONFIG_SIZE, GOVERNANCE_TIMELOCK_SIZE,
    HYPER_SIMPLEX_MARKET_SIZE, HYPER_SIMPLEX_POSITION_SIZE, LIQUIDITY_VAULT_SIZE, LP_POSITION_SIZE,
    MARGIN_ACCOUNT_SIZE, MARKET_STATE_SIZE, SEED_COMPACT_SLAB, SEED_GLOBAL_CONFIG,
    SEED_GOV_TIMELOCK, SEED_HYPER_MARKET, SEED_HYPER_POS, SEED_LP_POS, SEED_MARGIN,
    SEED_MARKET_STATE, SEED_VAULT_POOL,
};
use meridian_math::lmsr_min_subsidy_micro;
use meridian_svm::{
    ed25519::{
        sha256_bytes, verify_pyth_lazer_batch_ed25519, verify_tee_rpi_vrf_ed25519_v2,
        write_ed25519_ix_data, write_single_sysvar_instructions, ED25519_PROGRAM_ID,
        LAZER_PROP_CONFIDENCE, LAZER_PROP_EXPONENT, LAZER_PROP_PRICE, PYTH_LAZER_OFFICIAL_MAGIC,
        PYTH_LAZER_PROGRAM_ID, PYTH_LAZER_STORAGE_ID, PYTH_LAZER_STORAGE_SIGNERS_OFFSET,
        RPI_VRF_V2_DOMAIN_PREFIX, SELF_INSTRUCTION_INDEX, SYSVAR_INSTRUCTIONS_ID,
    },
    loader::{derive_pda, SvmTestAccount},
    process_instruction, ID,
};
use pinocchio::program_error::ProgramError;

fn build_official_lazer_payload(
    ts_us: u64,
    feed_id: u32,
    raw_price: i64,
    exponent: i16,
    raw_conf: u64,
) -> Vec<u8> {
    let mut msg = Vec::new();
    msg.extend_from_slice(&PYTH_LAZER_OFFICIAL_MAGIC.to_le_bytes());
    msg.extend_from_slice(&ts_us.to_le_bytes());
    msg.push(1); // channel
    msg.push(1); // num_feeds = 1
    msg.extend_from_slice(&feed_id.to_le_bytes());
    msg.push(3); // 3 properties: Price, Exponent, Confidence (exact pyth-lazer-public wire encoding!)
    msg.push(LAZER_PROP_PRICE);
    msg.extend_from_slice(&raw_price.to_le_bytes());
    msg.push(LAZER_PROP_EXPONENT);
    msg.extend_from_slice(&exponent.to_le_bytes());
    msg.push(LAZER_PROP_CONFIDENCE);
    msg.extend_from_slice(&(raw_conf as i64).to_le_bytes());
    msg
}

#[test]
fn test_phase3_p0_2_official_mainnet_pyth_lazer_and_p1_1_hardened_v2_vrf() {
    let now_ts_s = 1_750_000_000i64;
    let trusted_signer = [0x42u8; 32];
    let dummy_sig = [0x77u8; 64];

    // 1. Official 381 B Pyth Lazer Storage PDA owned by `PYTH_LAZER_PROGRAM_ID` with signer at offset 81 + 40*2
    let official_storage = SvmTestAccount::new(
        PYTH_LAZER_STORAGE_ID,
        PYTH_LAZER_PROGRAM_ID,
        false,
        false,
        1,
        381,
    );
    let slot2 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET + 2 * 40;
    official_storage.data_mut()[PYTH_LAZER_STORAGE_SIGNERS_OFFSET - 1] = 3;
    official_storage.data_mut()[slot2..slot2 + 32].copy_from_slice(&trusted_signer);
    official_storage.data_mut()[slot2 + 32..slot2 + 40]
        .copy_from_slice(&(now_ts_s + 3_600).to_le_bytes());

    // Official 0x93C7_D375 payload: SOL feed_id=6, price = $205.50 at exp -8 => 205_5000_0000
    let payload = build_official_lazer_payload(
        (now_ts_s as u64) * 1_000_000,
        6,
        20_550_000_000,
        -8,
        10_000_000,
    );
    let mut ed_buf = [0u8; 512];
    let ed_len = write_ed25519_ix_data(
        &[trusted_signer],
        &[dummy_sig],
        &payload,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    let sysvar_acct = SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 512);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len],
        sysvar_acct.data_mut(),
    )
    .unwrap();

    // Valid official Mainnet Pyth Lazer verification succeeds & normalizes price to 205_500_000 micro-USDC!
    let batch = verify_pyth_lazer_batch_ed25519(
        &sysvar_acct.as_account_info(),
        &official_storage.as_account_info(),
        0,
        &PYTH_LAZER_STORAGE_ID,
        now_ts_s,
    )
    .unwrap();
    assert_eq!(batch.feed_count, 1);
    let f = batch.find_by_id(6).unwrap();
    assert_eq!(f.price_micro_usdc, 205_500_000);
    assert!(f.conf_bps > 0 && f.conf_bps < 20);

    // Expired signer (`now_ts_s + 7_200 >= expires_at`) MUST be rejected!
    assert_eq!(
        verify_pyth_lazer_batch_ed25519(
            &sysvar_acct.as_account_info(),
            &official_storage.as_account_info(),
            0,
            &PYTH_LAZER_STORAGE_ID,
            now_ts_s + 7_200,
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // Spoofed 381 B storage account NOT owned by `PYTH_LAZER_PROGRAM_ID` MUST be rejected!
    let spoof_storage =
        SvmTestAccount::new(PYTH_LAZER_STORAGE_ID, [0x99; 32], false, false, 1, 381);
    spoof_storage
        .data_mut()
        .copy_from_slice(official_storage.data());
    assert_eq!(
        verify_pyth_lazer_batch_ed25519(
            &sysvar_acct.as_account_info(),
            &spoof_storage.as_account_info(),
            0,
            &PYTH_LAZER_STORAGE_ID,
            now_ts_s,
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // `ed25519_ix_idx >= current_ix_idx` (writing cur_ix_idx = 0) MUST be rejected!
    let bad_order_sysvar =
        SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 512);
    let sys_len = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len],
        bad_order_sysvar.data_mut(),
    )
    .unwrap();
    bad_order_sysvar.data_mut()[sys_len - 2..sys_len].copy_from_slice(&0u16.to_le_bytes());
    assert_eq!(
        verify_pyth_lazer_batch_ed25519(
            &bad_order_sysvar.as_account_info(),
            &official_storage.as_account_info(),
            0,
            &PYTH_LAZER_STORAGE_ID,
            now_ts_s,
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // 2. Hardened V2 0x41 VRF (`MERIDIAN_RPI_V2` with `sha256(batch_payload)`, 0..=4 slot window, M-of-5 mixing)
    let tee_keys = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
    let market_pk = [0xABu8; 32];
    let batch_payload = b"real_0x41_batch_payload_bytes";
    let payload_hash = sha256_bytes(&[batch_payload]);
    let mut vrf_msg = [0u8; 96];
    vrf_msg[0..16].copy_from_slice(RPI_VRF_V2_DOMAIN_PREFIX);
    vrf_msg[16..48].copy_from_slice(&market_pk);
    vrf_msg[48..56].copy_from_slice(&1000u64.to_le_bytes()); // signed at slot 1000
    vrf_msg[56..64].copy_from_slice(&7u64.to_le_bytes()); // vrf_seq = 7
    vrf_msg[64..96].copy_from_slice(&payload_hash);

    // Single TEE signature MUST fail when quorum == 3
    let ed1_len = write_ed25519_ix_data(
        &[tee_keys[0]],
        &[[0x11u8; 64]],
        &vrf_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed1_len],
        sysvar_acct.data_mut(),
    )
    .unwrap();
    assert_eq!(
        verify_tee_rpi_vrf_ed25519_v2(
            &sysvar_acct.as_account_info(),
            0,
            &tee_keys,
            3,
            &market_pk,
            1002,
            7,
            batch_payload,
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // 3-of-5 distinct TEE signatures at slot 1003 (lag = 3 <= 4) SUCCEEDS and mixes all 3 signatures!
    let sig_a = [0xAAu8; 64];
    let sig_b = [0x55u8; 64];
    let sig_c = [0x0Fu8; 64];
    let ed3_len = write_ed25519_ix_data(
        &[tee_keys[0], tee_keys[1], tee_keys[2]],
        &[sig_a, sig_b, sig_c],
        &vrf_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed3_len],
        sysvar_acct.data_mut(),
    )
    .unwrap();
    let (_pk, mixed, mask) = verify_tee_rpi_vrf_ed25519_v2(
        &sysvar_acct.as_account_info(),
        0,
        &tee_keys,
        3,
        &market_pk,
        1003,
        7,
        batch_payload,
    )
    .unwrap();
    assert_eq!(mask, 0b00111);
    assert_eq!(mixed[0], 0xAA ^ 0x55 ^ 0x0F);

    // Tampered batch payload MUST fail sha256 commitment check!
    assert_eq!(
        verify_tee_rpi_vrf_ed25519_v2(
            &sysvar_acct.as_account_info(),
            0,
            &tee_keys,
            3,
            &market_pk,
            1003,
            7,
            b"tampered_batch_payload",
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );
    // Slot lag > 4 (slot 1005) MUST fail!
    assert_eq!(
        verify_tee_rpi_vrf_ed25519_v2(
            &sysvar_acct.as_account_info(),
            0,
            &tee_keys,
            3,
            &market_pk,
            1005,
            7,
            batch_payload,
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );
}

#[test]
fn test_phase1_and_2_program_hypersimplex_close_rent_and_withdrawable_vault_lp() {
    let admin_pk = [1u8; 32];
    let trader_pk = [2u8; 32];
    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (tl_pk, tl_bump) = derive_pda(&[SEED_GOV_TIMELOCK], &ID).unwrap();
    let (admin_m_pk, admin_m_bump) =
        derive_pda(&[SEED_MARGIN, &admin_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (trader_m_pk, trader_m_bump) =
        derive_pda(&[SEED_MARGIN, &trader_pk, &0u16.to_le_bytes()], &ID).unwrap();

    let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 10_000_000, 0);
    let trader_acct = SvmTestAccount::new(trader_pk, [0u8; 32], true, true, 10_000_000, 0);
    let mut recipient_acct = SvmTestAccount::new([99u8; 32], [0u8; 32], false, true, 1_000, 0);
    let global_acct =
        SvmTestAccount::new(global_pk, ID, false, true, 5_000_000, GLOBAL_CONFIG_SIZE);
    let tl_acct = SvmTestAccount::new(tl_pk, ID, false, true, 2_000_000, GOVERNANCE_TIMELOCK_SIZE);
    let admin_m_acct =
        SvmTestAccount::new(admin_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let trader_m_acct =
        SvmTestAccount::new(trader_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let sys_prog = SvmTestAccount::new([0u8; 32], [0u8; 32], false, false, 1, 0);

    // InitGlobalConfig (0x00)
    let mut ix_buf = [0u8; 2048];
    let n = encode_instruction_with_opcode(
        InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: [4u8; 32],
            jitosol_mint: [5u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: [7u8; 32],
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
    // Seed timestamp and margin accounts
    let now_ts = 1_750_000_000i64;
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = now_ts;
    {
        let am = admin_m_acct.write_pod_mut::<MarginAccount>();
        am.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
        am.owner = admin_pk;
        am.bump = admin_m_bump;
        am.usdc_balance_micro = 500_000_000_000;
    }
    {
        let tm = trader_m_acct.write_pod_mut::<MarginAccount>();
        tm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
        tm.owner = trader_pk;
        tm.bump = trader_m_bump;
        tm.usdc_balance_micro = 100_000_000_000;
    }

    // 1. P0-3: Withdrawable Safety Vault LP (`0x05` + `VaultWithdrawExt`) + `0x09 CloseLpPosition`
    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (lp_pos_pk, _) = derive_pda(&[SEED_LP_POS, &mlp_pk, &trader_pk], &ID).unwrap();
    let mlp_acct = SvmTestAccount::new(mlp_pk, ID, false, true, 3_000_000, LIQUIDITY_VAULT_SIZE);
    let lp_pos_acct = SvmTestAccount::new(lp_pos_pk, ID, false, true, 1_500_000, LP_POSITION_SIZE);

    let v_args = InitOrFundVaultArgs {
        vault_kind: VAULT_KIND_BACKSTOP_MLP,
        bump: mlp_bump,
        market_id: 0,
        max_single_market_cap_bps: 200,
        max_group_cap_bps: 600,
        max_utilization_bps: 8_000,
        cooldown_seconds: 1,
        deposit_amount_micro_usdc: 25_000_000_000,
    };
    let n_v = encode_instruction_with_opcode(
        InstructionOpcode::InitOrFundLiquidityVault,
        &v_args,
        &mut ix_buf,
    )
    .unwrap();
    let dep_ext = VaultWithdrawExt {
        is_withdraw: 0,
        _pad: [0; 7],
    };
    unsafe {
        core::ptr::copy_nonoverlapping(
            &dep_ext as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_v),
            8,
        );
    }
    // BUG-17 regression: Non-admin MUST NOT be able to initialize a fresh LiquidityVault via 0x05+Ext!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                global_acct.as_account_info(),
                mlp_acct.as_account_info(),
                trader_m_acct.as_account_info(),
                lp_pos_acct.as_account_info(),
            ],
            &ix_buf[..n_v + 8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Admin initializes empty BackstopMlpVault first (`deposit = 0`), then any LP can deposit/withdraw!
    let mut init_v_args = v_args;
    init_v_args.deposit_amount_micro_usdc = 0;
    let n_vi = encode_instruction_with_opcode(
        InstructionOpcode::InitOrFundLiquidityVault,
        &init_v_args,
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

    // Now trader deposits 25,000 USDC via `0x05 + VaultWithdrawExt` and receives NAV shares
    let n_v = encode_instruction_with_opcode(
        InstructionOpcode::InitOrFundLiquidityVault,
        &v_args,
        &mut ix_buf,
    )
    .unwrap();
    unsafe {
        core::ptr::copy_nonoverlapping(
            &dep_ext as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_v),
            8,
        );
    }
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            global_acct.as_account_info(),
            mlp_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            lp_pos_acct.as_account_info(),
        ],
        &ix_buf[..n_v + 8],
    )
    .unwrap();
    assert_eq!(
        mlp_acct
            .read_pod::<LiquidityVault>()
            .total_equity_micro_usdc,
        25_000_000_000
    );
    assert_eq!(
        lp_pos_acct.read_pod::<LpPosition>().lp_shares,
        25_000_000_000
    );

    // Advance timestamp past cooldown & withdraw 100% of LP shares!
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = now_ts + 10_000;
    let wd_ext = VaultWithdrawExt {
        is_withdraw: 1,
        _pad: [0; 7],
    };
    unsafe {
        core::ptr::copy_nonoverlapping(
            &wd_ext as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_v),
            8,
        );
    }
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            global_acct.as_account_info(),
            mlp_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            lp_pos_acct.as_account_info(),
        ],
        &ix_buf[..n_v + 8],
    )
    .unwrap();
    assert_eq!(lp_pos_acct.read_pod::<LpPosition>().lp_shares, 0);
    assert_eq!(
        trader_m_acct.read_pod::<MarginAccount>().usdc_balance_micro,
        100_000_000_000
    );

    // Close drained `LpPosition` via `0x09 CloseAccountRent` and verify full SOL rent recovery!
    let n_cl_lp = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_LP_POSITION,
            outcome_idx: 0,
            market_id: 0,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            recipient_acct.as_account_info(),
            lp_pos_acct.as_account_info(),
        ],
        &ix_buf[..n_cl_lp],
    )
    .unwrap();
    assert_eq!(recipient_acct.lamports(), 1_501_000);
    assert_eq!(lp_pos_acct.lamports(), 0);

    // 2. Phase 1: Full 36-outcome Hyper-Simplex E2E via program opcodes 0x06 -> 0x48 -> 0x08 -> 0x49 -> 0x34 -> 0x04 -> 0x09
    let event_id = 3600u32;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &event_id.to_le_bytes()], &ID).unwrap();
    let (admin_hp_pk, admin_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &admin_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (trader_hp_pk, trader_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &trader_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();

    let hm_acct = SvmTestAccount::new(
        hm_pk,
        ID,
        false,
        true,
        29_400_000,
        HYPER_SIMPLEX_MARKET_SIZE,
    );
    let admin_hp_acct = SvmTestAccount::new(
        admin_hp_pk,
        ID,
        false,
        true,
        8_900_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let trader_hp_acct = SvmTestAccount::new(
        trader_hp_pk,
        ID,
        false,
        true,
        8_900_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );

    let n_out = 36usize;
    let b_micro = 2_000_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(n_out, (b_micro as i128) << 64).unwrap();
    let expiry_ts = now_ts + 20_000;
    let init_h_args = InitHyperSimplexArgs {
        event_id,
        pyth_lazer_feed_id: 6,
        n_outcomes: 36,
        resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
        risk_group_id: 0,
        bump: hm_bump,
        taker_fee_bps: 10,
        lp_fee_share_bps: 7_000,
        expiry_ts_s: expiry_ts,
        initial_b_micro: b_micro,
        initial_subsidy_micro: min_sub + 1_000_000,
        creator_bond_micro: 0,
        creator_subaccount_id: 0,
        flags: 0,
        _pad: [0; 5],
        resolution_spec_hash: [0xCD; 32],
    };
    let n_ih = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &init_h_args,
        &mut ix_buf,
    )
    .unwrap();
    let mut off = n_ih;
    for i in 0..n_out {
        let lo = if i == 0 {
            0u64
        } else {
            (i as u64) * 10_000_000
        };
        let hi = if i == n_out - 1 {
            u64::MAX
        } else {
            ((i + 1) as u64) * 10_000_000
        };
        ix_buf[off..off + 8].copy_from_slice(&lo.to_le_bytes());
        ix_buf[off + 8..off + 16].copy_from_slice(&hi.to_le_bytes());
        off += 16;
    }
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            admin_m_acct.as_account_info(),
            admin_hp_acct.as_account_info(),
        ],
        &ix_buf[..off],
    )
    .unwrap();

    // Trader buys YES_20 via 0x48
    let n_tr = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteHyperSimplexTrade,
        &HyperSimplexTradeArgs {
            outcome_idx: 20,
            side: 1,
            is_no: 0,
            pos_bump: trader_hp_bump,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 200_000_000,
            limit_usdc_micro: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            trader_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_tr],
    )
    .unwrap();

    // Settle via official Mainnet Pyth Lazer payload (SOL = $205.50 -> bucket 20!) in 1 tx!
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = expiry_ts + 5;
    let trusted_signer = [0x42u8; 32];
    let official_storage = SvmTestAccount::new(
        PYTH_LAZER_STORAGE_ID,
        PYTH_LAZER_PROGRAM_ID,
        false,
        false,
        1,
        381,
    );
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    official_storage.data_mut()[slot0 - 1] = 1;
    official_storage.data_mut()[slot0..slot0 + 32].copy_from_slice(&trusted_signer);
    official_storage.data_mut()[slot0 + 32..slot0 + 40]
        .copy_from_slice(&(expiry_ts + 3_600).to_le_bytes());
    let lazer_msg = build_official_lazer_payload(
        (expiry_ts as u64) * 1_000_000,
        6,
        20_550_000_000,
        -8,
        5_000_000,
    );
    let mut ed_buf = [0u8; 512];
    let ed_len = write_ed25519_ix_data(
        &[trusted_signer],
        &[[0x77u8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    let sysvar_acct = SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 512);
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len],
        sysvar_acct.data_mut(),
    )
    .unwrap();

    let n_res = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_PYTH_RANGE,
            outcome_idx: 0,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0u8; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            sysvar_acct.as_account_info(),
            official_storage.as_account_info(),
        ],
        &ix_buf[..n_res],
    )
    .unwrap();
    assert_eq!(hm_acct.read_pod::<HyperSimplexMarket>().winner_idx, 20);

    // Redeem trader, withdraw admin LP, sweep fees, and reclaim 100% of rent via 0x09 CloseAccountRent!
    let n_red = encode_instruction_with_opcode(
        InstructionOpcode::RedeemHyperSimplexPosition,
        &RedeemHyperSimplexArgs {
            event_id,
            subaccount_id: 0,
            _pad: [0; 2],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            hm_acct.as_account_info(),
            trader_m_acct.as_account_info(),
            trader_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_red],
    )
    .unwrap();

    let admin_lp_shares = admin_hp_acct.read_pod::<HyperSimplexPosition>().lp_shares;
    let n_lpw = encode_instruction_with_opcode(
        InstructionOpcode::ManageHyperSimplexLiquidity,
        &HyperSimplexLpArgs {
            is_deposit: 0,
            pos_bump: admin_hp_bump,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: admin_lp_shares,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            admin_m_acct.as_account_info(),
            admin_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_lpw],
    )
    .unwrap();

    let n_sw = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: tl_bump,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            tl_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n_sw],
    )
    .unwrap();

    // Close trader_hp, admin_hp, and hm -> reclaim all 47.2M lamports back to recipient!
    let pre_recip = recipient_acct.lamports();
    for (signer, target, kind) in [
        (&trader_acct, &trader_hp_acct, CLOSE_TARGET_HYPER_POSITION),
        (&admin_acct, &admin_hp_acct, CLOSE_TARGET_HYPER_POSITION),
        (&admin_acct, &hm_acct, CLOSE_TARGET_HYPER_MARKET),
    ] {
        let n_cl = encode_instruction_with_opcode(
            InstructionOpcode::CloseAccountRent,
            &CloseAccountArgs {
                target_kind: kind,
                outcome_idx: 0,
                market_id: 0,
                event_id,
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                signer.as_account_info(),
                recipient_acct.as_account_info(),
                target.as_account_info(),
            ],
            &ix_buf[..n_cl],
        )
        .unwrap();
    }
    assert_eq!(
        recipient_acct.lamports() - pre_recip,
        8_900_000 + 8_900_000 + 29_400_000
    );
    assert_eq!(hm_acct.lamports(), 0);
    let _ = &mut recipient_acct;
}

#[test]
fn test_deep_audit_adversarial_security_regressions() {
    let admin_pk = [0x01u8; 32];
    let trader_a_pk = [0x02u8; 32];
    let trader_b_pk = [0x03u8; 32];
    let attacker_pk = [0x04u8; 32];
    let tee_keys = [
        [0x11u8; 32],
        [0x22u8; 32],
        [0x33u8; 32],
        [0x44u8; 32],
        [0x55u8; 32],
    ];

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (tl_pk, tl_bump) = derive_pda(&[SEED_GOV_TIMELOCK], &ID).unwrap();
    let (admin_m_pk, admin_m_bump) =
        derive_pda(&[SEED_MARGIN, &admin_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (ta_m_pk, ta_m_bump) =
        derive_pda(&[SEED_MARGIN, &trader_a_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (tb_m_pk, tb_m_bump) =
        derive_pda(&[SEED_MARGIN, &trader_b_pk, &0u16.to_le_bytes()], &ID).unwrap();
    let (att_m_pk, att_m_bump) =
        derive_pda(&[SEED_MARGIN, &attacker_pk, &0u16.to_le_bytes()], &ID).unwrap();

    let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 10_000_000, 0);
    let ta_acct = SvmTestAccount::new(trader_a_pk, [0u8; 32], true, true, 10_000_000, 0);
    let tb_acct = SvmTestAccount::new(trader_b_pk, [0u8; 32], true, true, 10_000_000, 0);
    let att_acct = SvmTestAccount::new(attacker_pk, [0u8; 32], true, true, 10_000_000, 0);
    let recip_acct = SvmTestAccount::new([0xEEu8; 32], [0u8; 32], false, true, 1_000, 0);
    let global_acct =
        SvmTestAccount::new(global_pk, ID, false, true, 5_000_000, GLOBAL_CONFIG_SIZE);
    let tl_acct = SvmTestAccount::new(tl_pk, ID, false, true, 2_000_000, GOVERNANCE_TIMELOCK_SIZE);
    let admin_m_acct =
        SvmTestAccount::new(admin_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let ta_m_acct = SvmTestAccount::new(ta_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let tb_m_acct = SvmTestAccount::new(tb_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let att_m_acct = SvmTestAccount::new(att_m_pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let sys_prog = SvmTestAccount::new([0u8; 32], [0u8; 32], false, false, 1, 0);

    let mut ix_buf = [0u8; 2048];
    let n = encode_instruction_with_opcode(
        InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: [4u8; 32],
            jitosol_mint: [5u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: [7u8; 32],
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
    let now_ts = 1_760_000_000i64;
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.last_oracle_sync_ts_s = now_ts;
        g.tee_enclave_signers = tee_keys;
    }
    for (acct, pk, bump, bal) in [
        (&admin_m_acct, admin_pk, admin_m_bump, 500_000_000_000i64),
        (&ta_m_acct, trader_a_pk, ta_m_bump, 200_000_000_000i64),
        (&tb_m_acct, trader_b_pk, tb_m_bump, 200_000_000_000i64),
        (&att_m_acct, attacker_pk, att_m_bump, 200_000_000_000i64),
    ] {
        let m = acct.write_pod_mut::<MarginAccount>();
        m.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
        m.owner = pk;
        m.bump = bump;
        m.usdc_balance_micro = bal;
    }

    // 1. Create a 10-outcome DCR HyperSimplexMarket WITH creator_bond_micro = $100 (BUG-03, BUG-04, BUG-10, BUG-13)
    let event_id = 777u32;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &event_id.to_le_bytes()], &ID).unwrap();
    let (admin_hp_pk, _admin_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &admin_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (ta_hp_pk, ta_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &trader_a_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (tb_hp_pk, tb_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &trader_b_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (att_hp_pk, att_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &attacker_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();

    let hm_acct = SvmTestAccount::new(
        hm_pk,
        ID,
        false,
        true,
        29_400_000,
        HYPER_SIMPLEX_MARKET_SIZE,
    );
    let admin_hp_acct = SvmTestAccount::new(
        admin_hp_pk,
        ID,
        false,
        true,
        8_900_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let ta_hp_acct = SvmTestAccount::new(
        ta_hp_pk,
        ID,
        false,
        true,
        8_900_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let tb_hp_acct = SvmTestAccount::new(
        tb_hp_pk,
        ID,
        false,
        true,
        8_900_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let att_hp_acct = SvmTestAccount::new(
        att_hp_pk,
        ID,
        false,
        true,
        8_900_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );

    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(10, (b_micro as i128) << 64).unwrap();
    let expiry_ts = now_ts + 20_000;
    let n_ih = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 10,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 100, // 1% fee so LP & creator fees are large and obvious
            lp_fee_share_bps: 7_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 5_000_000,
            creator_bond_micro: 100_000_000, // $100 creator bond!
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0xAB; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            admin_m_acct.as_account_info(),
            admin_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_ih],
    )
    .unwrap();

    // 2. BUG-02: Leveraged perp holder CANNOT siphon margin USDC via 0x48!
    {
        let am = att_m_acct.write_pod_mut::<MarginAccount>();
        am.perp_positions[0].is_active = 1;
        am.perp_positions[0].base_lots = 10;
        am.sync_active_masks();
    }
    let n_siphon = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteHyperSimplexTrade,
        &HyperSimplexTradeArgs {
            outcome_idx: 2,
            side: 1,
            is_no: 0,
            pos_bump: att_hp_bump,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 10_000_000,
            limit_usdc_micro: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                att_acct.as_account_info(),
                global_acct.as_account_info(),
                hm_acct.as_account_info(),
                att_m_acct.as_account_info(),
                att_hp_acct.as_account_info(),
            ],
            &ix_buf[..n_siphon],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InsufficientMargin as u32),
        "BUG-02: Leveraged perp account MUST NOT be allowed to siphon USDC into HyperSimplex!"
    );
    // Clear perp exposure on attacker so we can test LP fee sandwich attack next
    {
        let am = att_m_acct.write_pod_mut::<MarginAccount>();
        am.perp_positions[0].is_active = 0;
        am.perp_positions[0].base_lots = 0;
        am.sync_active_masks();
    }

    // 3. Traders A & B buy YES_2 generating substantial LP fees & creator fees
    for (signer, m_acct, hp_acct, hp_bump) in [
        (&ta_acct, &ta_m_acct, &ta_hp_acct, ta_hp_bump),
        (&tb_acct, &tb_m_acct, &tb_hp_acct, tb_hp_bump),
    ] {
        let n_t = encode_instruction_with_opcode(
            InstructionOpcode::ExecuteHyperSimplexTrade,
            &HyperSimplexTradeArgs {
                outcome_idx: 2,
                side: 1,
                is_no: 0,
                pos_bump: hp_bump,
                subaccount_id: 0,
                max_slippage_bps: 0,
                qty_micro: 200_000_000,
                limit_usdc_micro: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                signer.as_account_info(),
                global_acct.as_account_info(),
                hm_acct.as_account_info(),
                m_acct.as_account_info(),
                hp_acct.as_account_info(),
            ],
            &ix_buf[..n_t],
        )
        .unwrap();
    }
    let lp_fees_before_sandwich = hm_acct.read_pod::<HyperSimplexMarket>().lp_fee_micro_usdc;
    let creator_fees_accrued = hm_acct
        .read_pod::<HyperSimplexMarket>()
        .creator_fee_micro_usdc;
    assert!(
        lp_fees_before_sandwich > 100_000,
        "LP fees must have accrued"
    );
    assert!(creator_fees_accrued > 0, "Creator fees must have accrued");

    // 4. BUG-03: Attacker attempts 10x LP deposit + immediate LP withdraw sandwich to steal LP fees!
    let existing_shares = hm_acct.read_pod::<HyperSimplexMarket>().total_lp_shares;
    let attack_shares = existing_shares * 5;
    let n_lp_dep = encode_instruction_with_opcode(
        InstructionOpcode::ManageHyperSimplexLiquidity,
        &HyperSimplexLpArgs {
            is_deposit: 1,
            pos_bump: att_hp_bump,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: attack_shares,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            att_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            att_m_acct.as_account_info(),
            att_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_lp_dep],
    )
    .unwrap();
    let n_lp_wd = encode_instruction_with_opcode(
        InstructionOpcode::ManageHyperSimplexLiquidity,
        &HyperSimplexLpArgs {
            is_deposit: 0,
            pos_bump: att_hp_bump,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: attack_shares,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            att_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            att_m_acct.as_account_info(),
            att_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_lp_wd],
    )
    .unwrap();
    let lp_fees_after_sandwich = hm_acct.read_pod::<HyperSimplexMarket>().lp_fee_micro_usdc;
    assert_eq!(
        lp_fees_after_sandwich, lp_fees_before_sandwich,
        "BUG-03: Sandwich LP deposit+withdraw MUST steal 0 micro-USDC of existing LP fees!"
    );

    // 5. BUG-05 + BUG-11: Promote outcome 2 to CompactBinarySlab; verify victim taker_pos theft is BLOCKED
    //    and multi-maker out-of-order FOK succeeds!
    let (promo_pk, promo_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &event_id.to_le_bytes(), &[2u8]], &ID).unwrap();
    let promo_acct = SvmTestAccount::new(promo_pk, ID, false, true, 65_000_000, COMPACT_SLAB_SIZE);
    let n_pr = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: 0,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: 0,
            slab_bump: promo_bump,
            outcome_idx: 2,
            hyper_event_id: event_id,
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 5_000,
            creator_subaccount_id: 0,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 0,
            upper_strike_micro_usdc: 0,
            bond_micro_usdc: 0,
            amm_initial_l_lots: 0,
            resolution_spec_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
        ],
        &ix_buf[..n_pr],
    )
    .unwrap();
    // Trader B posts Ask at 40c (5 lots), Trader A posts Ask at 41c (5 lots)
    for (signer, m_acct, hp_acct, cents) in [
        (&tb_acct, &tb_m_acct, &tb_hp_acct, 40u8),
        (&ta_acct, &ta_m_acct, &ta_hp_acct, 41u8),
    ] {
        let n_po = encode_instruction_with_opcode(
            InstructionOpcode::PlaceCompactSlabOrder,
            &PlaceCompactOrderArgs {
                side: 0,
                is_no: 0,
                price_cents: cents,
                flags: 0,
                qty_lots: 5,
                client_id: cents as u64,
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                signer.as_account_info(),
                global_acct.as_account_info(),
                hm_acct.as_account_info(),
                promo_acct.as_account_info(),
                m_acct.as_account_info(),
                hp_acct.as_account_info(),
            ],
            &ix_buf[..n_po],
        )
        .unwrap();
    }
    // BUG-05: Attacker passes Trader A's HyperSimplexPosition as `taker_pos` to steal shares -> MUST REVERT!
    let n_steal = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteCompactSlabTrade,
        &CompactSlabTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_cents: 45,
            tif: 0,
            max_lots: 1,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                att_acct.as_account_info(),
                global_acct.as_account_info(),
                hm_acct.as_account_info(),
                promo_acct.as_account_info(),
                att_m_acct.as_account_info(),
                ta_hp_acct.as_account_info(), // VICTIM's position PDA!
                tb_m_acct.as_account_info(),
                tb_hp_acct.as_account_info(),
            ],
            &ix_buf[..n_steal],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32),
        "BUG-05: Passing victim HyperSimplexPosition as taker_pos MUST fail!"
    );
    // BUG-11: Multi-maker FOK across 2 makers passed OUT-OF-ORDER ([Trader A @ 41c, Trader B @ 40c]) MUST SUCCEED!
    let n_fok = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteCompactSlabTrade,
        &CompactSlabTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_cents: 42,
            tif: TIF_FILL_OR_KILL,
            max_lots: 10,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            att_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
            att_m_acct.as_account_info(),
            att_hp_acct.as_account_info(),
            ta_m_acct.as_account_info(),
            ta_hp_acct.as_account_info(),
            tb_m_acct.as_account_info(),
            tb_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_fok],
    )
    .unwrap();
    assert_eq!(
        promo_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .active_order_count,
        0
    );

    // 6. BUG-13: TEE DCR attestation binds exact outcome_code & domain tag (`0x8000 | k` for elimination, `k` for winner)!
    let ev_hash = [0x99u8; 32];
    let make_dcr_sysvar = |outcome_code: u16| -> SvmTestAccount {
        let mut msg = [0u8; 122];
        msg[0..16].copy_from_slice(b"MERIDIAN_DCR_V1\0");
        msg[16..48].copy_from_slice(&hm_pk);
        msg[48..80].copy_from_slice(&[0xAB; 32]);
        msg[80..112].copy_from_slice(&ev_hash);
        msg[112..120].copy_from_slice(&(now_ts + 10).to_le_bytes());
        msg[120..122].copy_from_slice(&outcome_code.to_le_bytes());
        let mut ed_buf = [0u8; 1024];
        let ed_len = write_ed25519_ix_data(
            &[tee_keys[0], tee_keys[1], tee_keys[2]],
            &[[0xA1; 64], [0xB2; 64], [0xC3; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_buf,
        )
        .unwrap();
        let sv = SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 1024);
        let _ =
            write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed_buf[..ed_len], sv.data_mut())
                .unwrap();
        sv
    };
    // Attestation for eliminating outcome 5 (`0x8000 | 5`) MUST NOT work as winner proposal for outcome 5!
    let elim5_sv = make_dcr_sysvar(0x8000 | 5);
    let n_bad_prop = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_PROPOSE,
            outcome_idx: 5,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: ev_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                ta_acct.as_account_info(),
                global_acct.as_account_info(),
                hm_acct.as_account_info(),
                elim5_sv.as_account_info(),
                ta_m_acct.as_account_info(),
            ],
            &ix_buf[..n_bad_prop],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32),
        "BUG-13: Elimination TEE attestation MUST NOT be replayable as winner proposal!"
    );
    // Exact elimination attestation for outcome 5 SUCCEEDS!
    let n_elim5 = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
            outcome_idx: 5,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: ev_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            ta_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            elim5_sv.as_account_info(),
        ],
        &ix_buf[..n_elim5],
    )
    .unwrap();
    // Attestation for winner 2 MUST NOT allow proposing winner 3!
    let win2_sv = make_dcr_sysvar(2);
    let n_sub_win = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_PROPOSE,
            outcome_idx: 3, // spoofed!
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: ev_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                ta_acct.as_account_info(),
                global_acct.as_account_info(),
                hm_acct.as_account_info(),
                win2_sv.as_account_info(),
                ta_m_acct.as_account_info(),
            ],
            &ix_buf[..n_sub_win],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32),
        "BUG-13: Outcome substitution MUST fail!"
    );

    // 7. BUG-18: Dollar float scale (`0x04 Action 8`) has exact 1x accounting (NO 100x inflation!)
    let n_ds = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_ENABLE_DOLLAR_SCALE,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: tl_bump,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            tl_acct.as_account_info(),
        ],
        &ix_buf[..n_ds],
    )
    .unwrap();
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        assert!(g.is_dollar_float_scale());
        g.add_protocol_usdc_float_micro(1_000_000_000); // $1,000
        assert_eq!(g.protocol_usdc_float_micro(), 1_000_000_000); // exact $1,000, NOT $100,000!
                                                                  // Reconcile $500 debt (50_000 cents) -> must become 500 dollars (NOT 50_000 dollars!)
        g.reconcile_borrowed_usdc_cents(0, 50_000, true).unwrap();
        assert_eq!(g.total_borrowed_usdc_micro(), 500_000_000);
        g.reconcile_borrowed_usdc_cents(50_000, 0, false).unwrap();
        assert_eq!(g.total_borrowed_usdc_micro(), 0);
    }

    // 8. BUG-10 & BUG-23: Standalone 1-tx CompactBinarySlab (`0x07`) -> creator bond reclaim (`0x47:2`) -> close (`0x09`),
    //    AND stranger cannot steal rent or close live compact slab with mismatched market!
    let mkt_id = 42u16;
    let (sm_pk, sm_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (cs_pk, cs_bump) = derive_pda(&[SEED_COMPACT_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
    let sm_acct = SvmTestAccount::new(sm_pk, ID, false, true, 7_500_000, MARKET_STATE_SIZE);
    let cs_acct = SvmTestAccount::new(cs_pk, ID, false, true, 65_000_000, COMPACT_SLAB_SIZE);
    let n_cb = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: mkt_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            market_bump: sm_bump,
            slab_bump: cs_bump,
            outcome_idx: 0,
            hyper_event_id: 0,
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 5_000,
            creator_subaccount_id: 0,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 200_000_000,
            upper_strike_micro_usdc: 0,
            bond_micro_usdc: 25_000_000,
            amm_initial_l_lots: 0,
            resolution_spec_hash: [0x55; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            admin_m_acct.as_account_info(),
        ],
        &ix_buf[..n_cb],
    )
    .unwrap();
    // BUG-10: Stranger trying to close active empty promoted CompactBinarySlab fails!
    let n_bad_cl = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_COMPACT_SLAB,
            outcome_idx: 2,
            market_id: 0,
            event_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                att_acct.as_account_info(),
                recip_acct.as_account_info(),
                promo_acct.as_account_info(),
                hm_acct.as_account_info(),
            ],
            &ix_buf[..n_bad_cl],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // BUG-23: Reclaim creator bond on standalone CompactBinarySlab via 0x47 Action 2 (empty abort) SUCCEEDS!
    let pre_admin_usdc = admin_m_acct.read_pod::<MarginAccount>().usdc_balance_micro;
    let n_rec = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_RECLAIM_BOND,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            admin_m_acct.as_account_info(),
        ],
        &ix_buf[..n_rec],
    )
    .unwrap();
    assert_eq!(
        admin_m_acct.read_pod::<MarginAccount>().usdc_balance_micro - pre_admin_usdc,
        25_000_000,
        "BUG-23: Standalone CompactBinarySlab creator bond reclaim via 0x47 MUST refund $25!"
    );
    assert_eq!(
        cs_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .micro_bond_micro_usdc(),
        0
    );

    // 9. BUG-04 & BUG-10: Finalize DCR HyperSimplexMarket (winner = 2), verify creator claims BOTH
    //    $100 creator_bond_micro_usdc + accrued creator_fee_micro_usdc via 0x49, and stranger cannot close hm_acct!
    let n_prop_w2 = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_PROPOSE,
            outcome_idx: 2,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: ev_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            ta_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            win2_sv.as_account_info(),
            ta_m_acct.as_account_info(),
        ],
        &ix_buf[..n_prop_w2],
    )
    .unwrap();
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = now_ts + 10_000;
    let n_fin = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: meridian_core::payloads::HYPER_RESOLVE_DCR_FINALIZE,
            outcome_idx: 2,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            ta_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            ta_m_acct.as_account_info(),
        ],
        &ix_buf[..n_fin],
    )
    .unwrap();
    assert_eq!(hm_acct.read_pod::<HyperSimplexMarket>().winner_idx, 2);

    // Creator claims creator_bond ($100) + creator_fee via 0x49 RedeemHyperSimplexPosition!
    let pre_creator_bal = admin_m_acct.read_pod::<MarginAccount>().usdc_balance_micro;
    let expected_claim = hm_acct
        .read_pod::<HyperSimplexMarket>()
        .creator_bond_micro_usdc
        + hm_acct
            .read_pod::<HyperSimplexMarket>()
            .creator_fee_micro_usdc;
    assert!(expected_claim > 100_000_000);
    let n_cr_red = encode_instruction_with_opcode(
        InstructionOpcode::RedeemHyperSimplexPosition,
        &RedeemHyperSimplexArgs {
            event_id,
            subaccount_id: 0,
            _pad: [0; 2],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            hm_acct.as_account_info(),
            admin_m_acct.as_account_info(),
            admin_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_cr_red],
    )
    .unwrap();
    assert_eq!(
        admin_m_acct.read_pod::<MarginAccount>().usdc_balance_micro - pre_creator_bal,
        expected_claim as i64,
        "BUG-04: Creator MUST recover creator_bond + creator_fee post-resolution!"
    );
    assert_eq!(
        hm_acct
            .read_pod::<HyperSimplexMarket>()
            .creator_bond_micro_usdc,
        0
    );
    assert_eq!(
        hm_acct
            .read_pod::<HyperSimplexMarket>()
            .creator_fee_micro_usdc,
        0
    );

    // Redeem all winners, withdraw creator LP, sweep protocol fees
    for (signer, m_acct, hp_acct) in [
        (&ta_acct, &ta_m_acct, &ta_hp_acct),
        (&tb_acct, &tb_m_acct, &tb_hp_acct),
        (&att_acct, &att_m_acct, &att_hp_acct),
    ] {
        process_instruction(
            &ID,
            &[
                signer.as_account_info(),
                hm_acct.as_account_info(),
                m_acct.as_account_info(),
                hp_acct.as_account_info(),
            ],
            &ix_buf[..n_cr_red],
        )
        .unwrap();
    }
    let rem_lp = admin_hp_acct.read_pod::<HyperSimplexPosition>().lp_shares;
    let n_lpw_all = encode_instruction_with_opcode(
        InstructionOpcode::ManageHyperSimplexLiquidity,
        &HyperSimplexLpArgs {
            is_deposit: 0,
            pos_bump: _admin_hp_bump,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: rem_lp,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            hm_acct.as_account_info(),
            admin_m_acct.as_account_info(),
            admin_hp_acct.as_account_info(),
        ],
        &ix_buf[..n_lpw_all],
    )
    .unwrap();
    let n_sw_all = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: tl_bump,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            tl_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n_sw_all],
    )
    .unwrap();

    // BUG-10: Stranger trying to close drained HyperSimplexMarket and steal creator's 0.0294 SOL rent MUST FAIL!
    let n_cl_hm = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_HYPER_MARKET,
            outcome_idx: 0,
            market_id: 0,
            event_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                att_acct.as_account_info(),
                recip_acct.as_account_info(),
                hm_acct.as_account_info()
            ],
            &ix_buf[..n_cl_hm],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32),
        "BUG-10: Stranger MUST NOT be able to steal creator's HyperSimplexMarket rent!"
    );
    // Round-2: Closing HyperSimplexMarket BEFORE closing its promoted CompactBinarySlab MUST FAIL (prevents burning promoter rent!)
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                recip_acct.as_account_info(),
                hm_acct.as_account_info()
            ],
            &ix_buf[..n_cl_hm],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MarketNotActive as u32),
    );
    // Close promoted CompactBinarySlab FIRST (clears `hm.promoted_clob_mask`), reclaiming 100% of its rent!
    let n_cl_promo = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_COMPACT_SLAB,
            outcome_idx: 2,
            market_id: 0,
            event_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            recip_acct.as_account_info(),
            promo_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n_cl_promo],
    )
    .unwrap();
    assert_eq!(promo_acct.lamports(), 0);
    // Now Creator closes drained HyperSimplexMarket cleanly and recovers 100% of rent!
    let n_cl_hm2 = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_HYPER_MARKET,
            outcome_idx: 0,
            market_id: 0,
            event_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            recip_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n_cl_hm2],
    )
    .unwrap();
    assert_eq!(hm_acct.lamports(), 0);
}

#[cfg(feature = "mollusk-bench")]
#[test]
fn mollusk_bench_sbf_0x48_execute_hypersimplex_trade_n36_and_n64() {
    use meridian_core::payloads::{CollateralArgs, ASSET_USDC};
    use meridian_svm::cpi::{SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID};
    use mollusk_svm::Mollusk;
    use solana_account::Account;
    use solana_instruction::{AccountMeta, Instruction};
    use solana_pubkey_v4::Pubkey as SbfPubkey;
    use std::collections::BTreeMap;

    let candidate_paths = [
        std::env::var("SBF_OUT_DIR")
            .ok()
            .map(|d| std::path::PathBuf::from(d).join("meridian_program.so")),
        Some(
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../target/deploy/meridian_program.so"),
        ),
        Some(std::path::PathBuf::from(
            "target/deploy/meridian_program.so",
        )),
        Some(std::path::PathBuf::from(
            "target/deploy/meridian_program.so",
        )),
        Some(std::path::PathBuf::from(
            "target/deploy/meridian_program.so",
        )),
    ];
    let so_path = candidate_paths
        .into_iter()
        .flatten()
        .find(|p| p.exists())
        .expect("compiled meridian_program.so SBF binary MUST exist for mollusk-bench");
    let elf_bytes = std::fs::read(&so_path).expect("failed to read meridian_program.so");
    assert!(
        elf_bytes.starts_with(b"\x7fELF"),
        "invalid SBF ELF header in {}",
        so_path.display()
    );

    let to_pk = |raw: [u8; 32]| SbfPubkey::new_from_array(raw);
    let prog_id = to_pk(ID);
    let sys_id = solana_sdk_ids::system_program::id();
    let tok_id = mollusk_svm_programs_token::token::ID;

    let mut mollusk = Mollusk::default();
    mollusk.add_program_with_loader_and_elf(
        &prog_id,
        &mollusk_svm::program::loader_keys::LOADER_V3,
        &elf_bytes,
    );
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    let now_ts = 1_750_000_050i64;
    mollusk.sysvars.clock.unix_timestamp = now_ts;
    mollusk.sysvars.clock.slot = 100;

    let admin_raw = [1u8; 32];
    let trader_raw = [2u8; 32];
    let usdc_mint_raw = [4u8; 32];
    let jitosol_mint_raw = [5u8; 32];
    let jito_pool_raw = [6u8; 32];
    let ins_vault_raw = [17u8; 32];
    let admin_usdc_raw = [18u8; 32];
    let trader_usdc_raw = [19u8; 32];

    let (global_raw, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (admin_m_raw, _) =
        derive_pda(&[SEED_MARGIN, &admin_raw, &0u16.to_le_bytes()], &ID).unwrap();
    let (trader_m_raw, _) =
        derive_pda(&[SEED_MARGIN, &trader_raw, &0u16.to_le_bytes()], &ID).unwrap();

    let make_spl_token_acct = |mint: [u8; 32], owner: [u8; 32], amount: u64| -> Account {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&owner);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1;
        Account {
            lamports: 2_039_280,
            data,
            owner: tok_id,
            executable: false,
            rent_epoch: 0,
        }
    };
    let make_prog_acct = |space: usize, lamports: u64| -> Account {
        Account {
            lamports,
            data: vec![0u8; space],
            owner: prog_id,
            executable: false,
            rent_epoch: 0,
        }
    };

    let mut store: BTreeMap<SbfPubkey, Account> = BTreeMap::new();
    let (sys_prog_pk, sys_prog_acct) = mollusk_svm::program::keyed_account_for_system_program();
    let (tok_prog_pk, tok_prog_acct) = mollusk_svm_programs_token::token::keyed_account();
    store.insert(sys_prog_pk, sys_prog_acct);
    store.insert(tok_prog_pk, tok_prog_acct);

    for raw in [admin_raw, trader_raw] {
        store.insert(
            to_pk(raw),
            Account {
                lamports: 50_000_000_000,
                data: vec![],
                owner: sys_id,
                executable: false,
                rent_epoch: 0,
            },
        );
    }
    store.insert(
        to_pk(global_raw),
        make_prog_acct(GLOBAL_CONFIG_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(admin_m_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(trader_m_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(ins_vault_raw),
        make_spl_token_acct(usdc_mint_raw, global_raw, 0),
    );
    store.insert(
        to_pk(admin_usdc_raw),
        make_spl_token_acct(usdc_mint_raw, admin_raw, 1_000_000_000_000),
    );
    store.insert(
        to_pk(trader_usdc_raw),
        make_spl_token_acct(usdc_mint_raw, trader_raw, 500_000_000_000),
    );

    let exec_ok = |mollusk: &Mollusk,
                   store: &mut BTreeMap<SbfPubkey, Account>,
                   label: &str,
                   metas: Vec<([u8; 32], bool, bool)>,
                   ix_bytes: &[u8]|
     -> u64 {
        let mut ix_metas = Vec::with_capacity(metas.len());
        let mut keyed_accts = Vec::with_capacity(metas.len());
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
            keyed_accts.push((pk, acc));
        }
        let ix = Instruction::new_with_bytes(prog_id, ix_bytes, ix_metas);
        let res = mollusk.process_instruction(&ix, &keyed_accts);
        assert!(
            res.program_result.is_ok(),
            "Mollusk SBF execution failed on {label}: {:?}",
            res.program_result
        );
        for (pk, acc) in res.resulting_accounts {
            store.insert(pk, acc);
        }
        res.compute_units_consumed
    };

    let mut ix_buf = [0u8; 2048];
    let n_00 = encode_instruction_with_opcode(
        InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_raw,
            jitosol_mint: jitosol_mint_raw,
            jito_stake_pool: jito_pool_raw,
            insurance_vault: ins_vault_raw,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [200_000_000, 95_000_000_000, 3_500_000_000],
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
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x00 InitGlobalConfig",
        vec![
            (admin_raw, true, true),
            (global_raw, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_00],
    );

    for (signer_raw, m_raw, ata_raw, amt, label) in [
        (
            admin_raw,
            admin_m_raw,
            admin_usdc_raw,
            500_000_000_000u64,
            "0x42 Deposit(Admin)",
        ),
        (
            trader_raw,
            trader_m_raw,
            trader_usdc_raw,
            100_000_000_000u64,
            "0x42 Deposit(Trader)",
        ),
    ] {
        let n_dep = encode_instruction_with_opcode(
            InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: amt,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            label,
            vec![
                (signer_raw, true, false),
                (global_raw, false, true),
                (m_raw, false, true),
                (ata_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_dep],
        );
    }

    let assert_conservation = |st: &BTreeMap<SbfPubkey, Account>,
                               hm_raw: [u8; 32],
                               admin_hp_raw: [u8; 32],
                               trader_hp_raw: [u8; 32],
                               n_out: usize,
                               expected_total_usdc: i128,
                               stage: &str| {
        let hm: &HyperSimplexMarket = bytemuck::from_bytes(&st[&to_pk(hm_raw)].data);
        let admin_hp: &HyperSimplexPosition = bytemuck::from_bytes(&st[&to_pk(admin_hp_raw)].data);
        let trader_hp: &HyperSimplexPosition =
            bytemuck::from_bytes(&st[&to_pk(trader_hp_raw)].data);
        let admin_m: &MarginAccount = bytemuck::from_bytes(&st[&to_pk(admin_m_raw)].data);
        let trader_m: &MarginAccount = bytemuck::from_bytes(&st[&to_pk(trader_m_raw)].data);

        for j in 0..n_out {
            let sum_yes_j = hm.pool_yes_micro[j]
                + admin_hp.yes_micro[j]
                + admin_hp.locked_yes_micro[j]
                + trader_hp.yes_micro[j]
                + trader_hp.locked_yes_micro[j];
            assert_eq!(
                sum_yes_j, hm.total_minted_micro_sets,
                "[{stage}] outcome {j} share conservation drift for N={n_out}"
            );
        }

        let total_usdc = (admin_m.usdc_balance_micro as i128)
            + (trader_m.usdc_balance_micro as i128)
            + (hm.net_vault_usdc_micro() as i128);
        assert_eq!(
            total_usdc, expected_total_usdc,
            "[{stage}] uUSDC conservation drift for N={n_out}: expected={expected_total_usdc}, actual={total_usdc}"
        );
    };

    let mut bench_results: Vec<(usize, u64, u64, u64)> = Vec::new();
    for (event_id, n_out, outcome_idx) in [(3600u32, 36usize, 20u8), (6400u32, 64usize, 42u8)] {
        let (hm_raw, hm_bump) =
            derive_pda(&[SEED_HYPER_MARKET, &event_id.to_le_bytes()], &ID).unwrap();
        let (admin_hp_raw, _) = derive_pda(
            &[
                SEED_HYPER_POS,
                &event_id.to_le_bytes(),
                &admin_raw,
                &0u16.to_le_bytes(),
            ],
            &ID,
        )
        .unwrap();
        let (trader_hp_raw, trader_hp_bump) = derive_pda(
            &[
                SEED_HYPER_POS,
                &event_id.to_le_bytes(),
                &trader_raw,
                &0u16.to_le_bytes(),
            ],
            &ID,
        )
        .unwrap();

        store.insert(
            to_pk(hm_raw),
            make_prog_acct(HYPER_SIMPLEX_MARKET_SIZE, 29_400_000),
        );
        store.insert(
            to_pk(admin_hp_raw),
            make_prog_acct(HYPER_SIMPLEX_POSITION_SIZE, 8_900_000),
        );
        store.insert(
            to_pk(trader_hp_raw),
            make_prog_acct(HYPER_SIMPLEX_POSITION_SIZE, 8_900_000),
        );

        let b_micro = 2_000_000_000u64;
        let min_sub = lmsr_min_subsidy_micro(n_out, (b_micro as i128) << 64).unwrap();
        let init_h_args = InitHyperSimplexArgs {
            event_id,
            pyth_lazer_feed_id: 6,
            n_outcomes: n_out as u8,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 10,
            lp_fee_share_bps: 7_000,
            expiry_ts_s: now_ts + 20_000,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0xCD; 32],
        };
        let n_ih = encode_instruction_with_opcode(
            InstructionOpcode::InitHyperSimplexMarket,
            &init_h_args,
            &mut ix_buf,
        )
        .unwrap();
        let mut off = n_ih;
        for i in 0..n_out {
            let lo = if i == 0 {
                0u64
            } else {
                (i as u64) * 10_000_000
            };
            let hi = if i == n_out - 1 {
                u64::MAX
            } else {
                ((i + 1) as u64) * 10_000_000
            };
            ix_buf[off..off + 8].copy_from_slice(&lo.to_le_bytes());
            ix_buf[off + 8..off + 16].copy_from_slice(&hi.to_le_bytes());
            off += 16;
        }
        let _ = exec_ok(
            &mollusk,
            &mut store,
            &format!("0x06 InitHyperSimplexMarket (N={n_out})"),
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (hm_raw, false, true),
                (admin_m_raw, false, true),
                (admin_hp_raw, false, true),
            ],
            &ix_buf[..off],
        );

        let expected_total_usdc = {
            let hm: &HyperSimplexMarket = bytemuck::from_bytes(&store[&to_pk(hm_raw)].data);
            let admin_m: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(admin_m_raw)].data);
            let trader_m: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(trader_m_raw)].data);
            (admin_m.usdc_balance_micro as i128)
                + (trader_m.usdc_balance_micro as i128)
                + (hm.net_vault_usdc_micro() as i128)
        };
        assert_conservation(
            &store,
            hm_raw,
            admin_hp_raw,
            trader_hp_raw,
            n_out,
            expected_total_usdc,
            "post-init",
        );

        // 1. 0x48 Buy YES (creates dominant favorite at `outcome_idx`)
        let n_buy_yes = encode_instruction_with_opcode(
            InstructionOpcode::ExecuteHyperSimplexTrade,
            &HyperSimplexTradeArgs {
                outcome_idx,
                side: 1,
                is_no: 0,
                pos_bump: trader_hp_bump,
                subaccount_id: 0,
                max_slippage_bps: 0,
                qty_micro: 200_000_000,
                limit_usdc_micro: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_buy_yes = exec_ok(
            &mollusk,
            &mut store,
            &format!("0x48 ExecuteHyperSimplexTrade Buy YES (N={n_out})"),
            vec![
                (trader_raw, true, false),
                (global_raw, false, true),
                (hm_raw, false, true),
                (trader_m_raw, false, true),
                (trader_hp_raw, false, true),
            ],
            &ix_buf[..n_buy_yes],
        );
        assert_conservation(
            &store,
            hm_raw,
            admin_hp_raw,
            trader_hp_raw,
            n_out,
            expected_total_usdc,
            "post-buy-yes",
        );

        // 2. 0x48 Sell YES (dominant-favorite full sell exercising [T4-C] ln(0) fallback)
        let n_sell_yes = encode_instruction_with_opcode(
            InstructionOpcode::ExecuteHyperSimplexTrade,
            &HyperSimplexTradeArgs {
                outcome_idx,
                side: 0,
                is_no: 0,
                pos_bump: trader_hp_bump,
                subaccount_id: 0,
                max_slippage_bps: 0,
                qty_micro: 200_000_000,
                limit_usdc_micro: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_sell_yes = exec_ok(
            &mollusk,
            &mut store,
            &format!("0x48 ExecuteHyperSimplexTrade Sell YES [T4-C] (N={n_out})"),
            vec![
                (trader_raw, true, false),
                (global_raw, false, true),
                (hm_raw, false, true),
                (trader_m_raw, false, true),
                (trader_hp_raw, false, true),
            ],
            &ix_buf[..n_sell_yes],
        );
        assert_conservation(
            &store,
            hm_raw,
            admin_hp_raw,
            trader_hp_raw,
            n_out,
            expected_total_usdc,
            "post-sell-yes",
        );

        // 3. 0x48 Buy NO (complementary set mint + sell YES)
        let n_buy_no = encode_instruction_with_opcode(
            InstructionOpcode::ExecuteHyperSimplexTrade,
            &HyperSimplexTradeArgs {
                outcome_idx: ((outcome_idx as usize + 1) % n_out) as u8,
                side: 1,
                is_no: 1,
                pos_bump: trader_hp_bump,
                subaccount_id: 0,
                max_slippage_bps: 0,
                qty_micro: 50_000_000,
                limit_usdc_micro: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_buy_no = exec_ok(
            &mollusk,
            &mut store,
            &format!("0x48 ExecuteHyperSimplexTrade Buy NO (N={n_out})"),
            vec![
                (trader_raw, true, false),
                (global_raw, false, true),
                (hm_raw, false, true),
                (trader_m_raw, false, true),
                (trader_hp_raw, false, true),
            ],
            &ix_buf[..n_buy_no],
        );
        assert_conservation(
            &store,
            hm_raw,
            admin_hp_raw,
            trader_hp_raw,
            n_out,
            expected_total_usdc,
            "post-buy-no",
        );

        assert!(
            cu_buy_yes > 0 && cu_buy_yes < 200_000,
            "0x48 Buy YES (N={n_out}) exceeded 200k CUs: {cu_buy_yes}"
        );
        assert!(
            cu_sell_yes > 0 && cu_sell_yes < 200_000,
            "0x48 Sell YES (N={n_out}) exceeded 200k CUs: {cu_sell_yes}"
        );
        assert!(
            cu_buy_no > 0 && cu_buy_no < 200_000,
            "0x48 Buy NO (N={n_out}) exceeded 200k CUs: {cu_buy_no}"
        );
        bench_results.push((n_out, cu_buy_yes, cu_sell_yes, cu_buy_no));
    }

    println!("\n========================================================================");
    println!("  0x48 ExecuteHyperSimplexTrade — REAL SBF MOLLUSK BENCHMARK (0 uUSDC DRIFT)");
    println!("========================================================================");
    for (n_out, cu_buy_yes, cu_sell_yes, cu_buy_no) in &bench_results {
        println!(
            "  N={n_out:<2} | Buy YES: {cu_buy_yes:>7} CUs | Sell YES [T4-C]: {cu_sell_yes:>7} CUs | Buy NO: {cu_buy_no:>7} CUs"
        );
    }
    println!("========================================================================\n");
}
