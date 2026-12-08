#![deny(clippy::float_arithmetic)]

//! Adversarial & negative end-to-end program regression tests covering ALL program-level
//! P0, P1, and P2 findings from the independent Deep Audit (`meridian-program`).

use meridian_core::{
    error::MeridianError,
    payloads::{
        encode_instruction_with_opcode, CancelCompactOrderArgs, CloseAccountArgs,
        CompactSlabTradeArgs, DcrAttestationMessage, DcrProposeArgs, FinalizeDcrArgs,
        HyperSimplexLpArgs, HyperSimplexTradeArgs, InitCompactBinaryArgs, InitGlobalArgs,
        InitHyperSimplexArgs, InitMarketArgs, InitOrFundVaultArgs, ManageMicroSlabArgs,
        PlaceCompactOrderArgs, PmAmmLpArgs, RedeemHyperSimplexArgs, ResolveHyperSimplexArgs,
        SyncLazerArgs, UpdateGlobalConfigArgs, VaultWithdrawExt, CLOSE_TARGET_COMPACT_SLAB,
        CLOSE_TARGET_HYPER_MARKET, CLOSE_TARGET_HYPER_POSITION, CLOSE_TARGET_MARKET_AND_SLAB,
        DCR_DOMAIN_PREFIX, GOV_ACTION_ENABLE_DOLLAR_SCALE, GOV_ACTION_SWEEP_PROTOCOL_FEES,
        HYPER_RESOLVE_DCR_PROPOSE, HYPER_RESOLVE_ELIMINATE_OUTCOME, HYPER_RESOLVE_PYTH_RANGE,
        TIF_IMMEDIATE_OR_CANCEL,
    },
    state::{
        CompactBinarySlab, GlobalConfig, HyperSimplexMarket, HyperSimplexPosition, MarginAccount,
        MarketState, OrderbookSlab, COMPARE_GREATER_OR_EQUAL, DCR_STATE_CIRCUIT_BREAKER_FROZEN,
        GLOBAL_FLAG_FLOAT_DOLLAR_SCALE, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
        MARKET_STATUS_ACTIVE, MARKET_STATUS_RESOLVED, MICRO_FLAG_ISOLATED, MICRO_GRAD_MIN_CKPTS,
        MICRO_GRAD_MIN_REAL_FEES_MICRO, ORDER_FLAG_POST_ONLY, RESOLUTION_NON_PARAMETRIC_DCR,
        RESOLUTION_PARAMETRIC_PYTH, RESOLUTION_PERPETUAL, VAULT_KIND_BACKSTOP_MLP,
    },
    InstructionOpcode, COMPACT_SLAB_SIZE, DISC_MARGIN_ACCOUNT, GLOBAL_CONFIG_SIZE,
    GOVERNANCE_TIMELOCK_SIZE, HYPER_SIMPLEX_MARKET_SIZE, HYPER_SIMPLEX_POSITION_SIZE,
    LIQUIDITY_VAULT_SIZE, LP_POSITION_SIZE, MARGIN_ACCOUNT_SIZE, MARKET_STATE_SIZE,
    ORDERBOOK_SLAB_SIZE, SEED_COMPACT_SLAB, SEED_GLOBAL_CONFIG, SEED_GOV_TIMELOCK,
    SEED_HYPER_MARKET, SEED_HYPER_POS, SEED_LP_POS, SEED_MARGIN, SEED_MARKET_STATE,
    SEED_MARKET_VAULT, SEED_SLAB, SEED_VAULT_POOL,
};
use meridian_math::lmsr_min_subsidy_micro;
use meridian_svm::{
    cpi::SPL_TOKEN_PROGRAM_ID,
    ed25519::{
        build_grad_neff_message, sha256_bytes, verify_pyth_lazer_batch_ed25519,
        verify_tee_rpi_vrf_ed25519_v2, write_ed25519_ix_data, write_single_sysvar_instructions,
        ED25519_PROGRAM_ID, LAZER_PROP_CONFIDENCE, LAZER_PROP_EXPONENT, LAZER_PROP_PRICE,
        PYTH_LAZER_OFFICIAL_MAGIC, PYTH_LAZER_PROGRAM_ID, PYTH_LAZER_STORAGE_ID,
        PYTH_LAZER_STORAGE_SIGNERS_OFFSET, RPI_VRF_DOMAIN_PREFIX, SELF_INSTRUCTION_INDEX,
        SYSVAR_INSTRUCTIONS_ID,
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
    msg.push(1);
    msg.push(1);
    msg.extend_from_slice(&feed_id.to_le_bytes());
    msg.push(3);
    msg.push(LAZER_PROP_PRICE);
    msg.extend_from_slice(&raw_price.to_le_bytes());
    msg.push(LAZER_PROP_EXPONENT);
    msg.extend_from_slice(&exponent.to_le_bytes());
    msg.push(LAZER_PROP_CONFIDENCE);
    msg.extend_from_slice(&(raw_conf as i64).to_le_bytes());
    msg
}

struct TestEnv {
    admin_pk: [u8; 32],
    admin_acct: SvmTestAccount,
    global_acct: SvmTestAccount,
    tl_acct: SvmTestAccount,
    _sys_prog: SvmTestAccount,
    now_ts: i64,
}

fn setup_env(now_ts: i64) -> TestEnv {
    let admin_pk = [1u8; 32];
    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (tl_pk, _) = derive_pda(&[SEED_GOV_TIMELOCK], &ID).unwrap();
    let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 100_000_000, 0);
    let global_acct =
        SvmTestAccount::new(global_pk, ID, false, true, 5_000_000, GLOBAL_CONFIG_SIZE);
    let tl_acct = SvmTestAccount::new(tl_pk, ID, false, true, 2_000_000, GOVERNANCE_TIMELOCK_SIZE);
    let sys_prog = SvmTestAccount::new([0u8; 32], [0u8; 32], false, false, 1, 0);

    let mut ix_buf = [0u8; 512];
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
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.last_oracle_sync_ts_s = now_ts;
        g.tee_enclave_signers = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
    }
    TestEnv {
        admin_pk,
        admin_acct,
        global_acct,
        tl_acct,
        _sys_prog: sys_prog,
        now_ts,
    }
}

fn make_margin_acct(
    owner: [u8; 32],
    subaccount_id: u16,
    usdc_micro: i64,
    delegate: [u8; 32],
) -> SvmTestAccount {
    let sub_le = subaccount_id.to_le_bytes();
    let (pk, bump) = derive_pda(&[SEED_MARGIN, &owner, &sub_le], &ID).unwrap();
    let acct = SvmTestAccount::new(pk, ID, false, true, 5_000_000, MARGIN_ACCOUNT_SIZE);
    let m = acct.write_pod_mut::<MarginAccount>();
    m.discriminator = DISC_MARGIN_ACCOUNT;
    m.owner = owner;
    m.subaccount_id = subaccount_id;
    m.bump = bump;
    m.delegate = delegate;
    m.usdc_balance_micro = usdc_micro;
    let pfx = u64::from_le_bytes([pk[0], pk[1], pk[2], pk[3], pk[4], pk[5], pk[6], pk[7]]);
    m.set_margin_key_prefix(pfx);
    acct
}

fn make_grad_neff_sysvar(
    mkt_pk: &[u8; 32],
    mkt_id: u16,
    n_eff_e2: u32,
    as_of_ts_s: i64,
) -> SvmTestAccount {
    let msg = build_grad_neff_message(mkt_pk, mkt_id, n_eff_e2, as_of_ts_s);
    let signers = [[11u8; 32], [22u8; 32], [33u8; 32]];
    let sigs = [[0xA1u8; 64], [0xA2u8; 64], [0xA3u8; 64]];
    let mut ed_buf = [0u8; 512];
    let ed_len =
        write_ed25519_ix_data(&signers, &sigs, &msg, SELF_INSTRUCTION_INDEX, &mut ed_buf).unwrap();
    let mut sys_buf = [0u8; 640];
    let sys_len =
        write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed_buf[..ed_len], &mut sys_buf)
            .unwrap();
    let acct = SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, sys_len);
    acct.data_mut().copy_from_slice(&sys_buf[..sys_len]);
    acct
}

fn make_spl_vault_acct(vault_pk: [u8; 32], mint: [u8; 32], authority: [u8; 32]) -> SvmTestAccount {
    let acct = SvmTestAccount::new(vault_pk, SPL_TOKEN_PROGRAM_ID, false, true, 1_000_000, 165);
    let d = acct.data_mut();
    d[0..32].copy_from_slice(&mint);
    d[32..64].copy_from_slice(&authority);
    d[108] = 1; // AccountState::Initialized
    acct
}

/// P0-1: `0x07` Mode A MUST reject overwriting an existing live `MarketState` (`SOL-PERP`, non-zero discriminator)!
#[test]
fn test_p0_1_0x07_mode_a_rejects_live_market_state_overwrite() {
    let env = setup_env(1_750_000_000);
    let mkt_id: u16 = 1; // SOL-PERP
    let (mkt_pk, mkt_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (slab_pk, slab_bump) = derive_pda(&[SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (vault_pk, vault_bump) =
        derive_pda(&[SEED_MARKET_VAULT, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (cslab_pk, cslab_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();

    let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let slab_acct = SvmTestAccount::new(slab_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
    let cslab_acct = SvmTestAccount::new(cslab_pk, ID, false, true, 5_000_000, COMPACT_SLAB_SIZE);
    let vault_acct = make_spl_vault_acct(vault_pk, [4u8; 32], mkt_pk);
    let pyth_acct = SvmTestAccount::new([0x88; 32], [0u8; 32], false, false, 1, 0);

    // Initialize live SOL-PERP MarketState via `0x01`
    let mut ix_buf = [0u8; 512];
    let n1 = encode_instruction_with_opcode(
        InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: mkt_id,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: mkt_bump,
            vault_bump,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 0,
            init_mark_prob_or_price_bps: 200,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 1_000_000_000,
            resolution_spec_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            slab_acct.as_account_info(),
            vault_acct.as_account_info(),
            pyth_acct.as_account_info(),
        ],
        &ix_buf[..n1],
    )
    .unwrap();
    assert_eq!(
        mkt_acct.read_pod::<MarketState>().instrument_kind,
        INSTRUMENT_LINEAR_PERP
    );

    // Attacker tries to call `0x07` Mode A passing the live SOL-PERP `MarketState` PDA!
    let attacker_pk = [0x99; 32];
    let attacker_acct = SvmTestAccount::new(attacker_pk, [0u8; 32], true, true, 50_000_000, 0);
    let attacker_m = make_margin_acct(attacker_pk, 0, 50_000_000_000, [0u8; 32]);
    let n7 = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: mkt_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            market_bump: mkt_bump,
            slab_bump: cslab_bump,
            outcome_idx: 0,
            hyper_event_id: 0,
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 5_000,
            creator_subaccount_id: 0,
            expiry_ts_s: env.now_ts + 86_400,
            parametric_strike_micro_usdc: 200_000_000,
            upper_strike_micro_usdc: 0,
            bond_micro_usdc: 0,
            amm_initial_l_lots: 0,
            resolution_spec_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    let err = process_instruction(
        &ID,
        &[
            attacker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            cslab_acct.as_account_info(),
            attacker_m.as_account_info(),
        ],
        &ix_buf[..n7],
    )
    .unwrap_err();
    assert_eq!(
        err,
        ProgramError::Custom(MeridianError::MarketAlreadyResolved as u32)
    );
    // Verify SOL-PERP state was untouched!
    assert_eq!(
        mkt_acct.read_pod::<MarketState>().instrument_kind,
        INSTRUMENT_LINEAR_PERP
    );
}

/// P0-2: Cross-subaccount delegate theft blocked on `0x06`, `0x34`, `0x48`, `0x49`!
/// A delegate authorized on subaccount 0 MUST NOT be able to target `subaccount_id = 1`!
#[test]
fn test_p0_2_cross_subaccount_delegate_theft_blocked_on_0x06_0x34_0x48_0x49() {
    let env = setup_env(1_750_000_000);
    let expiry_ts = env.now_ts + 86_400;
    let owner_pk = [0x22; 32];
    let delegate_pk = [0x33; 32];
    let owner_acct = SvmTestAccount::new(owner_pk, [0u8; 32], true, true, 50_000_000, 0);
    let delegate_acct = SvmTestAccount::new(delegate_pk, [0u8; 32], true, true, 50_000_000, 0);
    // Delegate is authorized ONLY on subaccount 0
    let sub0_m = make_margin_acct(owner_pk, 0, 500_000_000_000, delegate_pk);

    let event_id: u32 = 5001;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &event_id.to_le_bytes()], &ID).unwrap();
    let (hp_sub0_pk, hp_sub0_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &owner_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (hp_sub1_pk, hp_sub1_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &owner_pk,
            &1u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let hp_sub0 = SvmTestAccount::new(
        hp_sub0_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let hp_sub1 = SvmTestAccount::new(
        hp_sub1_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );

    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(3, (b_micro as i128) << 64).unwrap();
    let mut ix_buf = [0u8; 512];

    // 1. `0x06`: delegate passes subaccount 0 MarginAccount but asks for `creator_subaccount_id: 1` -> REJECTED!
    let n6_bad = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 20,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 1, // MISMATCH vs sub0_m.subaccount_id == 0!
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0xAB; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                sub0_m.as_account_info(),
                hp_sub1.as_account_info(),
            ],
            &ix_buf[..n6_bad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // Legitimately init market on subaccount 0 as owner
    let n6_ok = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 20,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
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
            owner_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            sub0_m.as_account_info(),
            hp_sub0.as_account_info(),
        ],
        &ix_buf[..n6_ok],
    )
    .unwrap();

    // 2. `0x34`: delegate with sub0_m attempts `subaccount_id: 1` -> REJECTED!
    let n34_bad = encode_instruction_with_opcode(
        InstructionOpcode::ManageHyperSimplexLiquidity,
        &HyperSimplexLpArgs {
            is_deposit: 1,
            pos_bump: hp_sub1_bump,
            subaccount_id: 1,
            _pad: [0; 4],
            share_amount: 100_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                sub0_m.as_account_info(),
                hp_sub1.as_account_info(),
            ],
            &ix_buf[..n34_bad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 3. `0x48`: delegate with sub0_m attempts `subaccount_id: 1` -> REJECTED!
    let n48_bad = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteHyperSimplexTrade,
        &HyperSimplexTradeArgs {
            outcome_idx: 0,
            side: 1,
            is_no: 0,
            pos_bump: hp_sub1_bump,
            subaccount_id: 1,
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
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                sub0_m.as_account_info(),
                hp_sub1.as_account_info(),
            ],
            &ix_buf[..n48_bad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 4. `0x49`: delegate with sub0_m attempts `subaccount_id: 1` -> REJECTED!
    let n49_bad = encode_instruction_with_opcode(
        InstructionOpcode::RedeemHyperSimplexPosition,
        &RedeemHyperSimplexArgs {
            event_id,
            subaccount_id: 1,
            _pad: [0; 2],
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                hm_acct.as_account_info(),
                sub0_m.as_account_info(),
                hp_sub1.as_account_info(),
            ],
            &ix_buf[..n49_bad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    let _ = hp_sub0_bump;
}

/// P0-3 & P2-1:
/// - Delegate submitting `0x08` DCR propose OR `0x21` SubmitDcrFastTrack records `margin.owner` (NOT delegate!)
/// - `0x08` and `0x21` reject `att_ts < created_ts_s` and `att_ts > now_ts_s + 60` (`P2-1`)!
#[test]
fn test_p0_3_and_p2_1_delegate_dcr_bond_owner_and_attestation_ts_bounds() {
    let env = setup_env(1_750_000_000);
    let expiry_ts = env.now_ts + 3_600;
    let owner_pk = [0x22; 32];
    let delegate_pk = [0x33; 32];
    let owner_acct = SvmTestAccount::new(owner_pk, [0u8; 32], true, true, 50_000_000, 0);
    let delegate_acct = SvmTestAccount::new(delegate_pk, [0u8; 32], true, true, 50_000_000, 0);
    let margin_acct = make_margin_acct(owner_pk, 0, 500_000_000_000, delegate_pk);

    // 1. Hyper-Simplex DCR market (`0x06`)
    let event_id: u32 = 5002;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &event_id.to_le_bytes()], &ID).unwrap();
    let (hp_pk, hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &owner_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let hp_acct = SvmTestAccount::new(
        hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(3, (b_micro as i128) << 64).unwrap();
    let spec_hash = [0xCD; 32];
    let mut ix_buf = [0u8; 512];
    let n6 = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 20,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: spec_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            owner_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            margin_acct.as_account_info(),
            hp_acct.as_account_info(),
        ],
        &ix_buf[..n6],
    )
    .unwrap();

    // Advance clock past expiry
    let settle_ts = expiry_ts + 10;
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = settle_ts;

    let tee_keys = [[11u8; 32], [22u8; 32], [33u8; 32]];
    let tee_sigs = [[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]];
    let build_sysvar_for_dcr = |att_ts: i64, mkt_pk: [u8; 32], out_bps: u16| {
        let msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: mkt_pk,
            resolution_spec_hash: spec_hash,
            evidence_hash: [0x77; 32],
            attestation_ts_s: att_ts,
            outcome_bps: out_bps,
        }
        .encode();
        let mut ed_buf = [0u8; 1024];
        let ed_len = write_ed25519_ix_data(
            &tee_keys,
            &tee_sigs,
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

    let n8 = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_PROPOSE,
            outcome_idx: 1,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0x77; 32],
        },
        &mut ix_buf,
    )
    .unwrap();

    // P2-1: Backdated attestation (`att_ts < created_ts_s`) MUST fail!
    let sv_old = build_sysvar_for_dcr(env.now_ts - 10, hm_pk, 1);
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                sv_old.as_account_info(),
                margin_acct.as_account_info(),
            ],
            &ix_buf[..n8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // P2-1: Future-dated attestation (`att_ts > now_ts + 60`) MUST fail!
    let sv_future = build_sysvar_for_dcr(settle_ts + 120, hm_pk, 1);
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                sv_future.as_account_info(),
                margin_acct.as_account_info(),
            ],
            &ix_buf[..n8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // P0-3: Valid attestation submitted by `delegate_acct` debiting `margin_acct` -> `dcr_proposer` MUST be `owner_pk`, NOT `delegate_pk`!
    let sv_ok = build_sysvar_for_dcr(settle_ts, hm_pk, 1);
    process_instruction(
        &ID,
        &[
            delegate_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            sv_ok.as_account_info(),
            margin_acct.as_account_info(),
        ],
        &ix_buf[..n8],
    )
    .unwrap();
    assert_eq!(
        hm_acct.read_pod::<HyperSimplexMarket>().dcr_proposer,
        owner_pk
    );
    assert_ne!(
        hm_acct.read_pod::<HyperSimplexMarket>().dcr_proposer,
        delegate_pk
    );

    // 2. Also verify `0x21 SubmitDcrFastTrack` on binary `MarketState` records `margin.owner` (NOT delegate) & enforces `att_ts`!
    let mkt_id: u16 = 21;
    let (mkt_pk, mkt_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (slab_pk, slab_bump) = derive_pda(&[SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (vault_pk, vault_bump) =
        derive_pda(&[SEED_MARKET_VAULT, &mkt_id.to_le_bytes()], &ID).unwrap();
    let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let slab_acct = SvmTestAccount::new(slab_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
    let vault_acct = make_spl_vault_acct(vault_pk, [4u8; 32], mkt_pk);
    let pyth_acct = SvmTestAccount::new([0x88; 32], [0u8; 32], false, false, 1, 0);
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = env.now_ts;
    let n1 = encode_instruction_with_opcode(
        InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: mkt_id,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 255,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: mkt_bump,
            vault_bump,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 20,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 1_000_000_000,
            resolution_spec_hash: spec_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            slab_acct.as_account_info(),
            vault_acct.as_account_info(),
            pyth_acct.as_account_info(),
        ],
        &ix_buf[..n1],
    )
    .unwrap();
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = settle_ts;

    let n21 = encode_instruction_with_opcode(
        InstructionOpcode::SubmitDcrFastTrack,
        &DcrProposeArgs {
            outcome_bps: 10_000,
            ed25519_ix_idx: 0,
            evidence_hash: [0x77; 32],
        },
        &mut ix_buf,
    )
    .unwrap();

    // P2-1 on `0x21`: future-dated `att_ts = settle_ts + 120` MUST fail!
    let sv21_fut = build_sysvar_for_dcr(settle_ts + 120, mkt_pk, 10_000);
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                margin_acct.as_account_info(),
                vault_acct.as_account_info(),
                sv21_fut.as_account_info(),
            ],
            &ix_buf[..n21],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // P0-3 on `0x21`: delegate proposes with `margin_acct` -> `dcr_proposer == owner_pk`!
    let sv21_ok = build_sysvar_for_dcr(settle_ts, mkt_pk, 10_000);
    process_instruction(
        &ID,
        &[
            delegate_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            margin_acct.as_account_info(),
            vault_acct.as_account_info(),
            sv21_ok.as_account_info(),
        ],
        &ix_buf[..n21],
    )
    .unwrap();
    assert_eq!(mkt_acct.read_pod::<MarketState>().dcr_proposer, owner_pk);
    let _ = hp_bump;
}

/// P0-6 & P0-7:
/// - `verify_pyth_lazer_batch_ed25519` rejects `expected_storage_key == [0u8; 32]` (`P0-6`)
/// - `verify_tee_rpi_vrf_ed25519_v2` rejects V1 downgrade when `quorum_threshold > 1` OR `!batch_payload.is_empty()` (`P0-7`)
#[test]
fn test_p0_6_and_p0_7_pyth_lazer_zero_storage_key_and_v2_vrf_downgrade_blocked() {
    let now_ts_s = 1_750_000_000i64;
    let trusted_signer = [0x42u8; 32];
    let dummy_sig = [0x77u8; 64];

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
        .copy_from_slice(&(now_ts_s + 3_600).to_le_bytes());

    let payload = build_official_lazer_payload(
        (now_ts_s as u64) * 1_000_000,
        6,
        20_550_000_000,
        -8,
        5_000_000,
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

    // P0-6: `expected_storage_key == [0u8; 32]` MUST fail!
    assert_eq!(
        verify_pyth_lazer_batch_ed25519(
            &sysvar_acct.as_account_info(),
            &official_storage.as_account_info(),
            0,
            &[0u8; 32],
            now_ts_s,
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::OracleStaleOrInvalid as u32)
    );

    // P0-6 under `mainnet-strict`: legacy unowned 32-byte storage MUST be rejected!
    #[cfg(feature = "mainnet-strict")]
    {
        let legacy_storage =
            SvmTestAccount::new(PYTH_LAZER_STORAGE_ID, [0x99; 32], false, false, 1, 32);
        legacy_storage.data_mut().copy_from_slice(&trusted_signer);
        assert_eq!(
            verify_pyth_lazer_batch_ed25519(
                &sysvar_acct.as_account_info(),
                &legacy_storage.as_account_info(),
                0,
                &PYTH_LAZER_STORAGE_ID,
                now_ts_s,
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
        );
    }

    // P0-7: V1 VRF message downgrade MUST be rejected when `quorum_threshold > 1` OR `!batch_payload.is_empty()`!
    let tee_keys = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
    let market_pk = [0xABu8; 32];
    let mut v1_msg = [0u8; 64];
    v1_msg[0..16].copy_from_slice(RPI_VRF_DOMAIN_PREFIX);
    v1_msg[16..48].copy_from_slice(&market_pk);
    v1_msg[48..56].copy_from_slice(&1000u64.to_le_bytes());
    v1_msg[56..64].copy_from_slice(&7u64.to_le_bytes());
    let ed_v1_len = write_ed25519_ix_data(
        &[tee_keys[0]],
        &[[0x11u8; 64]],
        &v1_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_v1_len],
        sysvar_acct.data_mut(),
    )
    .unwrap();

    // Reject V1 when `quorum_threshold == 3`
    assert_eq!(
        verify_tee_rpi_vrf_ed25519_v2(
            &sysvar_acct.as_account_info(),
            0,
            &tee_keys,
            3,
            &market_pk,
            1000,
            7,
            &[],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );
    // Reject V1 when `!batch_payload.is_empty()` even if `quorum_threshold == 1`!
    assert_eq!(
        verify_tee_rpi_vrf_ed25519_v2(
            &sysvar_acct.as_account_info(),
            0,
            &tee_keys,
            1,
            &market_pk,
            1000,
            7,
            b"non_empty_batch_payload",
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );
    let _ = sha256_bytes(&[b"ok"]);
}

/// P0-10 & P0-16: `GlobalConfig` `protocol_usdc_float` telescopes sub-`$1` fees cleanly under
/// `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE` across real `0x48` trades!
#[test]
fn test_p0_10_and_p0_16_global_fee_float_reconciliation_under_dollar_scale() {
    let env = setup_env(1_750_000_000);
    let expiry_ts = env.now_ts + 86_400;
    let owner_pk = [0x22; 32];
    let owner_acct = SvmTestAccount::new(owner_pk, [0u8; 32], true, true, 50_000_000, 0);
    let margin_acct = make_margin_acct(owner_pk, 0, 500_000_000_000, [0u8; 32]);

    // Enable `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE` via `0x04`
    let mut ix_buf = [0u8; 512];
    let n4 = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_ENABLE_DOLLAR_SCALE,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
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
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.tl_acct.as_account_info(),
        ],
        &ix_buf[..n4],
    )
    .unwrap();
    assert_ne!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .global_pause_flags
            & GLOBAL_FLAG_FLOAT_DOLLAR_SCALE,
        0
    );

    // Init HyperSimplex market with 50 bps taker fee, 0% LP share -> 100% protocol fee!
    let event_id: u32 = 5010;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &event_id.to_le_bytes()], &ID).unwrap();
    let (hp_pk, hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &owner_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let hp_acct = SvmTestAccount::new(
        hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(2, (b_micro as i128) << 64).unwrap();
    let n6 = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 2,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 50, // 0.5%
            lp_fee_share_bps: 0,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0xEE; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            owner_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            margin_acct.as_account_info(),
            hp_acct.as_account_info(),
        ],
        &ix_buf[..n6],
    )
    .unwrap();

    // Execute 12 retail trades each generating ~$0.25 (< $1.00!) protocol fee
    let n48 = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteHyperSimplexTrade,
        &HyperSimplexTradeArgs {
            outcome_idx: 0,
            side: 1,
            is_no: 0,
            pos_bump: hp_bump,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 100_000_000, // ~$50 cost => ~$0.25 fee (< $1!)
            limit_usdc_micro: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    for _ in 0..30 {
        process_instruction(
            &ID,
            &[
                owner_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                margin_acct.as_account_info(),
                hp_acct.as_account_info(),
            ],
            &ix_buf[..n48],
        )
        .unwrap();
    }
    let acc_fee = hm_acct
        .read_pod::<HyperSimplexMarket>()
        .protocol_fee_micro_usdc;
    let float_micro = env
        .global_acct
        .read_pod::<GlobalConfig>()
        .protocol_usdc_float_micro();
    assert!(acc_fee >= 3_000_000, "acc_fee={acc_fee}");
    // Telescoped dollar-scale float MUST equal floor(acc_fee / $1) * $1 (NOT 0!)
    assert_eq!(float_micro, (acc_fee / 1_000_000) * 1_000_000);
}

/// P0-11: Legacy `0x01` multi-tx slab realloc payer pinning + `0x09` payer-only abort-close!
#[test]
fn test_p0_11_0x01_slab_payer_pinning_and_0x09_payer_only_abort_close() {
    let env = setup_env(1_750_000_000);
    let mkt_id: u16 = 77;
    let (mkt_pk, mkt_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (slab_pk, slab_bump) = derive_pda(&[SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();

    let honest_payer_pk = [0x44; 32];
    let hijacker_pk = env.admin_pk; // even admin cannot hijack another payer's uninitialized slab!
    let honest_payer = SvmTestAccount::new(honest_payer_pk, [0u8; 32], true, true, 50_000_000, 0);
    let recipient = SvmTestAccount::new([0x55; 32], [0u8; 32], false, true, 1_000, 0);
    let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let slab_acct = SvmTestAccount::new(slab_pk, ID, false, true, 90_000_000, ORDERBOOK_SLAB_SIZE);
    let vault_acct = SvmTestAccount::new([0x77; 32], ID, false, true, 1_000_000, 0);
    let pyth_acct = SvmTestAccount::new([0x88; 32], [0u8; 32], false, false, 1, 0);

    // Pin `honest_payer_pk` in uninitialized slab (`disc == 0`, `[8..40] == honest_payer_pk`)
    slab_acct.data_mut()[8..40].copy_from_slice(&honest_payer_pk);

    // 1. Hijacker calling `0x01` on `honest_payer`'s uninitialized slab MUST be rejected!
    let mut ix_buf = [0u8; 512];
    let n1 = encode_instruction_with_opcode(
        InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: mkt_id,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: mkt_bump,
            vault_bump: 250,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 20,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: env.now_ts + 86_400,
            parametric_strike_micro_usdc: 200_000_000,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 1_000_000_000,
            resolution_spec_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = hijacker_pk;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                env.admin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                vault_acct.as_account_info(),
                pyth_acct.as_account_info(),
            ],
            &ix_buf[..n1],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 2. Non-payer attempting `0x09` abort-close on uninitialized slab MUST be rejected!
    let n9 = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_MARKET_AND_SLAB,
            outcome_idx: 0,
            market_id: mkt_id,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                env.admin_acct.as_account_info(),
                recipient.as_account_info(),
                slab_acct.as_account_info(),
            ],
            &ix_buf[..n9],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 3. Pinned `honest_payer` succeeds in `0x09` abort-close and reclaims 100% of slab SOL rent!
    process_instruction(
        &ID,
        &[
            honest_payer.as_account_info(),
            recipient.as_account_info(),
            slab_acct.as_account_info(),
        ],
        &ix_buf[..n9],
    )
    .unwrap();
    assert_eq!(slab_acct.lamports(), 0);
    assert_eq!(recipient.lamports(), 90_001_000);
}

/// P0-12: Trading delegate MUST be rejected on BOTH `0x05 VaultWithdrawExt` AND `0x31 ProvidePmAmmLiquidity`!
#[test]
fn test_p0_12_delegate_blocked_on_0x05_vault_withdraw_ext_and_0x31_pm_amm_lp() {
    let env = setup_env(1_750_000_000);
    let owner_pk = env.admin_pk;
    let delegate_pk = [0x33; 32];
    let delegate_acct = SvmTestAccount::new(delegate_pk, [0u8; 32], true, true, 50_000_000, 0);
    let owner_m = make_margin_acct(owner_pk, 0, 500_000_000_000, delegate_pk);

    // 1. `0x05 VaultWithdrawExt`: init BackstopMlpVault as owner, then test delegate rejection!
    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (lp_pos_pk, _) = derive_pda(&[SEED_LP_POS, &mlp_pk, &owner_pk], &ID).unwrap();
    let mlp_acct = SvmTestAccount::new(mlp_pk, ID, false, true, 3_000_000, LIQUIDITY_VAULT_SIZE);
    let lp_pos_acct = SvmTestAccount::new(lp_pos_pk, ID, false, true, 1_500_000, LP_POSITION_SIZE);

    let mut ix_buf = [0u8; 256];
    let v_args = InitOrFundVaultArgs {
        vault_kind: VAULT_KIND_BACKSTOP_MLP,
        bump: mlp_bump,
        market_id: 0,
        max_single_market_cap_bps: 200,
        max_group_cap_bps: 600,
        max_utilization_bps: 8_000,
        cooldown_seconds: 100,
        deposit_amount_micro_usdc: 5_000_000_000,
    };
    let n5 = encode_instruction_with_opcode(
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
            ix_buf.as_mut_ptr().add(n5),
            8,
        );
    }
    // Owner succeeds
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mlp_acct.as_account_info(),
            owner_m.as_account_info(),
            lp_pos_acct.as_account_info(),
        ],
        &ix_buf[..n5 + 8],
    )
    .unwrap();
    // Delegate MUST fail on `0x05 VaultWithdrawExt`!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                mlp_acct.as_account_info(),
                owner_m.as_account_info(),
                lp_pos_acct.as_account_info(),
            ],
            &ix_buf[..n5 + 8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 2. `0x31 ProvidePmAmmLiquidity`: init binary market, then verify delegate is rejected on `0x31`!
    let mkt_id: u16 = 31;
    let (mkt_pk, mkt_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (slab_pk, slab_bump) = derive_pda(&[SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (vault_pk, vault_bump) =
        derive_pda(&[SEED_MARKET_VAULT, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (mkt_lp_pk, _) = derive_pda(&[SEED_LP_POS, &mkt_pk, &owner_pk], &ID).unwrap();
    let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let slab_acct = SvmTestAccount::new(slab_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
    let mkt_lp_acct = SvmTestAccount::new(mkt_lp_pk, ID, false, true, 1_500_000, LP_POSITION_SIZE);
    let vault_acct = make_spl_vault_acct(vault_pk, [4u8; 32], mkt_pk);
    let pyth_acct = SvmTestAccount::new([0x88; 32], [0u8; 32], false, false, 1, 0);
    let n1 = encode_instruction_with_opcode(
        InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: mkt_id,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: mkt_bump,
            vault_bump,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 20,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: env.now_ts + 86_400,
            parametric_strike_micro_usdc: 200_000_000,
            amm_initial_l_lots: 100,
            init_d_eff_micro_usdc: 1_000_000_000,
            resolution_spec_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            slab_acct.as_account_info(),
            vault_acct.as_account_info(),
            pyth_acct.as_account_info(),
        ],
        &ix_buf[..n1],
    )
    .unwrap();

    let n31 = encode_instruction_with_opcode(
        InstructionOpcode::ProvidePmAmmLiquidity,
        &PmAmmLpArgs {
            is_deposit: 1,
            share_amount: 50,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                mkt_acct.as_account_info(),
                owner_m.as_account_info(),
                mkt_lp_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n31],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Strict owner succeeds on `0x31`!
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            mkt_acct.as_account_info(),
            owner_m.as_account_info(),
            mkt_lp_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n31],
    )
    .unwrap();
}

/// P1-1: `0x08` Pyth Range rejects `conf_bps > 500` AND rejects cherry-picked `expiry_ts + 5`
/// inside outage grace window; accepts exact `expiry_ts * 1_000_000`!
#[test]
fn test_p1_1_0x08_pyth_range_rejects_high_conf_and_cherry_picked_timestamp() {
    let env = setup_env(1_750_000_000);
    let expiry_ts = env.now_ts + 3_600;
    let owner_pk = env.admin_pk;
    let owner_m = make_margin_acct(owner_pk, 0, 500_000_000_000, [0u8; 32]);

    let event_id: u32 = 5101;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &event_id.to_le_bytes()], &ID).unwrap();
    let (hp_pk, _) = derive_pda(
        &[
            SEED_HYPER_POS,
            &event_id.to_le_bytes(),
            &owner_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let hp_acct = SvmTestAccount::new(
        hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(2, (b_micro as i128) << 64).unwrap();
    let mut ix_buf = [0u8; 512];
    let n6 = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id,
            pyth_lazer_feed_id: 6,
            n_outcomes: 2,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 10,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x11; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    let mut off = n6;
    for (lo, hi) in [(0u64, 200_000_000u64), (200_000_000u64, u64::MAX)] {
        ix_buf[off..off + 8].copy_from_slice(&lo.to_le_bytes());
        ix_buf[off + 8..off + 16].copy_from_slice(&hi.to_le_bytes());
        off += 16;
    }
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            owner_m.as_account_info(),
            hp_acct.as_account_info(),
        ],
        &ix_buf[..off],
    )
    .unwrap();

    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = expiry_ts + 10;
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

    let n8 = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_PYTH_RANGE,
            outcome_idx: 0,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();

    let make_sv = |ts_us: u64, raw_conf: u64| {
        let msg = build_official_lazer_payload(ts_us, 6, 20_500_000_000, -8, raw_conf);
        let mut ed_buf = [0u8; 512];
        let ed_len = write_ed25519_ix_data(
            &[trusted_signer],
            &[[0x77u8; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_buf,
        )
        .unwrap();
        let sv = SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 512);
        let _ =
            write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed_buf[..ed_len], sv.data_mut())
                .unwrap();
        sv
    };

    // 1. Cherry-picked `expiry_ts + 5` inside grace window MUST fail!
    let sv_cherry = make_sv(((expiry_ts + 5) as u64) * 1_000_000, 5_000_000);
    assert_eq!(
        process_instruction(
            &ID,
            &[
                env.admin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                sv_cherry.as_account_info(),
                official_storage.as_account_info(),
            ],
            &ix_buf[..n8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::OracleStaleOrInvalid as u32)
    );

    // 2. Wide confidence `conf_bps > 500` (~10% = 1000 bps) at exact expiry MUST fail!
    let sv_wide = make_sv((expiry_ts as u64) * 1_000_000, 2_050_000_000);
    assert_eq!(
        process_instruction(
            &ID,
            &[
                env.admin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                sv_wide.as_account_info(),
                official_storage.as_account_info(),
            ],
            &ix_buf[..n8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::OracleStaleOrInvalid as u32)
    );

    // 3. Exact `expiry_ts * 1_000_000` with tight confidence succeeds -> bucket 1!
    let sv_exact = make_sv((expiry_ts as u64) * 1_000_000, 5_000_000);
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            sv_exact.as_account_info(),
            official_storage.as_account_info(),
        ],
        &ix_buf[..n8],
    )
    .unwrap();
    assert_eq!(
        hm_acct.read_pod::<HyperSimplexMarket>().market_status,
        MARKET_STATUS_RESOLVED
    );
    assert_eq!(hm_acct.read_pod::<HyperSimplexMarket>().winner_idx, 1);
}

/// P1-4, P1-5, P1-11, P2-3:
/// - `0x02` works cleanly with `CompactBinarySlab` (`P1-5`)
/// - `0x4A` self-cancels resting taker order consistently when `maker_cnt > 0` contains only taker (`P2-3`)
/// - `0x09` standalone `CLOSE_TARGET_COMPACT_SLAB` closes BOTH `CompactBinarySlab` AND `MarketState` (`P1-4`)
/// - `0x04` sweep rejects wrong `accounts[4]` vault pubkey (`P1-11`)
#[test]
fn test_p1_4_p1_5_p1_11_p2_3_compact_0x02_self_cancel_dual_close_and_0x04_vault_check() {
    let env = setup_env(1_750_000_000);
    let expiry_ts = env.now_ts + 86_400;
    let mkt_id: u16 = 404;
    let (mkt_pk, mkt_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (cslab_pk, cslab_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();

    let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let cslab_acct = SvmTestAccount::new(cslab_pk, ID, false, true, 9_000_000, COMPACT_SLAB_SIZE);
    let owner_m = make_margin_acct(env.admin_pk, 0, 500_000_000_000, [0u8; 32]);
    let recipient = SvmTestAccount::new([0x66; 32], [0u8; 32], false, true, 1_000, 0);

    let mut ix_buf = [0u8; 512];
    let n7 = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: mkt_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            market_bump: mkt_bump,
            slab_bump: cslab_bump,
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
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            cslab_acct.as_account_info(),
            owner_m.as_account_info(),
        ],
        &ix_buf[..n7],
    )
    .unwrap();

    // P1-5: `0x02 SyncPythLazerAndJito` works with `CompactBinarySlab` (`9,264 B`)!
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
        .copy_from_slice(&(env.now_ts + 3_600).to_le_bytes());
    let msg = build_official_lazer_payload(
        ((env.now_ts + 1) as u64) * 1_000_000,
        6,
        20_500_000_000,
        -8,
        5_000_000,
    );
    let mut ed_buf = [0u8; 512];
    let ed_len = write_ed25519_ix_data(
        &[trusted_signer],
        &[[0x77u8; 64]],
        &msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    let sv = SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 512);
    let _ = write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed_buf[..ed_len], sv.data_mut())
        .unwrap();
    let jito_pool = SvmTestAccount::new([6u8; 32], [0u8; 32], false, false, 1, 8);
    jito_pool
        .data_mut()
        .copy_from_slice(&10_500u64.to_le_bytes());
    let n2 = encode_instruction_with_opcode(
        InstructionOpcode::SyncPythLazerAndJito,
        &SyncLazerArgs {
            feed_count: 1,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sv.as_account_info(),
            official_storage.as_account_info(),
            jito_pool.as_account_info(),
            mkt_acct.as_account_info(),
            cslab_acct.as_account_info(),
        ],
        &ix_buf[..n2],
    )
    .unwrap();
    assert_eq!(
        mkt_acct.read_pod::<MarketState>().index_price_q64.to_i128() >> 64,
        205_000_000
    );

    // P2-3: Place a bid on `cslab`, then call `0x4A` selling against self passing `[owner_m]` as maker -> self-cancels cleanly!
    let n33 = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 0,
            price_cents: 50,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 10,
            client_id: 1,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            cslab_acct.as_account_info(),
            owner_m.as_account_info(),
        ],
        &ix_buf[..n33],
    )
    .unwrap();
    assert_eq!(
        cslab_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .active_order_count,
        1
    );

    let n4a = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteCompactSlabTrade,
        &CompactSlabTradeArgs {
            side: 0, // sell YES crossing own bid at 50c
            is_no: 0,
            limit_price_cents: 40,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 10,
        },
        &mut ix_buf,
    )
    .unwrap();
    // Pass owner_m ALSO as trailing maker -> handler deduplicates self-maker and runs self-cancel!
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            cslab_acct.as_account_info(),
            owner_m.as_account_info(),
            owner_m.as_account_info(),
        ],
        &ix_buf[..n4a],
    )
    .unwrap();
    assert_eq!(
        cslab_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .active_order_count,
        0
    );

    // P1-11: `0x04` sweep protocol fees rejects wrong `accounts[4]` vault pubkey!
    {
        let m = mkt_acct.write_pod_mut::<MarketState>();
        m.add_protocol_fee_micro_usdc(10_000_000);
        m.usdc_vault = [0xAA; 32];
        let g = env.global_acct.write_pod_mut::<GlobalConfig>();
        g.add_protocol_usdc_float_micro(10_000_000);
    }
    let wrong_vault =
        SvmTestAccount::new([0xBB; 32], SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    let dest_ata = SvmTestAccount::new([0xCC; 32], SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    let spl_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let n4_sweep = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                env.admin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.tl_acct.as_account_info(),
                mkt_acct.as_account_info(),
                wrong_vault.as_account_info(), // WRONG vault! Expected `[0xAA; 32]`!
                dest_ata.as_account_info(),
                spl_prog.as_account_info(),
            ],
            &ix_buf[..n4_sweep],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // P1-4: Mark standalone market resolved with 0 fees -> `0x09 CLOSE_TARGET_COMPACT_SLAB` closes BOTH `cslab` AND `mkt`!
    {
        let m = mkt_acct.write_pod_mut::<MarketState>();
        let rem = m.protocol_fee_micro_usdc();
        m.sub_protocol_fee_micro_usdc(rem);
        m.market_status = MARKET_STATUS_RESOLVED;
    }
    let n9_cs = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_COMPACT_SLAB,
            outcome_idx: 0,
            market_id: mkt_id,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            recipient.as_account_info(),
            cslab_acct.as_account_info(),
            mkt_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n9_cs],
    )
    .unwrap();
    assert_eq!(cslab_acct.lamports(), 0);
    assert_eq!(mkt_acct.lamports(), 0);
    assert_eq!(recipient.lamports(), 1_000 + 9_000_000 + 5_000_000);
    let _ = MARKET_STATUS_ACTIVE;
}

/// Round-2 Audit Regressions (Program-level):
/// 1. `0x09` colliding micro market (`market_id = 33`, `33 % 32 == 1`) CANNOT wipe live `BackstopMlpVault`
///    or `JuniorTailVault.locked_exposure_micro_usdc` for `SOL-PERP` (`market_id = 1`)!
/// 2. `0x05 VAULT_EXT_RESET_WIPED_SHARES`: stranger rejected, admin resets wiped vault & unbricks deposits!
/// 3. `0x09 CLOSE_TARGET_HYPER_MARKET` rejects while Mode B promoted `CompactBinarySlab` exists,
///    and Mode B `CLOSE_TARGET_COMPACT_SLAB` clears `hm.promoted_clob_mask`, unlocking `CLOSE_TARGET_HYPER_MARKET`!
/// 4. `0x4A` standalone eviction with `[Charlie, Bob]` maker order (unfillable Bob behind Charlie in accounts list)
///    evicts Bob AND fills Charlie in 1 tx instead of reverting!
#[test]
fn test_round2_audit_var_collision_promoted_close_wiped_vault_reset_and_0x4a_eviction_order() {
    use meridian_core::{
        payloads::{CLOSE_TARGET_HYPER_MARKET, VAULT_EXT_RESET_WIPED_SHARES},
        state::{LiquidityVault, OrderbookSlab, MICRO_FLAG_ISOLATED, VAULT_KIND_JUNIOR_TAIL},
    };

    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let env = setup_env(now_ts);
    let mut ix_buf = [0u8; 512];

    // 1. Initialize BackstopMlpVault & JuniorTailVault, simulate live SOL-PERP (market_id = 1) VaR + locked tail
    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (tail_pk, tail_bump) = derive_pda(
        &[
            SEED_VAULT_POOL,
            &[VAULT_KIND_JUNIOR_TAIL],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let mlp_acct = SvmTestAccount::new(mlp_pk, ID, false, true, 5_000_000, LIQUIDITY_VAULT_SIZE);
    let tail_acct = SvmTestAccount::new(tail_pk, ID, false, true, 5_000_000, LIQUIDITY_VAULT_SIZE);
    for (kind, bump, acct) in [
        (VAULT_KIND_BACKSTOP_MLP, mlp_bump, &mlp_acct),
        (VAULT_KIND_JUNIOR_TAIL, tail_bump, &tail_acct),
    ] {
        let n5 = encode_instruction_with_opcode(
            InstructionOpcode::InitOrFundLiquidityVault,
            &InitOrFundVaultArgs {
                vault_kind: kind,
                bump,
                market_id: 0,
                max_single_market_cap_bps: 2_000,
                max_group_cap_bps: 5_000,
                max_utilization_bps: 8_000,
                cooldown_seconds: 100,
                deposit_amount_micro_usdc: 100_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                env.admin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                acct.as_account_info(),
            ],
            &ix_buf[..n5],
        )
        .unwrap();
    }
    // Pin SOL-PERP (market_id = 1) VaR exposure on BackstopMlpVault and live locked collar on JuniorTailVault
    {
        let mv = mlp_acct.write_pod_mut::<LiquidityVault>();
        mv.market_exposure_micro_usdc[1] = 20_000_000;
        let tv = tail_acct.write_pod_mut::<LiquidityVault>();
        tv.market_exposure_micro_usdc[1] = 50_000_000;
        tv.group_exposure_micro_usdc[1] = 50_000_000;
        tv.locked_exposure_micro_usdc = 50_000_000;
    }

    // Create a colliding resolved micro market with market_id = 33 (33 % 32 == 1!)
    let micro_id = 33u16;
    let creator_pk = [0x33u8; 32];
    let creator_acct = SvmTestAccount::new(creator_pk, [0u8; 32], true, true, 10_000_000, 0);
    let creator_m = make_margin_acct(creator_pk, 0, 50_000_000_000, [0u8; 32]);
    let (m33_pk, m33_bump) =
        derive_pda(&[SEED_MARKET_STATE, &micro_id.to_le_bytes()], &ID).unwrap();
    let (s33_pk, s33_bump) = derive_pda(&[SEED_SLAB, &micro_id.to_le_bytes()], &ID).unwrap();
    let (v33_pk, v33_bump) =
        derive_pda(&[SEED_MARKET_VAULT, &micro_id.to_le_bytes()], &ID).unwrap();
    let m33_acct = SvmTestAccount::new(m33_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let s33_acct = SvmTestAccount::new(s33_pk, ID, false, true, 10_000_000, ORDERBOOK_SLAB_SIZE);
    let v33_acct = make_spl_vault_acct(v33_pk, [4u8; 32], m33_pk);
    let n1 = encode_instruction_with_opcode(
        InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: micro_id,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 255,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            bump: m33_bump,
            vault_bump: v33_bump,
            slab_bump: s33_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 100,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 10_000_000_000,
            resolution_spec_hash: [0x33; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    let dummy_pyth = SvmTestAccount::new([0x88; 32], [0u8; 32], false, false, 1, 0);
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            m33_acct.as_account_info(),
            s33_acct.as_account_info(),
            v33_acct.as_account_info(),
            dummy_pyth.as_account_info(),
        ],
        &ix_buf[..n1],
    )
    .unwrap();
    {
        let m = m33_acct.write_pod_mut::<MarketState>();
        m._pad_dcr = MICRO_FLAG_ISOLATED as u16;
        m.market_status = MARKET_STATUS_RESOLVED;
        let s = s33_acct.write_pod_mut::<OrderbookSlab>();
        s.header.set_micro_creator_margin_prefix(u64::from_le_bytes(
            creator_m.key()[0..8].try_into().unwrap(),
        ));
    }
    let recip = SvmTestAccount::new([0x98u8; 32], [0u8; 32], false, true, 1_000, 0);
    let n9_m33 = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_MARKET_AND_SLAB,
            outcome_idx: 0,
            market_id: micro_id,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    // Micro creator closes market 33 passing BOTH live vaults as trailing accounts -> NEITHER vault's VaR may change!
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            recip.as_account_info(),
            m33_acct.as_account_info(),
            s33_acct.as_account_info(),
            creator_m.as_account_info(),
            mlp_acct.as_account_info(),
            tail_acct.as_account_info(),
        ],
        &ix_buf[..n9_m33],
    )
    .unwrap();
    assert_eq!(
        mlp_acct
            .read_pod::<LiquidityVault>()
            .market_exposure_micro_usdc[1],
        20_000_000
    );
    assert_eq!(
        tail_acct
            .read_pod::<LiquidityVault>()
            .locked_exposure_micro_usdc,
        50_000_000
    );
    assert_eq!(
        tail_acct
            .read_pod::<LiquidityVault>()
            .market_exposure_micro_usdc[1],
        50_000_000
    );

    // 2. Wiped-out BackstopMlpVault recovery via `0x05 VAULT_EXT_RESET_WIPED_SHARES`:
    {
        let mv = mlp_acct.write_pod_mut::<LiquidityVault>();
        mv.total_equity_micro_usdc = 0;
        assert!(mv.total_lp_shares > 0);
    }
    let mut reset_buf = [0u8; 256];
    let n_base = encode_instruction_with_opcode(
        InstructionOpcode::InitOrFundLiquidityVault,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: mlp_bump,
            market_id: 0,
            max_single_market_cap_bps: 2_000,
            max_group_cap_bps: 5_000,
            max_utilization_bps: 8_000,
            cooldown_seconds: 100,
            deposit_amount_micro_usdc: 0,
        },
        &mut reset_buf,
    )
    .unwrap();
    let reset_ext = VaultWithdrawExt {
        is_withdraw: VAULT_EXT_RESET_WIPED_SHARES,
        _pad: [0; 7],
    };
    reset_buf[n_base..n_base + 8].copy_from_slice(unsafe {
        core::slice::from_raw_parts(&reset_ext as *const VaultWithdrawExt as *const u8, 8)
    });
    // Stranger rejected!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                creator_acct.as_account_info(),
                env.global_acct.as_account_info(),
                mlp_acct.as_account_info(),
            ],
            &reset_buf[..n_base + 8],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Admin succeeds -> share_epoch == 1, total_lp_shares == 0!
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mlp_acct.as_account_info(),
        ],
        &reset_buf[..n_base + 8],
    )
    .unwrap();
    assert_eq!(mlp_acct.read_pod::<LiquidityVault>().share_epoch(), 1);
    assert_eq!(mlp_acct.read_pod::<LiquidityVault>().total_lp_shares, 0);

    // 3. Promoted `CompactBinarySlab` close ordering (`0x09`):
    //    `CLOSE_TARGET_HYPER_MARKET` rejects while promoted slab exists; closing Mode B slab
    //    clears `hm.promoted_clob_mask`, and THEN `CLOSE_TARGET_HYPER_MARKET` succeeds!
    let ev_id = 777u32;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &ev_id.to_le_bytes()], &ID).unwrap();
    let (cpos_pk, _) = derive_pda(
        &[
            SEED_HYPER_POS,
            &ev_id.to_le_bytes(),
            creator_pk.as_slice(),
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let cpos_acct = SvmTestAccount::new(
        cpos_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(2, (b_micro as i128) << 64).unwrap() + 1_000_000;
    let n6 = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id: ev_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 2,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 10,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x77; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            creator_m.as_account_info(),
            cpos_acct.as_account_info(),
        ],
        &ix_buf[..n6],
    )
    .unwrap();
    let promoter_pk = [0x44u8; 32];
    let promoter_acct = SvmTestAccount::new(promoter_pk, [0u8; 32], true, true, 10_000_000, 0);
    let (promo_pk, promo_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &ev_id.to_le_bytes(), &[0u8]], &ID).unwrap();
    let promo_acct = SvmTestAccount::new(promo_pk, ID, false, true, 7_000_000, COMPACT_SLAB_SIZE);
    let n7_b = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: 0,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: 0,
            slab_bump: promo_bump,
            outcome_idx: 0,
            hyper_event_id: ev_id,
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
            resolution_spec_hash: [0x77; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            promoter_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
        ],
        &ix_buf[..n7_b],
    )
    .unwrap();
    // Mark HyperSimplexMarket resolved & drained
    {
        let hm = hm_acct.write_pod_mut::<HyperSimplexMarket>();
        hm.market_status = MARKET_STATUS_RESOLVED;
        hm.winner_idx = 0;
        hm.total_lp_shares = 0;
        hm.redeemed_payout_micro_usdc = hm.total_minted_micro_sets;
    }
    let n9_hm = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_HYPER_MARKET,
            outcome_idx: 0,
            market_id: 0,
            event_id: ev_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    // Creator CANNOT close HyperSimplexMarket before Mode B promoted slab is closed!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                creator_acct.as_account_info(),
                recip.as_account_info(),
                hm_acct.as_account_info(),
            ],
            &ix_buf[..n9_hm],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MarketNotActive as u32)
    );
    // Promoter closes Mode B promoted slab -> clears bit 0 in `hm.promoted_clob_mask`!
    let n9_promo = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_COMPACT_SLAB,
            outcome_idx: 0,
            market_id: 0,
            event_id: ev_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            promoter_acct.as_account_info(),
            recip.as_account_info(),
            promo_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n9_promo],
    )
    .unwrap();
    assert_eq!(promo_acct.lamports(), 0);
    assert_eq!(
        hm_acct.read_pod::<HyperSimplexMarket>().promoted_clob_mask,
        0
    );
    // Now Creator closes HyperSimplexMarket cleanly!
    let n9_hm2 = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_HYPER_MARKET,
            outcome_idx: 0,
            market_id: 0,
            event_id: ev_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            recip.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n9_hm2],
    )
    .unwrap();
    assert_eq!(hm_acct.lamports(), 0);

    // 4. `0x4A` standalone eviction order bug: unfillable maker Bob (at 50c) listed AFTER valid maker Charlie (at 51c)
    //    MUST evict Bob AND fill Charlie in a single `0x4A` tx instead of reverting!
    let sm_id = 0x8000u16 + 778u16;
    let (sm_pk, sm_bump) = derive_pda(&[SEED_MARKET_STATE, &sm_id.to_le_bytes()], &ID).unwrap();
    let (cs_pk, cs_bump) = derive_pda(&[SEED_COMPACT_SLAB, &sm_id.to_le_bytes()], &ID).unwrap();
    let sm_acct = SvmTestAccount::new(sm_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let cs_acct = SvmTestAccount::new(cs_pk, ID, false, true, 7_000_000, COMPACT_SLAB_SIZE);
    let n7_a = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: sm_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: sm_bump,
            slab_bump: cs_bump,
            outcome_idx: 0,
            hyper_event_id: 0,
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
            resolution_spec_hash: [0x78; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            creator_m.as_account_info(),
        ],
        &ix_buf[..n7_a],
    )
    .unwrap();

    let bob_pk = [0x51u8; 32];
    let bob_acct = SvmTestAccount::new(bob_pk, [0u8; 32], true, true, 10_000_000, 0);
    let bob_m = make_margin_acct(bob_pk, 0, 50_000_000, [0u8; 32]);
    let charlie_pk = [0x52u8; 32];
    let charlie_acct = SvmTestAccount::new(charlie_pk, [0u8; 32], true, true, 10_000_000, 0);
    let charlie_m = make_margin_acct(charlie_pk, 0, 50_000_000, [0u8; 32]);
    let taker_pk = [0x53u8; 32];
    let taker_acct = SvmTestAccount::new(taker_pk, [0u8; 32], true, true, 10_000_000, 0);
    let taker_m = make_margin_acct(taker_pk, 0, 50_000_000, [0u8; 32]);

    // Bob places BUY NO @ 50c (canonical ask YES @ 50c); Charlie places BUY NO @ 49c (canonical ask YES @ 51c)
    let n33_bob = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 1,
            price_cents: 50,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 1,
            client_id: 1,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            bob_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            bob_m.as_account_info(),
        ],
        &ix_buf[..n33_bob],
    )
    .unwrap();
    let n33_ch = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 1,
            price_cents: 49,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 2,
            client_id: 2,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            charlie_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            charlie_m.as_account_info(),
        ],
        &ix_buf[..n33_ch],
    )
    .unwrap();
    // Fill all 8 outcome slots on Bob so Bob's resting BUY NO order @ 50c becomes unfillable!
    {
        let bm = bob_m.write_pod_mut::<MarginAccount>();
        for (s, pos) in bm.outcome_positions.iter_mut().take(8).enumerate() {
            pos.market_id = 900 + s as u16;
            pos.yes_lots = 1;
            pos.is_active = 1;
        }
        bm.sync_active_masks();
    }
    // Taker buys 2 YES up to 55c passing makers in `[Charlie, Bob]` order (Bob AFTER Charlie!)
    let n4a = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteCompactSlabTrade,
        &CompactSlabTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_cents: 55,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 2,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            taker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            taker_m.as_account_info(),
            charlie_m.as_account_info(), // Charlie FIRST
            bob_m.as_account_info(),     // unfillable Bob SECOND
        ],
        &ix_buf[..n4a],
    )
    .unwrap();
    // Bob was evicted & refunded; Charlie's 2 lots @ 51c filled cleanly!
    assert_eq!(bob_m.read_pod::<MarginAccount>().open_order_count, 0);
    assert_eq!(
        bob_m.read_pod::<MarginAccount>().usdc_balance_micro,
        50_000_000
    );
    assert_eq!(
        cs_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .active_order_count,
        0
    );
    assert_eq!(sm_acct.read_pod::<MarketState>().vault_minted_pairs_lots, 2);
}

/// Round-3 Final Sign-Off Program Regressions (real `process_instruction`):
/// - `NEW-P0-1`: `0x4A` Mode A & Mode B reject duplicate maker `MarginAccount` / `HyperSimplexPosition` aliases!
/// - `NEW-P0-2`: `0x04` always binds `accounts[4]` to `global.insurance_vault`, AND pre-grad -> `0x47:0` graduate
///   -> `0x04` sweep keeps `global.protocol_usdc_float` strictly exact!
/// - `NEW-P1-2`: `0x14` rejects stranger while active, allows permissionless cancel post-resolution / post-elimination!
/// - `NEW-P1-4`: `0x34` & `0x48` reject bogus non-zero `pos_bump` and persist canonical `pos_bump` when `0`!
/// - `NEW-P1-5`: `0x07` Mode A rejects non-admin `market_id < 0x8000`, allows non-admin `>= 0x8000` and admin `< 0x8000`!
/// - `NEW-P2-2`: `0x09 CLOSE_TARGET_HYPER_POSITION` blocks creator close with parent market while bond/fee > 0,
///   AND post-resolution `0x49` refunds creator bond/fee even if `creator_pos` was previously closed!
/// - `NEW-P2-6`: `0x23` SPL-custody slash skips self-transfer when `market.usdc_vault == global.insurance_vault`!
/// - `NEW-P2-7`: `0x06` & `0x07` Mode A reject trading delegates (`verify_strict_margin_owner`)!
#[test]
fn test_round3_all_program_regressions_p0_1_p0_2_p1_2_p1_4_p1_5_p2_2_p2_6_p2_7() {
    let env = setup_env(1_750_000_000);
    let expiry_ts = env.now_ts + 86_400;
    let mut ix_buf = [0u8; 512];

    let creator_pk = [0xA1; 32];
    let delegate_pk = [0xA2; 32];
    let maker_pk = [0xA3; 32];
    let taker_pk = [0xA4; 32];
    let stranger_pk = [0xA5; 32];

    let creator_acct = SvmTestAccount::new(creator_pk, [0u8; 32], true, true, 50_000_000, 0);
    let delegate_acct = SvmTestAccount::new(delegate_pk, [0u8; 32], true, true, 50_000_000, 0);
    let maker_acct = SvmTestAccount::new(maker_pk, [0u8; 32], true, true, 50_000_000, 0);
    let taker_acct = SvmTestAccount::new(taker_pk, [0u8; 32], true, true, 50_000_000, 0);
    let stranger_acct = SvmTestAccount::new(stranger_pk, [0u8; 32], true, true, 50_000_000, 0);
    let recip = SvmTestAccount::new([0xA6; 32], [0u8; 32], false, true, 1_000, 0);

    let creator_m = make_margin_acct(creator_pk, 0, 500_000_000_000, delegate_pk);
    let maker_m = make_margin_acct(maker_pk, 0, 100_000_000_000, [0u8; 32]);
    let taker_m = make_margin_acct(taker_pk, 0, 100_000_000_000, [0u8; 32]);
    let admin_m = make_margin_acct(env.admin_pk, 0, 100_000_000_000, [0u8; 32]);

    // ------------------------------------------------------------------------
    // 1. NEW-P1-5 + NEW-P2-7: `0x07` Mode A core-ID squatting & delegate rejection
    // ------------------------------------------------------------------------
    let core_id = 555u16;
    let (core_m_pk, core_m_bump) =
        derive_pda(&[SEED_MARKET_STATE, &core_id.to_le_bytes()], &ID).unwrap();
    let (core_cs_pk, core_cs_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &core_id.to_le_bytes()], &ID).unwrap();
    let core_m_acct = SvmTestAccount::new(core_m_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let core_cs_acct =
        SvmTestAccount::new(core_cs_pk, ID, false, true, 7_000_000, COMPACT_SLAB_SIZE);
    let n7_core = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: core_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: core_m_bump,
            slab_bump: core_cs_bump,
            outcome_idx: 0,
            hyper_event_id: 0,
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 20,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 5_000,
            creator_subaccount_id: 0,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 0,
            upper_strike_micro_usdc: 0,
            bond_micro_usdc: 0,
            amm_initial_l_lots: 0,
            resolution_spec_hash: [0x11; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    // Non-admin squatting core ID < 0x8000 MUST reject!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                creator_acct.as_account_info(),
                env.global_acct.as_account_info(),
                core_m_acct.as_account_info(),
                core_cs_acct.as_account_info(),
                creator_m.as_account_info(),
            ],
            &ix_buf[..n7_core],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Admin CAN initialize core ID < 0x8000!
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            core_m_acct.as_account_info(),
            core_cs_acct.as_account_info(),
            admin_m.as_account_info(),
        ],
        &ix_buf[..n7_core],
    )
    .unwrap();

    // Non-admin micro ID >= 0x8000: delegate MUST fail (`NEW-P2-7`), strict owner MUST succeed!
    let micro_id = 0x8123u16;
    let (sm_pk, sm_bump) = derive_pda(&[SEED_MARKET_STATE, &micro_id.to_le_bytes()], &ID).unwrap();
    let (cs_pk, cs_bump) = derive_pda(&[SEED_COMPACT_SLAB, &micro_id.to_le_bytes()], &ID).unwrap();
    let sm_acct = SvmTestAccount::new(sm_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let cs_acct = SvmTestAccount::new(cs_pk, ID, false, true, 7_000_000, COMPACT_SLAB_SIZE);
    let n7_micro = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: micro_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: sm_bump,
            slab_bump: cs_bump,
            outcome_idx: 0,
            hyper_event_id: 0,
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 50,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 5_000,
            creator_subaccount_id: 0,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 0,
            upper_strike_micro_usdc: 0,
            bond_micro_usdc: 0,
            amm_initial_l_lots: 0,
            resolution_spec_hash: [0x22; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sm_acct.as_account_info(),
                cs_acct.as_account_info(),
                creator_m.as_account_info(),
            ],
            &ix_buf[..n7_micro],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            creator_m.as_account_info(),
        ],
        &ix_buf[..n7_micro],
    )
    .unwrap();

    // ------------------------------------------------------------------------
    // 2. NEW-P0-1 (Mode A) + NEW-P0-2 (pre-grad compact slab float isolation + 0x04 vault binding)
    //    + NEW-P1-2 (Mode A permissionless cancel after resolution)
    // ------------------------------------------------------------------------
    let n33_a = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 1, // Buy NO @ 50c -> canonical Ask YES @ 50c
            price_cents: 50,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 100,
            client_id: 11,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            maker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            maker_m.as_account_info(),
        ],
        &ix_buf[..n33_a],
    )
    .unwrap();

    // Duplicate maker in `0x4A` Mode A MUST reject with `DuplicateAccountAlias`!
    let n4a_a = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteCompactSlabTrade,
        &CompactSlabTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_cents: 55,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 20,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                taker_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sm_acct.as_account_info(),
                cs_acct.as_account_info(),
                taker_m.as_account_info(),
                maker_m.as_account_info(),
                maker_m.as_account_info(), // DUPLICATE MAKER ALIAS!
            ],
            &ix_buf[..n4a_a],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DuplicateAccountAlias as u32)
    );

    // Legit unique-maker trade accrues protocol fee on pre-grad compact slab WITHOUT touching Core float!
    {
        let g = env.global_acct.write_pod_mut::<GlobalConfig>();
        g.add_protocol_usdc_float_micro(50_000_000); // $50 Core baseline
    }
    let float_pre_4a = env
        .global_acct
        .read_pod::<GlobalConfig>()
        .protocol_usdc_float_micro();
    process_instruction(
        &ID,
        &[
            taker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            taker_m.as_account_info(),
            maker_m.as_account_info(),
        ],
        &ix_buf[..n4a_a],
    )
    .unwrap();
    let accrued_pre_grad_fee = sm_acct.read_pod::<MarketState>().protocol_fee_micro_usdc();
    assert!(accrued_pre_grad_fee > 0);
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        float_pre_4a
    );

    // `0x04` sweep MUST bind `accounts[4]` to `global.insurance_vault` (rejecting even `mkt.usdc_vault` when distinct!)
    // AND MUST NOT over-debit Core `protocol_usdc_float` when sweeping pre-grad micro fees!
    let ins_vault_pk = env.global_acct.read_pod::<GlobalConfig>().insurance_vault;
    {
        let m = sm_acct.write_pod_mut::<MarketState>();
        m.usdc_vault = [0x99; 32]; // Distinct from `global.insurance_vault`!
    }
    let wrong_mkt_vault =
        SvmTestAccount::new([0x99; 32], SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    let real_ins_vault =
        SvmTestAccount::new(ins_vault_pk, SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    let treasury_ata =
        SvmTestAccount::new([0x88; 32], SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    real_ins_vault.data_mut()[64..72].copy_from_slice(&1_000_000_000_000u64.to_le_bytes());
    let spl_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let n4_sweep = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                env.admin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.tl_acct.as_account_info(),
                sm_acct.as_account_info(),
                wrong_mkt_vault.as_account_info(), // Passing mkt.usdc_vault != insurance_vault MUST fail!
                treasury_ata.as_account_info(),
                spl_prog.as_account_info(),
            ],
            &ix_buf[..n4_sweep],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Passing `global.insurance_vault` succeeds & preserves Core `protocol_usdc_float` strictly unchanged!
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.tl_acct.as_account_info(),
            sm_acct.as_account_info(),
            real_ins_vault.as_account_info(),
            treasury_ata.as_account_info(),
            spl_prog.as_account_info(),
        ],
        &ix_buf[..n4_sweep],
    )
    .unwrap();
    assert_eq!(
        sm_acct.read_pod::<MarketState>().protocol_fee_micro_usdc(),
        0
    );
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        float_pre_4a
    );

    // NEW-P1-2 (Mode A): Stranger CANNOT cancel maker's remaining 80-lot resting order while active,
    // CAN cancel permissionlessly once market is RESOLVED (refunding strictly to maker_m)!
    let n14_a = encode_instruction_with_opcode(
        InstructionOpcode::CancelCompactSlabOrder,
        &CancelCompactOrderArgs {
            order_slot_idx: 0,
            order_id: 11,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                stranger_acct.as_account_info(),
                sm_acct.as_account_info(),
                cs_acct.as_account_info(),
                maker_m.as_account_info(),
            ],
            &ix_buf[..n14_a],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    let maker_usdc_pre_cancel = maker_m.read_pod::<MarginAccount>().usdc_balance_micro;
    sm_acct.write_pod_mut::<MarketState>().market_status = MARKET_STATUS_RESOLVED;
    process_instruction(
        &ID,
        &[
            stranger_acct.as_account_info(),
            sm_acct.as_account_info(),
            cs_acct.as_account_info(),
            maker_m.as_account_info(),
        ],
        &ix_buf[..n14_a],
    )
    .unwrap();
    assert_eq!(
        cs_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .active_order_count,
        0
    );
    assert_eq!(
        maker_m.read_pod::<MarginAccount>().usdc_balance_micro,
        maker_usdc_pre_cancel + 40_000_000 // 80 lots * 50c refunded strictly to maker_m!
    );

    // ------------------------------------------------------------------------
    // 3. NEW-P0-2 (Graduation `0x47:0` -> `protocol_usdc_float` handoff + `0x04` sweep)
    // ------------------------------------------------------------------------
    let grad_id = 0x8200u16;
    let (gm_pk, gm_bump) = derive_pda(&[SEED_MARKET_STATE, &grad_id.to_le_bytes()], &ID).unwrap();
    let (gs_pk, gs_bump) = derive_pda(&[SEED_SLAB, &grad_id.to_le_bytes()], &ID).unwrap();
    let gm_acct = SvmTestAccount::new(gm_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let gs_acct = SvmTestAccount::new(gs_pk, ID, false, true, 7_000_000, ORDERBOOK_SLAB_SIZE);
    {
        let m = gm_acct.write_pod_mut::<MarketState>();
        let s = gs_acct.write_pod_mut::<OrderbookSlab>();
        m.discriminator = meridian_core::DISC_MARKET_STATE;
        m.market_id = grad_id;
        m.instrument_kind = INSTRUMENT_LINEAR_PERP;
        m.market_status = MARKET_STATUS_ACTIVE;
        m.resolution_kind = RESOLUTION_PERPETUAL;
        m.bump = gm_bump;
        m.orderbook_slab = gs_pk;
        m.usdc_vault = ins_vault_pk;
        m.last_lazer_ts_us = (env.now_ts as u64) * 1_000_000;
        m.d_eff_micro_usdc = 60_000_000_000;
        m.add_protocol_fee_micro_usdc(15_000_000); // $15 pre-grad fees (not yet in global float)
        s.header.discriminator = meridian_core::DISC_ORDERBOOK_SLAB;
        s.header.market_id = grad_id;
        s.header.market_key = gm_pk;
        s.header.bump = gs_bump;
        meridian_core::state::set_micro_mode(m, &mut s.header, MICRO_FLAG_ISOLATED);
        s.header.set_micro_grad_ckpt_count(MICRO_GRAD_MIN_CKPTS);
        s.header
            .set_micro_cum_real_fees_micro(MICRO_GRAD_MIN_REAL_FEES_MICRO);
    }
    let float_pre_grad = env
        .global_acct
        .read_pod::<GlobalConfig>()
        .protocol_usdc_float_micro();
    let grad_sysvar = make_grad_neff_sysvar(&gm_pk, grad_id, 1_500, env.now_ts);
    let n47_grad = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs::with_grad_dispersion(0, 1_500, env.now_ts),
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            stranger_acct.as_account_info(),
            env.global_acct.as_account_info(),
            gm_acct.as_account_info(),
            gs_acct.as_account_info(),
            grad_sysvar.as_account_info(),
        ],
        &ix_buf[..n47_grad],
    )
    .unwrap();
    // Graduation transfers the $15 accumulated pre-grad fees into `global.protocol_usdc_float`!
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        float_pre_grad + 15_000_000
    );
    // Sweeping the graduated market via `0x04` returns `protocol_usdc_float` to EXACT `float_pre_grad`!
    let n4_sweep2 = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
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
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.tl_acct.as_account_info(),
            gm_acct.as_account_info(),
            real_ins_vault.as_account_info(),
            treasury_ata.as_account_info(),
            spl_prog.as_account_info(),
        ],
        &ix_buf[..n4_sweep2],
    )
    .unwrap();
    assert_eq!(
        gm_acct.read_pod::<MarketState>().protocol_fee_micro_usdc(),
        0
    );
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        float_pre_grad
    );

    // ------------------------------------------------------------------------
    // 4. NEW-P2-7 (0x06 delegate rejection) + NEW-P1-4 (0x34 & 0x48 canonical pos_bump)
    //    + NEW-P0-1 (Mode B duplicate maker alias) + NEW-P1-2 (Mode B permissionless cancel)
    //    + NEW-P2-2 (creator bond/fee guard & closed-pos 0x49 recovery)
    // ------------------------------------------------------------------------
    let ev_id = 9401u32;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &ev_id.to_le_bytes()], &ID).unwrap();
    let (cr_hp_pk, _cr_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &ev_id.to_le_bytes(),
            &creator_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (mk_hp_pk, mk_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &ev_id.to_le_bytes(),
            &maker_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (tk_hp_pk, tk_hp_bump) = derive_pda(
        &[
            SEED_HYPER_POS,
            &ev_id.to_le_bytes(),
            &taker_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let cr_hp_acct = SvmTestAccount::new(
        cr_hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let mk_hp_acct = SvmTestAccount::new(
        mk_hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let tk_hp_acct = SvmTestAccount::new(
        tk_hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );

    let b_micro = 50_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(3, (b_micro as i128) << 64).unwrap();
    let n6 = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id: ev_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 30,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 10_000_000,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x33; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    // NEW-P2-7: delegate (even with matching subaccount_id == 0!) MUST be rejected on `0x06`!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                delegate_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                creator_m.as_account_info(),
                cr_hp_acct.as_account_info(),
            ],
            &ix_buf[..n6],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Strict owner succeeds!
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            creator_m.as_account_info(),
            cr_hp_acct.as_account_info(),
        ],
        &ix_buf[..n6],
    )
    .unwrap();

    // NEW-P1-4 (`0x34`): bogus non-zero `pos_bump` rejected; `pos_bump == 0` persists canonical `mk_hp_bump`!
    let bogus_mk_bump = if mk_hp_bump == 255 {
        254
    } else {
        mk_hp_bump + 1
    };
    let n34_bad = encode_instruction_with_opcode(
        InstructionOpcode::ManageHyperSimplexLiquidity,
        &HyperSimplexLpArgs {
            is_deposit: 1,
            pos_bump: bogus_mk_bump,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: 5_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                maker_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                maker_m.as_account_info(),
                mk_hp_acct.as_account_info(),
            ],
            &ix_buf[..n34_bad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    let n34_zero = encode_instruction_with_opcode(
        InstructionOpcode::ManageHyperSimplexLiquidity,
        &HyperSimplexLpArgs {
            is_deposit: 1,
            pos_bump: 0, // Omitted bump -> MUST persist canonical `mk_hp_bump`!
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: 5_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            maker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            maker_m.as_account_info(),
            mk_hp_acct.as_account_info(),
        ],
        &ix_buf[..n34_zero],
    )
    .unwrap();
    assert_eq!(
        mk_hp_acct.read_pod::<HyperSimplexPosition>().bump,
        mk_hp_bump
    );

    // NEW-P1-4 (`0x48`): bogus non-zero `pos_bump` rejected; `pos_bump == 0` persists canonical `tk_hp_bump`!
    let bogus_tk_bump = if tk_hp_bump == 255 {
        254
    } else {
        tk_hp_bump + 1
    };
    let n48_bad = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteHyperSimplexTrade,
        &HyperSimplexTradeArgs {
            outcome_idx: 2,
            side: 1,
            is_no: 0,
            pos_bump: bogus_tk_bump,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 5_000_000,
            limit_usdc_micro: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                taker_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                taker_m.as_account_info(),
                tk_hp_acct.as_account_info(),
            ],
            &ix_buf[..n48_bad],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    let n48_zero = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteHyperSimplexTrade,
        &HyperSimplexTradeArgs {
            outcome_idx: 2,
            side: 1,
            is_no: 0,
            pos_bump: 0,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 5_000_000,
            limit_usdc_micro: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            taker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            taker_m.as_account_info(),
            tk_hp_acct.as_account_info(),
        ],
        &ix_buf[..n48_zero],
    )
    .unwrap();
    assert_eq!(
        tk_hp_acct.read_pod::<HyperSimplexPosition>().bump,
        tk_hp_bump
    );

    // Promote outcome 2 -> place resting bid from maker -> test NEW-P0-1 (Mode B duplicate alias)
    // and NEW-P1-2 (Mode B permissionless cancel after outcome 2 elimination)!
    let (promo_pk, promo_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &ev_id.to_le_bytes(), &[2u8]], &ID).unwrap();
    let promo_acct = SvmTestAccount::new(promo_pk, ID, false, true, 7_000_000, COMPACT_SLAB_SIZE);
    let n7_b = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: 0,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: 0,
            slab_bump: promo_bump,
            outcome_idx: 2,
            hyper_event_id: ev_id,
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 0,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 0,
            creator_subaccount_id: 0,
            expiry_ts_s: 0,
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
            creator_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
        ],
        &ix_buf[..n7_b],
    )
    .unwrap();

    let n33_b = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1, // Bid YES_2 @ 30c
            is_no: 0,
            price_cents: 30,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 4,
            client_id: 77,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            maker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
            maker_m.as_account_info(),
            mk_hp_acct.as_account_info(),
        ],
        &ix_buf[..n33_b],
    )
    .unwrap();

    // NEW-P0-1 (Mode B): duplicate `(maker_m, mk_hp_acct)` MUST reject with `DuplicateAccountAlias`!
    let n4a_b = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteCompactSlabTrade,
        &CompactSlabTradeArgs {
            side: 0, // Sell YES_2
            is_no: 0,
            limit_price_cents: 25,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 2,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                taker_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                promo_acct.as_account_info(),
                taker_m.as_account_info(),
                tk_hp_acct.as_account_info(),
                maker_m.as_account_info(),
                mk_hp_acct.as_account_info(),
                maker_m.as_account_info(),    // DUPLICATE MAKER!
                mk_hp_acct.as_account_info(), // DUPLICATE POS!
            ],
            &ix_buf[..n4a_b],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DuplicateAccountAlias as u32)
    );

    // NEW-P1-2 (Mode B): Stranger CANNOT cancel while outcome 2 is active,
    // CAN cancel permissionlessly once outcome 2 is eliminated!
    let n14_b = encode_instruction_with_opcode(
        InstructionOpcode::CancelCompactSlabOrder,
        &CancelCompactOrderArgs {
            order_slot_idx: 0,
            order_id: 77,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                stranger_acct.as_account_info(),
                hm_acct.as_account_info(),
                promo_acct.as_account_info(),
                maker_m.as_account_info(),
                mk_hp_acct.as_account_info(),
            ],
            &ix_buf[..n14_b],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Eliminate outcome 2 via council (`dcr_council_merkle_root == sha256(b"MERIDIAN_COUNCIL_LEAF_V1" || admin_pk)`)
    {
        let root = sha256_bytes(&[b"MERIDIAN_COUNCIL_LEAF_V1", &env.admin_pk]);
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .dcr_council_merkle_root = root;
    }
    let n8_elim = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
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
    ix_buf[n8_elim] = 0; // depth 0 Merkle proof
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n8_elim + 1],
    )
    .unwrap();
    // Now stranger CAN cancel maker's resting bid on eliminated outcome 2, refunding strictly to maker_m!
    let mk_usdc_before = maker_m.read_pod::<MarginAccount>().usdc_balance_micro;
    let n14_b2 = encode_instruction_with_opcode(
        InstructionOpcode::CancelCompactSlabOrder,
        &CancelCompactOrderArgs {
            order_slot_idx: 0,
            order_id: 77,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            stranger_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
            maker_m.as_account_info(),
            mk_hp_acct.as_account_info(),
        ],
        &ix_buf[..n14_b2],
    )
    .unwrap();
    assert_eq!(
        promo_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .active_order_count,
        0
    );
    assert_eq!(
        maker_m.read_pod::<MarginAccount>().usdc_balance_micro,
        mk_usdc_before + 1_200_000 // 4 lots * 30c
    );

    // NEW-P2-2: Creator withdraws LP pre-resolution -> `0x09 CLOSE_TARGET_HYPER_POSITION` WITH parent
    // market rejects while `creator_bond > 0`; AND even if creator closed `cr_hp_acct` with 3-account `0x09`,
    // post-resolution `0x49` STILL refunds `creator_bond + creator_fee` and unblocks `0x09 CLOSE_TARGET_HYPER_MARKET`!
    // Give creator zero LP shares and zero shares while keeping creator_bond > 0
    {
        let cp = cr_hp_acct.write_pod_mut::<HyperSimplexPosition>();
        let hm = hm_acct.write_pod_mut::<HyperSimplexMarket>();
        hm.total_lp_shares -= cp.lp_shares;
        cp.lp_shares = 0;
        cp.yes_micro = [0; 64];
        cp.active_mask = 0;
        hm.creator_fee_micro_usdc = 500_000;
    }
    let n9_hp = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_HYPER_POSITION,
            outcome_idx: 0,
            market_id: 0,
            event_id: ev_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    // Passing parent `hm_acct` at accounts[3] blocks premature closure while creator bond/fee > 0!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                creator_acct.as_account_info(),
                recip.as_account_info(),
                cr_hp_acct.as_account_info(),
                hm_acct.as_account_info(),
            ],
            &ix_buf[..n9_hp],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MarketNotActive as u32)
    );
    // Suppose creator closed `cr_hp_acct` via legacy 3-account `0x09` BEFORE resolution:
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            recip.as_account_info(),
            cr_hp_acct.as_account_info(),
        ],
        &ix_buf[..n9_hp],
    )
    .unwrap();
    assert_eq!(cr_hp_acct.lamports(), 0);
    // Resolve market, then creator calls `0x49` with closed `cr_hp_acct` PDA -> STILL claims creator_bond + creator_fee!
    {
        let hm = hm_acct.write_pod_mut::<HyperSimplexMarket>();
        hm.market_status = MARKET_STATUS_RESOLVED;
        hm.winner_idx = 0;
        hm.total_lp_shares = 0;
        hm.lp_fee_micro_usdc = 0;
        hm.protocol_fee_micro_usdc = 0;
        hm.redeemed_payout_micro_usdc = hm.total_minted_micro_sets;
    }
    let cr_usdc_pre_49 = creator_m.read_pod::<MarginAccount>().usdc_balance_micro;
    let n49 = encode_instruction_with_opcode(
        InstructionOpcode::RedeemHyperSimplexPosition,
        &RedeemHyperSimplexArgs {
            event_id: ev_id,
            subaccount_id: 0,
            _pad: [0; 2],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            hm_acct.as_account_info(),
            creator_m.as_account_info(),
            cr_hp_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n49],
    )
    .unwrap();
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
    assert_eq!(
        creator_m.read_pod::<MarginAccount>().usdc_balance_micro,
        cr_usdc_pre_49 + 10_500_000
    );
    // Close promoted slab then close HyperSimplexMarket cleanly!
    let n9_cs = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_COMPACT_SLAB,
            outcome_idx: 2,
            market_id: 0,
            event_id: ev_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            recip.as_account_info(),
            promo_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n9_cs],
    )
    .unwrap();
    let n9_hm = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_HYPER_MARKET,
            outcome_idx: 0,
            market_id: 0,
            event_id: ev_id,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            recip.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n9_hm],
    )
    .unwrap();
    assert_eq!(hm_acct.lamports(), 0);

    // ------------------------------------------------------------------------
    // 5. NEW-P2-6: `0x23` SPL-custody slashed-bond skips self-transfer when `mkt.usdc_vault == global.insurance_vault`!
    // ------------------------------------------------------------------------
    let spl_id = 0x8333u16;
    let (spl_m_pk, spl_m_bump) =
        derive_pda(&[SEED_MARKET_STATE, &spl_id.to_le_bytes()], &ID).unwrap();
    let (spl_cs_pk, spl_cs_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &spl_id.to_le_bytes()], &ID).unwrap();
    let spl_m_acct = SvmTestAccount::new(spl_m_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let spl_cs_acct = SvmTestAccount::new(spl_cs_pk, ID, false, true, 7_000_000, COMPACT_SLAB_SIZE);
    let n7_spl = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: spl_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: spl_m_bump,
            slab_bump: spl_cs_bump,
            outcome_idx: 0,
            hyper_event_id: 0,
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
            resolution_spec_hash: [0x44; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            creator_acct.as_account_info(),
            env.global_acct.as_account_info(),
            spl_m_acct.as_account_info(),
            spl_cs_acct.as_account_info(),
            creator_m.as_account_info(),
        ],
        &ix_buf[..n7_spl],
    )
    .unwrap();
    assert_eq!(
        spl_m_acct.read_pod::<MarketState>().usdc_vault,
        ins_vault_pk
    );
    // Stage an SPL-custodied disputed DCR state on `spl_m_acct` (proposer challenged by challenger)
    let usdc_mint = env.global_acct.read_pod::<GlobalConfig>().usdc_mint;
    {
        let m = spl_m_acct.write_pod_mut::<MarketState>();
        m.dcr_state = DCR_STATE_CIRCUIT_BREAKER_FROZEN;
        m.bond_in_margin = meridian_core::oracle::BOND_CUSTODY_SPL_VAULT;
        m.dcr_proposer = maker_pk;
        m.dcr_challenger = taker_pk;
        m.proposer_bond_micro_usdc = 50_000_000;
        m.challenger_bond_micro_usdc = 100_000_000;
        m.proposed_outcome_bps = 10_000;
    }
    let maker_ata = SvmTestAccount::new([0xB1; 32], SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    let ins_tok = SvmTestAccount::new(ins_vault_pk, SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    {
        let d = maker_ata.data_mut();
        d[0..32].copy_from_slice(&usdc_mint);
        d[32..64].copy_from_slice(&maker_pk);
    }
    {
        let d = ins_tok.data_mut();
        d[0..32].copy_from_slice(&usdc_mint);
        d[32..64].copy_from_slice(&env.global_acct.key());
        d[64..72].copy_from_slice(&1_000_000_000_000u64.to_le_bytes());
    }
    let n23 = encode_instruction_with_opcode(
        InstructionOpcode::FinalizeDcrResolution,
        &FinalizeDcrArgs {
            mode: 1, // Council uphold proposer -> slashes challenger (50% winner, 50% insurance_vault)
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n23] = 0; // depth 0 Merkle proof for `env.admin_acct`
                     // Accounts[3] == Accounts[5] == `ins_tok` (`insurance_vault`): MUST succeed cleanly without self-transfer!
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            spl_m_acct.as_account_info(),
            ins_tok.as_account_info(),
            maker_ata.as_account_info(),
            ins_tok.as_account_info(),
            spl_cs_acct.as_account_info(), // dummy at [6] or unused
            spl_prog.as_account_info(),
        ],
        &ix_buf[..n23 + 1],
    )
    .unwrap();
    assert_eq!(
        spl_m_acct.read_pod::<MarketState>().market_status,
        MARKET_STATUS_RESOLVED
    );
    assert_eq!(
        spl_m_acct
            .read_pod::<MarketState>()
            .protocol_fee_micro_usdc(),
        50_000_000
    );
}

/// Round-4 Adversarial Regressions:
/// 1. `NEW-P0-2` + `NEW-P1-6` full dollar-scale lifecycle: pre-grad micro-slab accrues sub-dollar
///    fees ($1.55) -> graduates via `0x47:0` -> `0x04` upgrades GlobalConfig to dollar-scale ->
///    partial `0x04` fee sweep ($0.60) -> full `0x04` fee + cashback sweep -> `0x09` close with
///    0 drift in `protocol_usdc_float` and `total_borrowed`!
/// 2. `NEW-P1-2` `0x14` permissionless cancel spoofed-account attack vectors: on an eliminated
///    Hyper-Simplex outcome, a stranger passing their own `MarginAccount` or a spoofed
///    `HyperSimplexPosition` MUST be rejected (refunds go strictly to the true order owner)!
#[test]
fn test_round4_adversarial_dollar_scale_grad_sweep_and_0x14_spoof_guards() {
    use meridian_core::{
        payloads::{
            CancelCompactOrderArgs, CloseAccountArgs, ManageMicroSlabArgs, PlaceCompactOrderArgs,
            ResolveHyperSimplexArgs, UpdateGlobalConfigArgs, CLOSE_TARGET_MARKET_AND_SLAB,
            GOV_ACTION_ENABLE_DOLLAR_SCALE, GOV_ACTION_SWEEP_PROTOCOL_FEES,
            HYPER_RESOLVE_ELIMINATE_OUTCOME,
        },
        state::{
            CompactBinarySlab, GlobalConfig, MarginAccount, MarketState, OrderbookSlab,
            INSTRUMENT_LINEAR_PERP, MARKET_STATUS_ACTIVE, MARKET_STATUS_RESOLVED,
            MICRO_FLAG_ISOLATED, MICRO_GRAD_MIN_CKPTS, MICRO_GRAD_MIN_REAL_FEES_MICRO,
            ORDER_FLAG_POST_ONLY, RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PERPETUAL,
        },
    };
    use meridian_math::lmsr_min_subsidy_micro;

    let env = setup_env(1_760_000_000);
    let expiry_ts = env.now_ts + 86_400;
    let ins_vault_pk = env.global_acct.read_pod::<GlobalConfig>().insurance_vault;
    let real_ins_vault =
        SvmTestAccount::new(ins_vault_pk, SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    real_ins_vault.data_mut()[64..72].copy_from_slice(&100_000_000u64.to_le_bytes());
    let treasury_ata =
        SvmTestAccount::new([0xC8; 32], SPL_TOKEN_PROGRAM_ID, false, true, 1_000, 165);
    let spl_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let recip = SvmTestAccount::new([0xD8; 32], [0u8; 32], false, true, 1_000, 0);
    let mut ix_buf = [0u8; 512];

    // 1. Pre-grad micro-slab accrues $1.55 sub-dollar fees -> graduates (0x47:0) -> upgrades to
    //    dollar-scale (0x04 action 8) -> partial sweep ($0.60) -> full fee + cashback sweep -> 0x09 close!
    {
        let g = env.global_acct.write_pod_mut::<GlobalConfig>();
        g.set_protocol_usdc_float_cents(0);
        g.set_total_borrowed_usdc_cents(0);
    }
    let mkt_id = 0x8401u16;
    let (m_pk, m_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (s_pk, s_bump) = derive_pda(&[SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
    let m_acct = SvmTestAccount::new(m_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let s_acct = SvmTestAccount::new(s_pk, ID, false, true, 7_000_000, ORDERBOOK_SLAB_SIZE);
    {
        let m = m_acct.write_pod_mut::<MarketState>();
        let s = s_acct.write_pod_mut::<OrderbookSlab>();
        m.discriminator = meridian_core::DISC_MARKET_STATE;
        m.market_id = mkt_id;
        m.instrument_kind = INSTRUMENT_LINEAR_PERP;
        m.market_status = MARKET_STATUS_ACTIVE;
        m.resolution_kind = RESOLUTION_PERPETUAL;
        m.bump = m_bump;
        m.orderbook_slab = s_pk;
        m.usdc_vault = ins_vault_pk;
        m.last_lazer_ts_us = (env.now_ts as u64) * 1_000_000;
        m.d_eff_micro_usdc = 60_000_000_000;
        m.add_protocol_fee_micro_usdc(1_550_000); // $1.55 pre-grad fees (isolated from global float)
        s.header.discriminator = meridian_core::DISC_ORDERBOOK_SLAB;
        s.header.market_id = mkt_id;
        s.header.market_key = m_pk;
        s.header.bump = s_bump;
        meridian_core::state::set_micro_mode(m, &mut s.header, MICRO_FLAG_ISOLATED);
        s.header.set_micro_grad_ckpt_count(MICRO_GRAD_MIN_CKPTS);
        s.header
            .set_micro_cum_real_fees_micro(MICRO_GRAD_MIN_REAL_FEES_MICRO);
    }
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        0
    );

    // 1a. Graduate via `0x47:0` -> credits $1.55 (155 cents) into `global.protocol_usdc_float`
    let grad_sysvar = make_grad_neff_sysvar(&m_pk, mkt_id, 1_500, env.now_ts);
    let n47 = encode_instruction_with_opcode(
        InstructionOpcode::ManageMicroSlab,
        &ManageMicroSlabArgs::with_grad_dispersion(0, 1_500, env.now_ts),
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            m_acct.as_account_info(),
            s_acct.as_account_info(),
            grad_sysvar.as_account_info(),
        ],
        &ix_buf[..n47],
    )
    .unwrap();
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        1_550_000
    );

    // 1b. Upgrade GlobalConfig to dollar-scale (`0x04 action 8`) -> 155 cents / 100 = 1 dollar ($1.00)
    let n4_scale = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_ENABLE_DOLLAR_SCALE,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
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
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.tl_acct.as_account_info(),
        ],
        &ix_buf[..n4_scale],
    )
    .unwrap();
    assert!(env
        .global_acct
        .read_pod::<GlobalConfig>()
        .is_dollar_float_scale());
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        1_000_000
    );

    // Add residual perp cashback ($0.75) and resolve market
    {
        let m = m_acct.write_pod_mut::<MarketState>();
        m.add_cashback_pool_micro_usdc(750_000);
        m.market_status = MARKET_STATUS_RESOLVED;
    }

    // 1c. Partial `0x04` sweep of $0.60 (`1_550_000 -> 950_000`): floor(1.55) - floor(0.95) = 1 dollar -> float = 0
    let n4_part = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 600_000,
            pubkey_arg: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.tl_acct.as_account_info(),
            m_acct.as_account_info(),
            real_ins_vault.as_account_info(),
            treasury_ata.as_account_info(),
            spl_prog.as_account_info(),
        ],
        &ix_buf[..n4_part],
    )
    .unwrap();
    assert_eq!(
        m_acct.read_pod::<MarketState>().protocol_fee_micro_usdc(),
        950_000
    );
    assert_eq!(
        m_acct.read_pod::<MarketState>().cashback_pool_micro_usdc(),
        750_000
    );
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        0
    );

    // 1d. Full `0x04` sweep of remaining $0.95 fee + $0.75 cashback -> both hit 0, float stays 0, `0x09` closes cleanly!
    let n4_full = encode_instruction_with_opcode(
        InstructionOpcode::UpdateGlobalConfig,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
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
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.tl_acct.as_account_info(),
            m_acct.as_account_info(),
            real_ins_vault.as_account_info(),
            treasury_ata.as_account_info(),
            spl_prog.as_account_info(),
        ],
        &ix_buf[..n4_full],
    )
    .unwrap();
    assert_eq!(
        m_acct.read_pod::<MarketState>().protocol_fee_micro_usdc(),
        0
    );
    assert_eq!(
        m_acct.read_pod::<MarketState>().cashback_pool_micro_usdc(),
        0
    );
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .protocol_usdc_float_micro(),
        0
    );
    assert_eq!(
        env.global_acct
            .read_pod::<GlobalConfig>()
            .total_borrowed_usdc_micro(),
        0
    );
    assert_eq!(
        u64::from_le_bytes(treasury_ata.data()[64..72].try_into().unwrap()),
        2_300_000
    );
    assert_eq!(
        u64::from_le_bytes(real_ins_vault.data()[64..72].try_into().unwrap()),
        100_000_000 - 2_300_000
    );

    let n9 = encode_instruction_with_opcode(
        InstructionOpcode::CloseAccountRent,
        &CloseAccountArgs {
            target_kind: CLOSE_TARGET_MARKET_AND_SLAB,
            outcome_idx: 0,
            market_id: mkt_id,
            event_id: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            recip.as_account_info(),
            m_acct.as_account_info(),
            s_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n9],
    )
    .unwrap();
    assert_eq!(m_acct.lamports(), 0);
    assert_eq!(s_acct.lamports(), 0);

    // 2. NEW-P1-2 spoofed-owner guards on `0x14` permissionless cancel (eliminated Hyper-Simplex outcome):
    let maker_pk = [0x41u8; 32];
    let stranger_pk = [0x42u8; 32];
    let maker_acct = SvmTestAccount::new(maker_pk, [0u8; 32], true, true, 10_000_000, 0);
    let stranger_acct = SvmTestAccount::new(stranger_pk, [0u8; 32], true, true, 10_000_000, 0);
    let maker_m = make_margin_acct(maker_pk, 0, 100_000_000_000, [0u8; 32]);
    let stranger_m = make_margin_acct(stranger_pk, 0, 100_000_000_000, [0u8; 32]);
    let ev_id = 9502u32;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &ev_id.to_le_bytes()], &ID).unwrap();
    let (mk_hp_pk, _) = derive_pda(
        &[
            SEED_HYPER_POS,
            &ev_id.to_le_bytes(),
            &maker_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (st_hp_pk, _) = derive_pda(
        &[
            SEED_HYPER_POS,
            &ev_id.to_le_bytes(),
            &stranger_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (promo_pk, promo_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &ev_id.to_le_bytes(), &[1u8]], &ID).unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let mk_hp_acct = SvmTestAccount::new(
        mk_hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let st_hp_acct = SvmTestAccount::new(
        st_hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let promo_acct = SvmTestAccount::new(promo_pk, ID, false, true, 7_000_000, COMPACT_SLAB_SIZE);

    let b_micro = 50_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(3, (b_micro as i128) << 64).unwrap();
    let n6 = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id: ev_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 15,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x55; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            maker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            maker_m.as_account_info(),
            mk_hp_acct.as_account_info(),
        ],
        &ix_buf[..n6],
    )
    .unwrap();
    let n7_b = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: 0,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: 0,
            slab_bump: promo_bump,
            outcome_idx: 1,
            hyper_event_id: ev_id,
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 0,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 0,
            creator_subaccount_id: 0,
            expiry_ts_s: 0,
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
            maker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
        ],
        &ix_buf[..n7_b],
    )
    .unwrap();
    let n33 = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 0,
            price_cents: 40,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 5,
            client_id: 88,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            maker_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
            maker_m.as_account_info(),
            mk_hp_acct.as_account_info(),
        ],
        &ix_buf[..n33],
    )
    .unwrap();
    // Initialize stranger's HyperSimplexPosition so spoofed-account tests hit ownership checks (not uninit disc)
    let n48_st = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteHyperSimplexTrade,
        &HyperSimplexTradeArgs {
            outcome_idx: 0,
            side: 1,
            is_no: 0,
            pos_bump: 0,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 1_000_000,
            limit_usdc_micro: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            stranger_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            stranger_m.as_account_info(),
            st_hp_acct.as_account_info(),
        ],
        &ix_buf[..n48_st],
    )
    .unwrap();
    // Eliminate outcome 1 via council
    {
        let root = sha256_bytes(&[b"MERIDIAN_COUNCIL_LEAF_V1", &env.admin_pk]);
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .dcr_council_merkle_root = root;
    }
    let n8_elim = encode_instruction_with_opcode(
        InstructionOpcode::ResolveOrEliminateHyperSimplex,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
            outcome_idx: 1,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n8_elim] = 0;
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
        ],
        &ix_buf[..n8_elim + 1],
    )
    .unwrap();

    let n14 = encode_instruction_with_opcode(
        InstructionOpcode::CancelCompactSlabOrder,
        &CancelCompactOrderArgs {
            order_slot_idx: 0,
            order_id: 88,
        },
        &mut ix_buf,
    )
    .unwrap();
    // Attack A: Stranger passes their OWN (stranger_m, st_hp_acct) to steal maker's $2.00 locked bid -> MUST FAIL!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                stranger_acct.as_account_info(),
                hm_acct.as_account_info(),
                promo_acct.as_account_info(),
                stranger_m.as_account_info(),
                st_hp_acct.as_account_info(),
            ],
            &ix_buf[..n14],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::OrderNotFound as u32)
    );
    // Attack B: Stranger passes maker_m + SPOOFED st_hp_acct -> MUST FAIL PDA check!
    assert!(process_instruction(
        &ID,
        &[
            stranger_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
            maker_m.as_account_info(),
            st_hp_acct.as_account_info(),
        ],
        &ix_buf[..n14],
    )
    .is_err());
    // Legitimate permissionless cancel passing true (maker_m, mk_hp_acct) -> refunds strictly to maker_m!
    let mk_before = maker_m.read_pod::<MarginAccount>().usdc_balance_micro;
    let st_before = stranger_m.read_pod::<MarginAccount>().usdc_balance_micro;
    process_instruction(
        &ID,
        &[
            stranger_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
            maker_m.as_account_info(),
            mk_hp_acct.as_account_info(),
        ],
        &ix_buf[..n14],
    )
    .unwrap();
    assert_eq!(
        promo_acct
            .read_pod::<CompactBinarySlab>()
            .header
            .active_order_count,
        0
    );
    assert_eq!(
        maker_m.read_pod::<MarginAccount>().usdc_balance_micro,
        mk_before + 2_000_000
    );
    assert_eq!(
        stranger_m.read_pod::<MarginAccount>().usdc_balance_micro,
        st_before
    );
}

/// R3-P3 Defense-in-Depth: Spoofed non-PDA `MarketState`, `CompactBinarySlab`, and `OrderbookSlab`
/// accounts (with valid program owner, valid discriminators, AND forged cross-links!) MUST be rejected
/// with `MeridianError::UnauthorizedCaller` (`6013`, from `verify_pda_with_bump`) on `0x33`, `0x4A`
/// (Mode A & Mode B), and `0x13` (`SweepEvictedOrphans`)!
#[test]
fn test_r3_p3_spoofed_pda_rejected_on_0x13_0x33_0x4a() {
    let now_ts = 1_750_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let env = setup_env(now_ts);
    let trader_pk = [0x61; 32];
    let trader_acct = SvmTestAccount::new(trader_pk, [0u8; 32], true, true, 50_000_000, 0);
    let trader_m = make_margin_acct(trader_pk, 0, 50_000_000_000, [0; 32]);
    let mut ix_buf = [0u8; 512];

    // --- 1. Mode A (Standalone `CompactBinarySlab`) on `0x33` and `0x4A` ---
    let mkt_id: u16 = 0x8123;
    let (mkt_pk, mkt_bump) = derive_pda(&[SEED_MARKET_STATE, &mkt_id.to_le_bytes()], &ID).unwrap();
    let (slab_pk, slab_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
    let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let slab_acct = SvmTestAccount::new(slab_pk, ID, false, true, 10_000_000, COMPACT_SLAB_SIZE);
    let n7_a = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: mkt_id,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: mkt_bump,
            slab_bump,
            outcome_idx: 0,
            hyper_event_id: 0,
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 15,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 5_000,
            creator_subaccount_id: 0,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 0,
            upper_strike_micro_usdc: 0,
            bond_micro_usdc: 0,
            amm_initial_l_lots: 0,
            resolution_spec_hash: [0x44; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            env.global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            slab_acct.as_account_info(),
            trader_m.as_account_info(),
        ],
        &ix_buf[..n7_a],
    )
    .unwrap();

    // Clone valid `MarketState` & `CompactBinarySlab` bytes into spoofed non-PDA keys with forged links!
    let spoof_mkt_pk = [0x91; 32];
    let spoof_slab_pk = [0x92; 32];
    let spoof_mkt_acct =
        SvmTestAccount::new(spoof_mkt_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let spoof_slab_acct = SvmTestAccount::new(
        spoof_slab_pk,
        ID,
        false,
        true,
        10_000_000,
        COMPACT_SLAB_SIZE,
    );
    *spoof_mkt_acct.write_pod_mut::<MarketState>() = *mkt_acct.read_pod::<MarketState>();
    *spoof_slab_acct.write_pod_mut::<CompactBinarySlab>() =
        *slab_acct.read_pod::<CompactBinarySlab>();

    let n33 = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 0,
            price_cents: 50,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 2,
            client_id: 1,
        },
        &mut ix_buf,
    )
    .unwrap();
    let mut ix4a_buf = [0u8; 256];
    let n4a = encode_instruction_with_opcode(
        InstructionOpcode::ExecuteCompactSlabTrade,
        &CompactSlabTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_cents: 60,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 1,
        },
        &mut ix4a_buf,
    )
    .unwrap();

    // 1a. Mode A spoofed `MarketState` (with legitimate `slab_acct`) -> InvalidSeeds on `0x33` AND `0x4A`!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                env.global_acct.as_account_info(),
                spoof_mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                trader_m.as_account_info(),
            ],
            &ix_buf[..n33],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                env.global_acct.as_account_info(),
                spoof_mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                trader_m.as_account_info(),
            ],
            &ix4a_buf[..n4a],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // 1b. Mode A legitimate `mkt_acct` forged to point at spoofed `CompactBinarySlab` -> InvalidSeeds on `0x33` AND `0x4A`!
    mkt_acct.write_pod_mut::<MarketState>().orderbook_slab = spoof_slab_pk;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                env.global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                spoof_slab_acct.as_account_info(),
                trader_m.as_account_info(),
            ],
            &ix_buf[..n33],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                env.global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                spoof_slab_acct.as_account_info(),
                trader_m.as_account_info(),
            ],
            &ix4a_buf[..n4a],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // --- 2. Mode B (Promoted HyperSimplex `CompactBinarySlab`) on `0x33` and `0x4A` ---
    let ev_id: u32 = 919;
    let (hm_pk, hm_bump) = derive_pda(&[SEED_HYPER_MARKET, &ev_id.to_le_bytes()], &ID).unwrap();
    let (promo_pk, promo_bump) =
        derive_pda(&[SEED_COMPACT_SLAB, &ev_id.to_le_bytes(), &[0u8]], &ID).unwrap();
    let (hp_pk, _) = derive_pda(
        &[
            SEED_HYPER_POS,
            &ev_id.to_le_bytes(),
            &trader_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let hm_acct = SvmTestAccount::new(hm_pk, ID, false, true, 5_000_000, HYPER_SIMPLEX_MARKET_SIZE);
    let promo_acct = SvmTestAccount::new(promo_pk, ID, false, true, 10_000_000, COMPACT_SLAB_SIZE);
    let hp_acct = SvmTestAccount::new(
        hp_pk,
        ID,
        false,
        true,
        2_000_000,
        HYPER_SIMPLEX_POSITION_SIZE,
    );
    let b_micro = 50_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(3, (b_micro as i128) << 64).unwrap();
    let n6 = encode_instruction_with_opcode(
        InstructionOpcode::InitHyperSimplexMarket,
        &InitHyperSimplexArgs {
            event_id: ev_id,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: hm_bump,
            taker_fee_bps: 15,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x66; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            trader_m.as_account_info(),
            hp_acct.as_account_info(),
        ],
        &ix_buf[..n6],
    )
    .unwrap();
    let n7_b = encode_instruction_with_opcode(
        InstructionOpcode::InitCompactBinaryMarket,
        &InitCompactBinaryArgs {
            market_id: 0,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            market_bump: 0,
            slab_bump: promo_bump,
            outcome_idx: 0,
            hyper_event_id: ev_id,
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 0,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 0,
            creator_subaccount_id: 0,
            expiry_ts_s: 0,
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
            trader_acct.as_account_info(),
            env.global_acct.as_account_info(),
            hm_acct.as_account_info(),
            promo_acct.as_account_info(),
        ],
        &ix_buf[..n7_b],
    )
    .unwrap();

    // Clone promoted slab into spoofed non-PDA key (keeps valid `market_key == hm_pk` & `hyper_event_id == ev_id`!)
    let spoof_promo_acct =
        SvmTestAccount::new([0x93; 32], ID, false, true, 10_000_000, COMPACT_SLAB_SIZE);
    *spoof_promo_acct.write_pod_mut::<CompactBinarySlab>() =
        *promo_acct.read_pod::<CompactBinarySlab>();
    let n33_b = encode_instruction_with_opcode(
        InstructionOpcode::PlaceCompactSlabOrder,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 0,
            price_cents: 40,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 2,
            client_id: 2,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                spoof_promo_acct.as_account_info(),
                trader_m.as_account_info(),
                hp_acct.as_account_info(),
            ],
            &ix_buf[..n33_b],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                env.global_acct.as_account_info(),
                hm_acct.as_account_info(),
                spoof_promo_acct.as_account_info(),
                trader_m.as_account_info(),
                hp_acct.as_account_info(),
            ],
            &ix4a_buf[..n4a],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // --- 3. `0x13 SweepEvictedOrphans`: Spoofed `MarketState` / `OrderbookSlab` MUST fail `InvalidSeeds`! ---
    let full_id: u16 = 77;
    let (fm_pk, fm_bump) = derive_pda(&[SEED_MARKET_STATE, &full_id.to_le_bytes()], &ID).unwrap();
    let (fs_pk, fs_bump) = derive_pda(&[SEED_SLAB, &full_id.to_le_bytes()], &ID).unwrap();
    let (fv_pk, fv_bump) = derive_pda(&[SEED_MARKET_VAULT, &full_id.to_le_bytes()], &ID).unwrap();
    let fm_acct = SvmTestAccount::new(fm_pk, ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    let fs_acct = SvmTestAccount::new(fs_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
    let fv_acct = make_spl_vault_acct(fv_pk, [4u8; 32], fm_pk);
    let pyth_acct = SvmTestAccount::new([0x88; 32], [0u8; 32], false, false, 1, 0);
    let n1 = encode_instruction_with_opcode(
        InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: full_id,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: fm_bump,
            vault_bump: fv_bump,
            slab_bump: fs_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 2,
            amm_f_base_bps: 100,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: expiry_ts,
            parametric_strike_micro_usdc: 200_000_000,
            amm_initial_l_lots: 100,
            init_d_eff_micro_usdc: 1_000_000_000,
            resolution_spec_hash: [0x77; 32],
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            env.admin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            fm_acct.as_account_info(),
            fs_acct.as_account_info(),
            fv_acct.as_account_info(),
            pyth_acct.as_account_info(),
        ],
        &ix_buf[..n1],
    )
    .unwrap();

    let n13 = encode_instruction_with_opcode(
        InstructionOpcode::SweepEvictedOrphans,
        &meridian_core::payloads::SweepOrphansArgs {
            max_sweeps: 8,
            _pad: [0; 3],
        },
        &mut ix_buf,
    )
    .unwrap();
    // Legitimate PDAs succeed
    process_instruction(
        &ID,
        &[
            trader_acct.as_account_info(),
            fm_acct.as_account_info(),
            fs_acct.as_account_info(),
            trader_m.as_account_info(),
        ],
        &ix_buf[..n13],
    )
    .unwrap();

    // Spoofed `MarketState` on `0x13` -> InvalidSeeds!
    let spoof_fm = SvmTestAccount::new([0x94; 32], ID, false, true, 5_000_000, MARKET_STATE_SIZE);
    *spoof_fm.write_pod_mut::<MarketState>() = *fm_acct.read_pod::<MarketState>();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                spoof_fm.as_account_info(),
                fs_acct.as_account_info(),
                trader_m.as_account_info(),
            ],
            &ix_buf[..n13],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // Spoofed `OrderbookSlab` (forged link in `fm_acct`) on `0x13` -> InvalidSeeds!
    let spoof_fs_pk = [0x95; 32];
    let spoof_fs = SvmTestAccount::new(
        spoof_fs_pk,
        ID,
        false,
        true,
        100_000_000,
        ORDERBOOK_SLAB_SIZE,
    );
    *spoof_fs.write_pod_mut::<OrderbookSlab>() = *fs_acct.read_pod::<OrderbookSlab>();
    fm_acct.write_pod_mut::<MarketState>().orderbook_slab = spoof_fs_pk;
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_acct.as_account_info(),
                fm_acct.as_account_info(),
                spoof_fs.as_account_info(),
                trader_m.as_account_info(),
            ],
            &ix_buf[..n13],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
}
