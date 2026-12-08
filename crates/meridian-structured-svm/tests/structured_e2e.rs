use bytemuck::Zeroable;
use meridian_core::{
    payloads::{encode_instruction_with_opcode, InitGlobalArgs},
    state::{GlobalConfig, MarginAccount},
    InstructionOpcode, GLOBAL_CONFIG_SIZE, MARGIN_ACCOUNT_SIZE, SEED_GLOBAL_CONFIG, SEED_MARGIN,
};
use meridian_math::bps_to_q64;
use meridian_structured_svm::{
    build_genesis_vrf_close_msg, compute_bid_commit_hash, compute_structured_bookbuild_allocation,
    decode_packed_structured, derive_prediction_opening_prob_bps, find_bucket_idx,
    hash_price_histogram_usdc, init_pod_mut, load_pod_mut, load_pod_ref, process_instruction,
    sum_tree_leaf_hash, sum_tree_node_hash, CancelBidArgs, ChallengeMisbucketReveal,
    ChallengeTeeArgs, ClaimGenesisArgs, CommitBidArgs, CreateSeriesArgs, EarlySellArgs,
    ExitNoticeArgs, FairGenesisAuction, FinalizeP1Args, FinalizeP1BucketEntry, GenesisBidReceipt,
    InitGenesisArgs, InitOpAmmPoolArgs, MintNoteArgs, NoteReceiptAccount, ObserveArgs,
    OpAmmPoolState, RedeemNoteArgs, RevealBidItem, RevealClearArgs, StructuredError,
    StructuredNoteSeries, StructuredOpcode, StructuredRfqQuoteMsg, SumTreeSibling, UpdateOpAmmArgs,
    BID_PHASE_1, BID_PHASE_2, BID_PHASE_ROLLED_P2, BID_STATUS_CLAIMED, BID_STATUS_COMMITTED,
    BID_STATUS_CUSTODY_LOCKED, BID_STATUS_EARLY_EXITED_POL, BID_STATUS_REFUNDED,
    BID_STATUS_REVEALED, BUCKET_IDX_BELOW_FLOOR, CLN_DCR_DOMAIN_PREFIX, CLN_DCR_EMERGENCY_VOID_S,
    CLN_DCR_MSG_LEN, ETN_DEFAULT_EQUATION_MARKET_ID, EXEC_SOURCE_MAKER_RFQ,
    FIXED_YIELD_FUND_SWAP_MARKET_ID, GENESIS_HISTOGRAM_BUCKETS, GENESIS_P2_EPOCHS,
    GENESIS_PHASE_ABORTED, GENESIS_PHASE_P1_CHALLENGE, GENESIS_PHASE_P2_CCA, GENESIS_PHASE_SETTLED,
    GENESIS_PHASE_TEE_FALLBACK_REVEAL, GENESIS_TARGET_PERP, GENESIS_TARGET_PREDICTION,
    GENESIS_TARGET_SPOT, GENESIS_TARGET_STRUCTURED_NOTE, LEG_FLAG_EXTINGUISHED, LEG_FLAG_IS_PUT,
    NO_ED25519_IX, OBSERVE_ACTION_AUTOCALL, OBSERVE_ACTION_CLN_DCR, OBSERVE_ACTION_MATURITY_SETTLE,
    OBSERVE_ACTION_SHARK_FIN_KO, PAR_NAV_MICRO, PREDICTION_PROB_SCALE_MICRO, RFQ_DOMAIN_PREFIX, SEED_AUCTION_AUTH,
    SEED_FAIR_GENESIS, SEED_GENESIS_BID, SEED_GENESIS_TOKEN_VAULT, SEED_GENESIS_USDC_VAULT,
    SEED_NOTE_RECEIPT, SEED_NOTE_SERIES, SEED_OP_AMM_POOL, SEED_SERIES_AUTH,
    SEED_SERIES_RECEIPT_MINT, SEED_SERIES_USDC_VAULT, SERIES_STATUS_ACTIVE,
    SERIES_STATUS_AUTOCALLED_EARLY, SERIES_STATUS_BREAKER_UNWOUND, SERIES_STATUS_CREDIT_DEFAULT,
    SERIES_STATUS_EMERGENCY_VOID, SERIES_STATUS_KNOCKED_IN, SERIES_STATUS_KNOCKED_OUT,
    SERIES_STATUS_MATURED_PAR, SERIES_STATUS_SETTLED, SERIES_TYPE_OPEN_ENDED_VAULT,
    SPL_TOKEN_MINT_LEN, TEMPLATE_BASIS_TRADE, TEMPLATE_CLN, TEMPLATE_COUNT, TEMPLATE_DCI,
    TEMPLATE_DELTA_NEUTRAL_YIELD, TEMPLATE_ETN, TEMPLATE_FIXED_YIELD, TEMPLATE_LEVERAGED_BOOSTER,
    TEMPLATE_MBASIS_SOL, TEMPLATE_PPN, TEMPLATE_RANGE_ACCRUAL, TEMPLATE_REVERSE_CONVERTIBLE,
    TEMPLATE_SHARK_FIN, TEMPLATE_SOL_AUTOCALLABLE, TEMPLATE_SOL_COVERED_CALL,
};
use meridian_svm::{
    cpi::{read_token_balance, SPL_TOKEN_ACCOUNT_LEN, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID},
    ed25519::{
        write_ed25519_ix_data, write_single_sysvar_instructions, ED25519_PROGRAM_ID,
        ERR_ORACLE_STALE_OR_INVALID, LAZER_PROP_CONFIDENCE, LAZER_PROP_EMA_PRICE,
        LAZER_PROP_EXPONENT, LAZER_PROP_PRICE, PYTH_LAZER_OFFICIAL_MAGIC, PYTH_LAZER_PROGRAM_ID,
        PYTH_LAZER_STORAGE_ID, PYTH_LAZER_STORAGE_SIGNERS_OFFSET, SELF_INSTRUCTION_INDEX,
        SYSVAR_INSTRUCTIONS_ID,
    },
    loader::{derive_pda, SvmTestAccount},
    process_instruction as clearing_process_instruction, ID as CLEARING_ID,
};
use pinocchio::program_error::ProgramError;

const STRUCTURED_ID: [u8; 32] = meridian_structured_svm::ID;

fn encode_structured_ix<T: Copy>(op: StructuredOpcode, args: &T, out: &mut [u8]) -> usize {
    let sz = core::mem::size_of::<T>();
    assert!(out.len() > sz);
    out[0] = op as u8;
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
    // 0..2: num_ixs = 2
    // 2..4: off0 = 6
    // 4..6: off1 = 6 + 36 + data0.len()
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

fn new_spl_mint(key: [u8; 32], mint_authority: [u8; 32], decimals: u8) -> SvmTestAccount {
    let acct = SvmTestAccount::new(
        key,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_TOKEN_MINT_LEN,
    );
    {
        let d = acct.data_mut();
        d[0..4].copy_from_slice(&1u32.to_le_bytes());
        d[4..36].copy_from_slice(&mint_authority);
        d[44] = decimals;
        d[45] = 1;
    }
    acct
}

struct TestClearingEnv {
    admin_pk: [u8; 32],
    usdc_mint_pk: [u8; 32],
    lazer_signer: [u8; 32],
    tee_signers: [[u8; 32]; 5],
    admin_acct: SvmTestAccount,
    global_acct: SvmTestAccount,
    ins_vault_acct: SvmTestAccount,
    lazer_storage_acct: SvmTestAccount,
    clearing_prog_acct: SvmTestAccount,
    tok_prog_acct: SvmTestAccount,
    sys_prog_acct: SvmTestAccount,
}

fn setup_clearing_env() -> TestClearingEnv {
    let admin_pk = [1u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_signers = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let admin_acct = SvmTestAccount::new(admin_pk, SYSTEM_PROGRAM_ID, true, true, 100_000_000, 0);
    let sys_prog_acct =
        SvmTestAccount::new(SYSTEM_PROGRAM_ID, SYSTEM_PROGRAM_ID, false, false, 1, 0);
    let tok_prog_acct =
        SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, false, false, 1, 0);
    let clearing_prog_acct =
        SvmTestAccount::new(CLEARING_ID, SYSTEM_PROGRAM_ID, false, false, 1, 0);

    let (global_pk, global_bump) = derive_pda(&[SEED_GLOBAL_CONFIG], &CLEARING_ID).unwrap();
    let global_acct = SvmTestAccount::new(
        global_pk,
        CLEARING_ID,
        false,
        true,
        10_000_000,
        GLOBAL_CONFIG_SIZE,
    );
    let ins_vault_acct =
        SvmTestAccount::new_spl_token([14u8; 32], usdc_mint_pk, global_pk, 0, true);

    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.tee_enclave_signers = tee_signers;
    }

    let mut ix_buf = [0u8; 512];
    let n = encode_instruction_with_opcode(
        InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: [5u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: [14u8; 32],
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
    clearing_process_instruction(
        &CLEARING_ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sys_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // Advance global_config timestamp so clock fallback is deterministic
    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.last_oracle_sync_ts_s = 1_700_000_000;
    }

    let lazer_storage_acct = SvmTestAccount::new(
        PYTH_LAZER_STORAGE_ID,
        PYTH_LAZER_PROGRAM_ID,
        false,
        false,
        1,
        381,
    );
    {
        let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
        let d = lazer_storage_acct.data_mut();
        d[slot0 - 1] = 1;
        d[slot0..slot0 + 32].copy_from_slice(&lazer_signer);
        d[slot0 + 32..slot0 + 40].copy_from_slice(&1_800_000_000i64.to_le_bytes());
    }

    TestClearingEnv {
        admin_pk,
        usdc_mint_pk,
        lazer_signer,
        tee_signers,
        admin_acct,
        global_acct,
        ins_vault_acct,
        lazer_storage_acct,
        clearing_prog_acct,
        tok_prog_acct,
        sys_prog_acct,
    }
}

#[test]
fn test_structured_notes_opcodes_0x80_to_0x86_e2e_with_cpi_and_rfq() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 512];

    // Invalid opcode 0x87 must cleanly return StructuredError::InvalidOpcode (7003)
    let bad_op = process_instruction(&STRUCTURED_ID, &[], &[0x87u8]).unwrap_err();
    assert_eq!(
        bad_op,
        ProgramError::Custom(StructuredError::InvalidOpcode as u32)
    );

    // --- 0x80 InitOpAmmPool ---
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let pool_acct = SvmTestAccount::new(pool_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    let mlp_vault_acct = SvmTestAccount::new([0x21u8; 32], CLEARING_ID, false, false, 1, 0);

    let init_pool_args = InitOpAmmPoolArgs {
        pool_id: 1,
        risk_group_id: 0,
        bump: pool_bump,
        min_digital_cliff_tau_min: 30,
        _pad: [0; 3],
        e_mlp_micro: 10_000_000_000_000, // $10M
        svi_a_q64: bps_to_q64(462),
        svi_b_q64: bps_to_q64(200),
        svi_rho_q64: -bps_to_q64(2_000),
        svi_m_q64: 0,
        svi_sigma_q64: bps_to_q64(1_000),
        rf_rate_q64: bps_to_q64(500),
        q_yield_q64: 0,
    };
    let n = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &init_pool_args,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            pool_acct.as_account_info(),
            mlp_vault_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // --- 0x86 UpdateOpAmmPool (unauthorized rejected, authorized succeeds) ---
    let attacker = SvmTestAccount::new([0x99u8; 32], SYSTEM_PROGRAM_ID, true, false, 1_000_000, 0);
    let upd_args = UpdateOpAmmArgs {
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
    let n = encode_structured_ix(StructuredOpcode::UpdateOpAmmPool, &upd_args, &mut ix_buf);
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[attacker.as_account_info(), pool_acct.as_account_info()],
            &ix_buf[..n],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            pool_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        load_pod_ref::<OpAmmPoolState>(pool_acct.data())
            .unwrap()
            .e_mlp_micro,
        12_000_000_000_000
    );

    // --- 0x81 CreateStructuredSeries (SOL Covered Call, series_id = 1) ---
    let series_id = 1u64;
    let id_le = series_id.to_le_bytes();
    let (series_pk, series_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
    let (auth_pk, auth_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
    let (mint_pk, mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
    let (vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
    let (margin_pk, _) =
        derive_pda(&[SEED_MARGIN, &auth_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();

    let series_acct = SvmTestAccount::new(series_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    // Zero-data SystemProgram PDA!
    let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
    let receipt_mint_acct = SvmTestAccount::new(
        mint_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_TOKEN_MINT_LEN,
    );
    let series_usdc_vault = SvmTestAccount::new(
        vault_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let series_margin_acct = SvmTestAccount::new(
        margin_pk,
        CLEARING_ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let creator_usdc_ata = SvmTestAccount::new_spl_token(
        [0x31u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        500_000_000_000,
        true,
    );

    let t0 = 1_700_000_000i64;
    let create_cc = CreateSeriesArgs {
        series_id,
        template_kind: TEMPLATE_SOL_COVERED_CALL,
        series_type: 0,
        leg_count: 0, // Auto-build canonical SOL Covered Call legs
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
        seed_usdc_micro: 1_000, // >= 1 micro-USDC seed for 0x42 MarginAccount allocation!
    };
    let n = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create_cc,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            series_acct.as_account_info(),
            auth_acct.as_account_info(),
            receipt_mint_acct.as_account_info(),
            series_usdc_vault.as_account_info(),
            creator_usdc_ata.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            series_margin_acct.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // Verify isolated MarginAccount is owned by zero-data `series_auth_pda` with 1,000 micro-USDC!
    let margin_state = series_margin_acct.read_pod::<MarginAccount>();
    assert_eq!(margin_state.owner, auth_pk);
    assert_eq!(margin_state.usdc_balance_micro, 1_000);

    // --- 0x82 MintStructuredNote (Alice via OP-AMM, then via min(MakerRFQ, OP-AMM)) ---
    let alice_pk = [2u8; 32];
    let bob_pk = [3u8; 32];
    let maker_pk = env.admin_pk; // Authorized maker (matches pool.authority / global_admin)
    let alice_signer = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let bob_signer = SvmTestAccount::new(bob_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let alice_usdc = SvmTestAccount::new_spl_token(
        [0x32u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        500_000_000_000,
        true,
    );
    let alice_receipt_ata = SvmTestAccount::new_spl_token([0x33u8; 32], mint_pk, alice_pk, 0, true);
    let bob_receipt_ata = SvmTestAccount::new_spl_token([0x34u8; 32], mint_pk, bob_pk, 0, true);
    let bob_usdc = SvmTestAccount::new_spl_token([0x35u8; 32], env.usdc_mint_pk, bob_pk, 0, true);

    let (alice_nr_pk, alice_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &series_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let alice_nr_acct =
        SvmTestAccount::new(alice_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);

    let lazer_msg = build_lazer_message(1_700_000_000_000_000, 6, 150_000_000, 10);
    let mut ed_lazer = [0u8; 256];
    let ed_lazer_len = write_ed25519_ix_data(
        &[env.lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();

    // First test tampered 0x0001 RFQ ix index rejection!
    let rfq_msg = StructuredRfqQuoteMsg {
        domain: *RFQ_DOMAIN_PREFIX,
        program_id: STRUCTURED_ID,
        series_pubkey: series_pk,
        maker_pubkey: maker_pk,
        taker_pubkey: alice_pk,
        side: 0,
        _pad: [0; 7],
        shares: 100_000_000_000,        // $100k
        quote_spread_micro: 60_000_000, // $60.00 Maker RFQ spread (>= $50 base fee, < OP-AMM)
        expiry_ts_s: t0 + 600,
        nonce: 1,
    };
    let rfq_bytes = rfq_msg.encode();
    let mut ed_rfq_bad = [0u8; 512];
    let ed_rfq_bad_len = write_ed25519_ix_data(
        &[maker_pk],
        &[[0xDDu8; 64]],
        &rfq_bytes,
        0x0001, // Tampered cross-instruction index MUST revert!
        &mut ed_rfq_bad,
    )
    .unwrap();
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        2048,
    );
    let _ = write_two_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        &ED25519_PROGRAM_ID,
        &ed_rfq_bad[..ed_rfq_bad_len],
        sysvar_ix_acct.data_mut(),
    );

    let mint_rfq_args = MintNoteArgs {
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
    let n = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &mint_rfq_args,
        &mut ix_buf,
    );
    let mint_accounts = [
        alice_signer.as_account_info(),
        alice_usdc.as_account_info(),
        alice_receipt_ata.as_account_info(),
        alice_nr_acct.as_account_info(),
        series_acct.as_account_info(),
        auth_acct.as_account_info(),
        receipt_mint_acct.as_account_info(),
        series_usdc_vault.as_account_info(),
        pool_acct.as_account_info(),
        series_margin_acct.as_account_info(),
        env.global_acct.as_account_info(),
        env.ins_vault_acct.as_account_info(),
        env.lazer_storage_acct.as_account_info(),
        sysvar_ix_acct.as_account_info(),
        env.clearing_prog_acct.as_account_info(),
        env.tok_prog_acct.as_account_info(),
        env.sys_prog_acct.as_account_info(),
    ];
    assert!(process_instruction(&STRUCTURED_ID, &mint_accounts, &ix_buf[..n]).is_err());

    // Now valid 0xFFFF Maker RFQ beats OP-AMM (`min(MakerRFQ, OP-AMM)`)
    let mut ed_rfq_ok = [0u8; 512];
    let ed_rfq_ok_len = write_ed25519_ix_data(
        &[maker_pk],
        &[[0xDDu8; 64]],
        &rfq_bytes,
        SELF_INSTRUCTION_INDEX,
        &mut ed_rfq_ok,
    )
    .unwrap();
    let _ = write_two_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        &ED25519_PROGRAM_ID,
        &ed_rfq_ok[..ed_rfq_ok_len],
        sysvar_ix_acct.data_mut(),
    );
    process_instruction(&STRUCTURED_ID, &mint_accounts, &ix_buf[..n]).unwrap();

    assert_eq!(
        read_token_balance(&alice_receipt_ata.as_account_info()).unwrap(),
        100_000_000_000
    );
    let nr_after = load_pod_ref::<NoteReceiptAccount>(alice_nr_acct.data()).unwrap();
    assert_eq!(nr_after.exec_source, EXEC_SOURCE_MAKER_RFQ);
    assert_eq!(nr_after.last_exec_price_micro, 60_000_000);
    let _ = nr_after;
    let series_after_mint = load_pod_ref::<StructuredNoteSeries>(series_acct.data()).unwrap();
    assert!(series_after_mint.unvested_discount_pool_micro > 0);
    let unvested_pool = series_after_mint.unvested_discount_pool_micro;
    let _ = series_after_mint;

    // --- [T1-E] Alice transfers SPL receipt tokens to Bob -> Bob redeems immediately (0x85) ---
    // Simulate SPL transfer Alice -> Bob on host
    alice_receipt_ata.data_mut()[64..72].copy_from_slice(&0u64.to_le_bytes());
    bob_receipt_ata.data_mut()[64..72].copy_from_slice(&100_000_000_000u64.to_le_bytes());

    let redeem_args = RedeemNoteArgs {
        shares: 100_000_000_000,
        instant_exit: 0,
        lazer_ed25519_ix: NO_ED25519_IX,
        _pad: [0; 6],
    };
    let n = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &redeem_args,
        &mut ix_buf,
    );
    // `[P1-1]`: Passing SYSTEM_PROGRAM_ID as accounts[3] MUST revert with UnauthorizedCaller!
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_receipt_ata.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                series_acct.as_account_info(),
                auth_acct.as_account_info(),
                receipt_mint_acct.as_account_info(),
                series_usdc_vault.as_account_info(),
                series_margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
    );
    // Canonical uninitialized NoteReceiptAccount PDA for secondary SPL holder Bob:
    // `[R2-P0-2]`: Active downside-exposed fixed series (`TEMPLATE_SOL_COVERED_CALL`) MUST reject
    // `NO_ED25519_IX` with `InvalidOracleAttestation` (7016), and succeed with fresh Lazer MTM!
    let (bob_nr_pk, _) =
        derive_pda(&[SEED_NOTE_RECEIPT, &series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
    let bob_nr_acct = SvmTestAccount::new(bob_nr_pk, SYSTEM_PROGRAM_ID, false, false, 0, 0);
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_receipt_ata.as_account_info(),
                bob_nr_acct.as_account_info(),
                series_acct.as_account_info(),
                auth_acct.as_account_info(),
                receipt_mint_acct.as_account_info(),
                series_usdc_vault.as_account_info(),
                series_margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
    );
    let redeem_lazer_args = RedeemNoteArgs {
        shares: 100_000_000_000,
        instant_exit: 0,
        lazer_ed25519_ix: 0,
        _pad: [0; 6],
    };
    let n_lazer = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &redeem_lazer_args,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            bob_signer.as_account_info(),
            bob_usdc.as_account_info(),
            bob_receipt_ata.as_account_info(),
            bob_nr_acct.as_account_info(),
            series_acct.as_account_info(),
            auth_acct.as_account_info(),
            receipt_mint_acct.as_account_info(),
            series_usdc_vault.as_account_info(),
            series_margin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.lazer_storage_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
        ],
        &ix_buf[..n_lazer],
    )
    .unwrap();

    // Bob's SPL burned to 0 AND Bob paid the full series-level [T1-E] discount recapture + early fee!
    assert_eq!(
        read_token_balance(&bob_receipt_ata.as_account_info()).unwrap(),
        0
    );
    let bob_got = read_token_balance(&bob_usdc.as_account_info()).unwrap();
    assert!(bob_got <= 100_000_000_000 - unvested_pool);
    assert_eq!(
        load_pod_ref::<StructuredNoteSeries>(series_acct.data())
            .unwrap()
            .unvested_discount_pool_micro,
        0
    );

    // --- 0x81 + 0x82 + 0x83 + 0x84 + 0x85 for mBASIS-SOL (72h notice & 16h funding breaker) ---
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

    let mb_acct = SvmTestAccount::new(mb_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    let mb_auth = SvmTestAccount::new(mb_auth_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
    let mb_mint = SvmTestAccount::new(
        mb_mint_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_TOKEN_MINT_LEN,
    );
    let mb_vault = SvmTestAccount::new(
        mb_vault_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let mb_margin = SvmTestAccount::new(
        mb_margin_pk,
        CLEARING_ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let alice_mb_ata = SvmTestAccount::new_spl_token([0x36u8; 32], mb_mint_pk, alice_pk, 0, true);
    let (alice_mb_nr_pk, alice_mb_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &mb_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let alice_mb_nr =
        SvmTestAccount::new(alice_mb_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);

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
    let n = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create_mb,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            mb_acct.as_account_info(),
            mb_auth.as_account_info(),
            mb_mint.as_account_info(),
            mb_vault.as_account_info(),
            creator_usdc_ata.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            mb_margin.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // Mint mBASIS-SOL via OP-AMM only (NO_ED25519_IX)
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_lazer_len],
        sysvar_ix_acct.data_mut(),
    );
    let mint_mb = MintNoteArgs {
        shares_to_mint: 50_000_000_000, // $50k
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
    let n = encode_structured_ix(StructuredOpcode::MintStructuredNote, &mint_mb, &mut ix_buf);
    process_instruction(
        &STRUCTURED_ID,
        &[
            alice_signer.as_account_info(),
            alice_usdc.as_account_info(),
            alice_mb_ata.as_account_info(),
            alice_mb_nr.as_account_info(),
            mb_acct.as_account_info(),
            mb_auth.as_account_info(),
            mb_mint.as_account_info(),
            mb_vault.as_account_info(),
            pool_acct.as_account_info(),
            mb_margin.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            env.lazer_storage_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // --- 0x84 RequestNoteExitNotice ---
    let n = encode_structured_ix(
        StructuredOpcode::RequestNoteExitNotice,
        &ExitNoticeArgs {
            shares: 10_000_000_000,
        },
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            alice_signer.as_account_info(),
            mb_acct.as_account_info(),
            alice_mb_nr.as_account_info(),
            alice_mb_ata.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        load_pod_ref::<NoteReceiptAccount>(alice_mb_nr.data())
            .unwrap()
            .notice_shares,
        10_000_000_000
    );

    // --- 0x83 ObserveAutocallOrBreaker hardening checks & 16h breaker ---
    // 1) Non-admin crank rejected on action == 1
    let obs_pos = ObserveArgs {
        lazer_ed25519_ix: NO_ED25519_IX,
        action: 1,
        _pad: [0; 6],
        funding_apr_bps: 20_000,
    };
    let n_pos = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &obs_pos,
        &mut ix_buf,
    );
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                mb_acct.as_account_info(),
                mb_auth.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n_pos],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
    );

    // 2) Rapid < 8h funding check rejected with ObservationNotDue
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = t0 + 1_000;
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                mb_acct.as_account_info(),
                mb_auth.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n_pos],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::ObservationNotDue as u32)
    );

    // 3) Positive carry >= 8h WITHOUT real vault/yield backing rejected
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = t0 + 28_800;
    assert!(process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            mb_acct.as_account_info(),
            mb_auth.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n_pos],
    )
    .is_err());

    // Huge positive carry exceeding vault USDC balance rejected even with vault passed
    let obs_huge = ObserveArgs {
        lazer_ed25519_ix: NO_ED25519_IX,
        action: 1,
        _pad: [0; 6],
        funding_apr_bps: 5_000_000,
    };
    let n_huge = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &obs_huge,
        &mut ix_buf,
    );
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                mb_acct.as_account_info(),
                mb_auth.as_account_info(),
                env.global_acct.as_account_info(),
                mb_vault.as_account_info(),
            ],
            &ix_buf[..n_huge],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::InsufficientPolLiquidity as u32)
    );

    // 4) Real backed positive carry with admin_usdc -> mb_vault transfer succeeds!
    let pre_mb_nav = load_pod_ref::<StructuredNoteSeries>(mb_acct.data())
        .unwrap()
        .nav_per_share_micro;
    let pre_mb_vault = read_token_balance(&mb_vault.as_account_info()).unwrap();
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            mb_acct.as_account_info(),
            mb_auth.as_account_info(),
            env.global_acct.as_account_info(),
            mb_vault.as_account_info(),
            creator_usdc_ata.as_account_info(),
            env.tok_prog_acct.as_account_info(),
        ],
        &ix_buf[..n_pos],
    )
    .unwrap();
    assert!(read_token_balance(&mb_vault.as_account_info()).unwrap() > pre_mb_vault);
    assert!(
        load_pod_ref::<StructuredNoteSeries>(mb_acct.data())
            .unwrap()
            .nav_per_share_micro
            > pre_mb_nav
    );

    // 5) 2 x 8h < -50% APR trips 16h breaker (advancing 8h each step!)
    let obs_breaker = ObserveArgs {
        lazer_ed25519_ix: NO_ED25519_IX,
        action: 1,
        _pad: [0; 6],
        funding_apr_bps: -20_000, // -200% APR
    };
    let n = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &obs_breaker,
        &mut ix_buf,
    );
    let obs_mb_accts = [
        env.admin_acct.as_account_info(),
        mb_acct.as_account_info(),
        mb_auth.as_account_info(),
        env.global_acct.as_account_info(),
    ];
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = t0 + 2 * 28_800;
    process_instruction(&STRUCTURED_ID, &obs_mb_accts, &ix_buf[..n]).unwrap();
    assert_eq!(
        load_pod_ref::<StructuredNoteSeries>(mb_acct.data())
            .unwrap()
            .status,
        SERIES_STATUS_ACTIVE
    );
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = t0 + 3 * 28_800;
    process_instruction(&STRUCTURED_ID, &obs_mb_accts, &ix_buf[..n]).unwrap();
    assert_eq!(
        load_pod_ref::<StructuredNoteSeries>(mb_acct.data())
            .unwrap()
            .status,
        SERIES_STATUS_BREAKER_UNWOUND
    );

    // --- 0x81 + 0x83 SOL Autocallable (1,800s anomaly deferral cap + Q1 autocall) ---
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

    let ac_acct = SvmTestAccount::new(ac_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    let ac_auth = SvmTestAccount::new(ac_auth_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
    let ac_mint = SvmTestAccount::new(
        ac_mint_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_TOKEN_MINT_LEN,
    );
    let ac_vault = SvmTestAccount::new(
        ac_vault_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let ac_margin = SvmTestAccount::new(
        ac_margin_pk,
        CLEARING_ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );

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
    let n = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create_ac,
        &mut ix_buf,
    );
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = t0;
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            ac_acct.as_account_info(),
            ac_auth.as_account_info(),
            ac_mint.as_account_info(),
            ac_vault.as_account_info(),
            creator_usdc_ata.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            ac_margin.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // Advance time to Q1 observation (`t0 + 45 days`) with anomalous 5% confidence (`conf_bps = 500 > 250`)
    let q1_ts = t0 + 45 * 86_400;
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = q1_ts;
    let ac_lazer_msg = build_lazer_message(1_703_888_000_000_000, 6, 170_000_000, 500);
    let ed_ac_len = write_ed25519_ix_data(
        &[env.lazer_signer],
        &[[0xCCu8; 64]],
        &ac_lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_ac_len],
        sysvar_ix_acct.data_mut(),
    );
    let obs_ac = ObserveArgs {
        lazer_ed25519_ix: 0,
        action: 0,
        _pad: [0; 6],
        funding_apr_bps: 0,
    };
    let n = encode_structured_ix(
        StructuredOpcode::ObserveAutocallOrBreaker,
        &obs_ac,
        &mut ix_buf,
    );
    let obs_ac_accts = [
        env.admin_acct.as_account_info(),
        ac_acct.as_account_info(),
        ac_auth.as_account_info(),
        env.global_acct.as_account_info(),
        env.lazer_storage_acct.as_account_info(),
        sysvar_ix_acct.as_account_info(),
    ];
    process_instruction(&STRUCTURED_ID, &obs_ac_accts, &ix_buf[..n]).unwrap();
    assert_eq!(
        load_pod_ref::<StructuredNoteSeries>(ac_acct.data())
            .unwrap()
            .status,
        SERIES_STATUS_ACTIVE
    );
    // Advance +1,800s -> refresh fresh Lazer payload -> deferral cap expires -> Q1 autocall extinguishes to $1.075/share!
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = q1_ts + 1_800;
    let ac_lazer_msg2 = build_lazer_message(((q1_ts + 1_800) as u64) * 1_000_000, 6, 170_000_000, 500);
    let ed_ac_len2 = write_ed25519_ix_data(
        &[env.lazer_signer],
        &[[0xCCu8; 64]],
        &ac_lazer_msg2,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_ac_len2],
        sysvar_ix_acct.data_mut(),
    );
    process_instruction(&STRUCTURED_ID, &obs_ac_accts, &ix_buf[..n]).unwrap();
    let ac_final = load_pod_ref::<StructuredNoteSeries>(ac_acct.data()).unwrap();
    assert_eq!(ac_final.status, SERIES_STATUS_AUTOCALLED_EARLY);
    assert_eq!(ac_final.settled_payout_per_share_micro, 1_075_000);
}

#[test]
fn test_fair_genesis_opcodes_0x88_to_0x8f_full_lifecycle_and_abort() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 512];

    let launch_mint_pk = [0x41u8; 32];
    let launch_mint_acct = new_spl_mint(launch_mint_pk, env.admin_pk, 6);
    let usdc_mint_acct = new_spl_mint(env.usdc_mint_pk, env.admin_pk, 6);
    let creator_token_ata =
        SvmTestAccount::new_spl_token([0x42u8; 32], launch_mint_pk, env.admin_pk, 5_000_000, true);
    let creator_usdc_ata = SvmTestAccount::new_spl_token(
        [0x43u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        200_000_000_000,
        true,
    );

    // --- 0x88 InitFairGenesisAuction (auction_id = 10) ---
    let auction_id = 10u64;
    let id_le = auction_id.to_le_bytes();
    let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
    let (auc_auth_pk, auc_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
    let (u_vault_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
    let (t_vault_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

    let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
    let auc_auth = SvmTestAccount::new(auc_auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
    let u_vault = SvmTestAccount::new(
        u_vault_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let t_vault = SvmTestAccount::new(
        t_vault_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );

    let init_gen = InitGenesisArgs {
        auction_id,
        target_kind: GENESIS_TARGET_SPOT,
        bump: auc_bump,
        auth_bump: auc_auth_bump,
        _pad: [0; 5],
        total_supply_lots: 1_000_000,
        anchor_floor_price_micro: 20_000,
        organic_quorum_micro: 22_000_000_000, // $22k
        max_bid_usdc_micro: 150_000_000_000,
        min_slot_delay: 10,
        vest_slots: 1_000,
        tee_bond_micro: 10_000_000_000, // $10k TEE bond
        target_mint_or_market: launch_mint_pk,
    };
    let n = encode_structured_ix(
        StructuredOpcode::InitFairGenesisAuction,
        &init_gen,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            auc_acct.as_account_info(),
            auc_auth.as_account_info(),
            u_vault.as_account_info(),
            t_vault.as_account_info(),
            creator_token_ata.as_account_info(),
            creator_usdc_ata.as_account_info(),
            launch_mint_acct.as_account_info(),
            usdc_mint_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        read_token_balance(&t_vault.as_account_info()).unwrap(),
        1_000_000
    );
    assert_eq!(
        read_token_balance(&u_vault.as_account_info()).unwrap(),
        10_000_000_000
    );

    // --- 0x89 CommitGenesisBid (Bidder A seq=0, Bidder B seq=1, Canceller C seq=2) ---
    let bidder_a_pk = [0x51u8; 32];
    let bidder_b_pk = [0x52u8; 32];
    let bidder_c_pk = [0x53u8; 32];
    let bidder_a = SvmTestAccount::new(bidder_a_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let bidder_b = SvmTestAccount::new(bidder_b_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let bidder_c = SvmTestAccount::new(bidder_c_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);

    let bidder_a_usdc = SvmTestAccount::new_spl_token(
        [0x61u8; 32],
        env.usdc_mint_pk,
        bidder_a_pk,
        200_000_000_000,
        true,
    );
    let bidder_b_usdc = SvmTestAccount::new_spl_token(
        [0x62u8; 32],
        env.usdc_mint_pk,
        bidder_b_pk,
        200_000_000_000,
        true,
    );
    let bidder_c_usdc = SvmTestAccount::new_spl_token(
        [0x63u8; 32],
        env.usdc_mint_pk,
        bidder_c_pk,
        50_000_000_000,
        true,
    );
    let bidder_a_tok =
        SvmTestAccount::new_spl_token([0x64u8; 32], launch_mint_pk, bidder_a_pk, 0, true);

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

    let br_a = SvmTestAccount::new(br_a_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
    let br_b = SvmTestAccount::new(br_b_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
    let br_c = SvmTestAccount::new(br_c_pk, STRUCTURED_ID, false, true, 5_000_000, 128);

    for (signer, usdc_ata, receipt_acct, seq, bump, escrow, commit) in [
        (
            &bidder_a,
            &bidder_a_usdc,
            &br_a,
            0u32,
            br_a_bump,
            40_000_000_000u64,
            commit_a,
        ),
        (
            &bidder_b,
            &bidder_b_usdc,
            &br_b,
            1u32,
            br_b_bump,
            20_000_000_000u64,
            commit_b,
        ),
        (
            &bidder_c,
            &bidder_c_usdc,
            &br_c,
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
        let n = encode_structured_ix(StructuredOpcode::CommitGenesisBid, &c_args, &mut ix_buf);
        process_instruction(
            &STRUCTURED_ID,
            &[
                signer.as_account_info(),
                usdc_ata.as_account_info(),
                auc_acct.as_account_info(),
                receipt_acct.as_account_info(),
                u_vault.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
    }

    // --- 0x8A CancelGenesisBid (Bidder C cancels with 50 bps penalty -> POL) ---
    let n = encode_structured_ix(
        StructuredOpcode::CancelGenesisBid,
        &CancelBidArgs { bid_seq: 2 },
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            bidder_c.as_account_info(),
            bidder_c_usdc.as_account_info(),
            auc_acct.as_account_info(),
            auc_auth.as_account_info(),
            br_c.as_account_info(),
            u_vault.as_account_info(),
            env.tok_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    // $10,000 - 50 bps ($50) = $9,950 refunded (plus anti_spam_fee was $0.05)
    assert_eq!(
        read_token_balance(&bidder_c_usdc.as_account_info()).unwrap(),
        50_000_000_000 - 50_000_000 - 50_000
    );

    // --- 0x8B FinalizeP1VrfClose (with deliberately fraudulent depth-2 canonical Sum-Tree root
    //     for p1_end_bid_seq = 3 omitting bid 0's escrow by shifting $40k onto leaf 1 so
    //     root_total_escrow == $60k passes 0x8B, then caught by 0x8C!) ---
    let dummy_leaf = [0u8; 32];
    let leaf0_omitted = sum_tree_leaf_hash(&[0u8; 32], 0, 10, 0, &[0u8; 32]);
    let leaf1_inflated = sum_tree_leaf_hash(&bidder_b_pk, 1, 5, 60_000_000_000, &commit_b);
    let n01_fake = sum_tree_node_hash(&leaf0_omitted, 1, 0, &leaf1_inflated, 1, 60_000_000_000);
    let n23_empty = sum_tree_node_hash(&dummy_leaf, 0, 0, &dummy_leaf, 0, 0);
    let fake_root = sum_tree_node_hash(&n01_fake, 2, 60_000_000_000, &n23_empty, 0, 0);
    let vrf_slot = 1_200u64;

    let mut hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
    hist[90] = 40_000_000_000;
    hist[65] = 20_000_000_000;
    let hist_hash = hash_price_histogram_usdc(&hist);
    let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
        .unwrap()
        .commit_chain_hash;
    let vrf_msg = build_genesis_vrf_close_msg(
        &auc_pk,
        vrf_slot,
        &fake_root,
        &hist_hash,
        &commit_chain,
        2,
        60_000_000_000,
        0,
    );

    let mut ed_vrf = [0u8; 768];
    let ed_vrf_len = write_ed25519_ix_data(
        &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
        &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
        &vrf_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_vrf,
    )
    .unwrap();
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        1024,
    );
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_vrf[..ed_vrf_len],
        sysvar_ix_acct.data_mut(),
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
    let n_hdr = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_args, &mut ix_buf);
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    unsafe {
        core::ptr::copy_nonoverlapping(
            &b0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_hdr),
            e_sz,
        );
        core::ptr::copy_nonoverlapping(
            &b1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_hdr + e_sz),
            e_sz,
        );
    }
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            auc_acct.as_account_info(),
            env.global_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
        ],
        &ix_buf[..n_hdr + 2 * e_sz],
    )
    .unwrap();
    assert_eq!(
        load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .phase,
        GENESIS_PHASE_P1_CHALLENGE
    );

    // --- 0x8C ChallengeTeeSettlement (Sum-Tree Merkle omission fraud proof slashes $10k bond -> 50% bounty / 50% POL) ---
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
    let n_chal = encode_structured_ix(
        StructuredOpcode::ChallengeTeeSettlement,
        &chal_args,
        &mut ix_buf,
    );
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    unsafe {
        core::ptr::copy_nonoverlapping(
            &sib0 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_chal),
            sib_sz,
        );
        core::ptr::copy_nonoverlapping(
            &sib1 as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_chal + sib_sz),
            sib_sz,
        );
    }
    let chal_usdc =
        SvmTestAccount::new_spl_token([0x65u8; 32], env.usdc_mint_pk, bidder_b_pk, 0, true);
    process_instruction(
        &STRUCTURED_ID,
        &[
            bidder_b.as_account_info(),
            chal_usdc.as_account_info(),
            auc_acct.as_account_info(),
            auc_auth.as_account_info(),
            br_a.as_account_info(),
            u_vault.as_account_info(),
            env.tok_prog_acct.as_account_info(),
        ],
        &ix_buf[..n_chal + 2 * sib_sz],
    )
    .unwrap();
    assert_eq!(
        read_token_balance(&chal_usdc.as_account_info()).unwrap(),
        5_000_000_000
    ); // $5k bounty!
    assert_eq!(
        load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .phase,
        GENESIS_PHASE_TEE_FALLBACK_REVEAL
    );

    // --- 0x8D RevealAndClearGenesisBatch (clear bids 0 & 1 and finalize settled!) ---
    let rev_hdr = RevealClearArgs {
        item_count: 2,
        finalize_epoch: 2, // Finalize settled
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
    let n_rev = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &rev_hdr,
        &mut ix_buf,
    );
    let it_sz = core::mem::size_of::<RevealBidItem>();
    unsafe {
        core::ptr::copy_nonoverlapping(
            &item_a as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_rev),
            it_sz,
        );
        core::ptr::copy_nonoverlapping(
            &item_b as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_rev + it_sz),
            it_sz,
        );
    }
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            auc_acct.as_account_info(),
            auc_auth.as_account_info(),
            u_vault.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            br_a.as_account_info(),
            bidder_a_usdc.as_account_info(),
            br_b.as_account_info(),
            bidder_b_usdc.as_account_info(),
        ],
        &ix_buf[..n_rev + 2 * it_sz],
    )
    .unwrap();
    let auc_settled = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
    assert_eq!(auc_settled.phase, GENESIS_PHASE_SETTLED);
    assert!(auc_settled.total_cleared_usdc_micro >= auc_settled.organic_quorum_micro);
    let _ = auc_settled;

    // --- 0x8E EarlySellGenesisAllocation (Dedicated 20% POL reserve seeds active AMM at exact 1.00x!) ---
    let br_b_state = load_pod_ref::<GenesisBidReceipt>(br_b.data()).unwrap();
    assert_eq!(br_b_state.status, BID_STATUS_CUSTODY_LOCKED);
    let lots_b = br_b_state.allocated_lots;
    let _ = br_b_state;
    assert!(lots_b > 0);
    {
        let a_check = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
        assert!(a_check.pol_token_lots >= 200_000);
        assert_eq!(
            a_check.pol_usdc_micro,
            a_check.pol_token_lots * a_check.last_clearing_price_micro
        );
    }
    let b_usdc_before_sell = read_token_balance(&bidder_b_usdc.as_account_info()).unwrap();
    let n = encode_structured_ix(
        StructuredOpcode::EarlySellGenesisAllocation,
        &EarlySellArgs {
            bid_seq: 1,
            _pad: [0; 4],
            lots_to_sell: lots_b,
            min_usdc_out_micro: 1,
        },
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            bidder_b.as_account_info(),
            bidder_b_usdc.as_account_info(),
            auc_acct.as_account_info(),
            auc_auth.as_account_info(),
            br_b.as_account_info(),
            u_vault.as_account_info(),
            env.tok_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert!(read_token_balance(&bidder_b_usdc.as_account_info()).unwrap() > b_usdc_before_sell);
    assert_eq!(
        load_pod_ref::<GenesisBidReceipt>(br_b.data())
            .unwrap()
            .status,
        BID_STATUS_EARLY_EXITED_POL
    );

    // --- 0x8F ClaimVestedGenesisTokens (Bidder A claims custody-locked launch tokens) ---
    let lots_a = load_pod_ref::<GenesisBidReceipt>(br_a.data())
        .unwrap()
        .allocated_lots;
    let n = encode_structured_ix(
        StructuredOpcode::ClaimVestedGenesisTokens,
        &ClaimGenesisArgs { bid_seq: 0 },
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            bidder_a.as_account_info(),
            bidder_a_tok.as_account_info(),
            auc_acct.as_account_info(),
            auc_auth.as_account_info(),
            br_a.as_account_info(),
            t_vault.as_account_info(),
            env.tok_prog_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        read_token_balance(&bidder_a_tok.as_account_info()).unwrap(),
        lots_a
    );
    assert_eq!(
        load_pod_ref::<GenesisBidReceipt>(br_a.data())
            .unwrap()
            .status,
        BID_STATUS_CLAIMED
    );

    // --- 0x8D AbortUnmetGenesis mode (finalize_epoch == 0xFF) ---
    let mut abort_auc = Box::new(FairGenesisAuction::zeroed());
    let (ab_pk, ab_bump) =
        derive_pda(&[SEED_FAIR_GENESIS, &99u64.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let (ab_auth_pk, ab_auth_bump) =
        derive_pda(&[SEED_AUCTION_AUTH, &99u64.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let ab_acct = SvmTestAccount::new(ab_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
    let ab_auth = SvmTestAccount::new(ab_auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
    let ab_uvault = SvmTestAccount::new_spl_token(
        [0x71u8; 32],
        env.usdc_mint_pk,
        ab_auth_pk,
        5_000_000_000,
        true,
    );
    {
        let a =
            init_pod_mut::<FairGenesisAuction>(bytemuck::bytes_of_mut(&mut *abort_auc)).unwrap();
        a.auction_id = 99;
        a.usdc_vault = [0x71u8; 32];
        a.organic_quorum_micro = 22_000_000_000;
        a.total_cleared_usdc_micro = 5_000_000_000; // < $22k quorum
        a.p2_end_slot = 1_670;
        a.phase = GENESIS_PHASE_P1_CHALLENGE;
        a.bump = ab_bump;
        a.auth_bump = ab_auth_bump;
        ab_acct
            .data_mut()
            .copy_from_slice(bytemuck::bytes_of(&*abort_auc));
    }
    let (ab_br_pk, ab_br_bump) = derive_pda(
        &[SEED_GENESIS_BID, &ab_pk, &bidder_c_pk, &0u32.to_le_bytes()],
        &STRUCTURED_ID,
    )
    .unwrap();
    let ab_br = SvmTestAccount::new(ab_br_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
    {
        let r = init_pod_mut::<GenesisBidReceipt>(ab_br.data_mut()).unwrap();
        r.bidder = bidder_c_pk;
        r.auction_id = 99;
        r.escrow_usdc_micro = 5_000_000_000;
        r.bid_seq = 0;
        r.bump = ab_br_bump;
    }
    let c_before_abort = read_token_balance(&bidder_c_usdc.as_account_info()).unwrap();
    let ab_hdr = RevealClearArgs {
        item_count: 1,
        finalize_epoch: 0xFF, // AbortUnmetGenesis
        _pad: [0; 5],
    };
    let n_ab = encode_structured_ix(
        StructuredOpcode::RevealAndClearGenesisBatch,
        &ab_hdr,
        &mut ix_buf,
    );
    let ab_item = RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 0,
        salt: [0; 32],
    };
    unsafe {
        core::ptr::copy_nonoverlapping(
            &ab_item as *const _ as *const u8,
            ix_buf.as_mut_ptr().add(n_ab),
            it_sz,
        );
    }
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            ab_acct.as_account_info(),
            ab_auth.as_account_info(),
            ab_uvault.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            ab_br.as_account_info(),
            bidder_c_usdc.as_account_info(),
        ],
        &ix_buf[..n_ab + it_sz],
    )
    .unwrap();
    assert_eq!(
        load_pod_ref::<FairGenesisAuction>(ab_acct.data())
            .unwrap()
            .phase,
        GENESIS_PHASE_ABORTED
    );
    assert_eq!(
        read_token_balance(&bidder_c_usdc.as_account_info()).unwrap(),
        c_before_abort + 5_000_000_000
    );
    // Repeated abort on already-aborted auction must fail InvalidGenesisPhase
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                ab_acct.as_account_info(),
                ab_auth.as_account_info(),
                ab_uvault.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                ab_br.as_account_info(),
                bidder_c_usdc.as_account_info(),
            ],
            &ix_buf[..n_ab + it_sz],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::InvalidGenesisPhase as u32)
    );

    // Smoke-check decode_packed_structured helper export
    let decoded_claim: ClaimGenesisArgs = decode_packed_structured(&0u32.to_le_bytes()).unwrap();
    let decoded_bid_seq = decoded_claim.bid_seq;
    assert_eq!(decoded_bid_seq, 0);
}

struct SeriesTestBundle {
    series_pk: [u8; 32],
    series_acct: SvmTestAccount,
    auth_acct: SvmTestAccount,
    mint_acct: SvmTestAccount,
    vault_acct: SvmTestAccount,
    margin_acct: SvmTestAccount,
    alice_receipt_ata: SvmTestAccount,
    alice_nr_acct: SvmTestAccount,
}

#[allow(clippy::too_many_arguments)]
fn create_and_mint_template_series(
    env: &TestClearingEnv,
    pool_acct: &SvmTestAccount,
    creator_usdc_ata: &SvmTestAccount,
    alice_signer: &SvmTestAccount,
    alice_usdc: &SvmTestAccount,
    sysvar_ix_acct: &SvmTestAccount,
    series_id: u64,
    template_kind: u8,
    strike_price_micro: u64,
    barrier_ki_micro: u64,
    coupon_bps: u32,
    tenor_days: i64,
    obs_count: u8,
    shares_to_mint: u64,
    seed_usdc_micro: u64,
    t0: i64,
) -> SeriesTestBundle {
    let mut ix_buf = [0u8; 512];
    let id_le = series_id.to_le_bytes();
    let (series_pk, series_bump) = derive_pda(&[SEED_NOTE_SERIES, &id_le], &STRUCTURED_ID).unwrap();
    let (auth_pk, auth_bump) = derive_pda(&[SEED_SERIES_AUTH, &id_le], &STRUCTURED_ID).unwrap();
    let (mint_pk, mint_bump) =
        derive_pda(&[SEED_SERIES_RECEIPT_MINT, &id_le], &STRUCTURED_ID).unwrap();
    let (vault_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
    let (margin_pk, _) =
        derive_pda(&[SEED_MARGIN, &auth_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();

    let series_acct = SvmTestAccount::new(series_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
    let mint_acct = SvmTestAccount::new(
        mint_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_000_000,
        SPL_TOKEN_MINT_LEN,
    );
    let vault_acct = SvmTestAccount::new(
        vault_pk,
        SPL_TOKEN_PROGRAM_ID,
        false,
        true,
        2_039_280,
        SPL_TOKEN_ACCOUNT_LEN,
    );
    let margin_acct = SvmTestAccount::new(
        margin_pk,
        CLEARING_ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );

    let alice_pk = *alice_signer.as_account_info().key();
    let mut ata_key = [0x80u8; 32];
    ata_key[0..8].copy_from_slice(&id_le);
    let alice_receipt_ata = SvmTestAccount::new_spl_token(ata_key, mint_pk, alice_pk, 0, true);
    let (alice_nr_pk, alice_nr_bump) =
        derive_pda(&[SEED_NOTE_RECEIPT, &series_pk, &alice_pk], &STRUCTURED_ID).unwrap();
    let alice_nr_acct =
        SvmTestAccount::new(alice_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);

    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = t0;

    let create_args = CreateSeriesArgs {
        series_id,
        template_kind,
        series_type: 0,
        leg_count: 0,
        risk_group_id: 0,
        bump: series_bump,
        auth_bump,
        mint_bump,
        obs_count,
        expiry_ts_s: if tenor_days > 0 {
            t0 + tenor_days * 86_400
        } else {
            0
        },
        cliff_vest_s: 7 * 86_400,
        strike_price_micro,
        barrier_ki_micro,
        coupon_bps,
        pyth_lazer_feed_id: 6,
        seed_usdc_micro,
    };
    let n81 = encode_structured_ix(
        StructuredOpcode::CreateStructuredSeries,
        &create_args,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            series_acct.as_account_info(),
            auth_acct.as_account_info(),
            mint_acct.as_account_info(),
            vault_acct.as_account_info(),
            creator_usdc_ata.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            margin_acct.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
        ],
        &ix_buf[..n81],
    )
    .unwrap();

    // Write live $150 Pyth Lazer attestation for 0x82 MintStructuredNote
    let lazer_msg = build_lazer_message((t0 as u64) * 1_000_000, 6, 150_000_000, 10);
    let mut ed_lazer = [0u8; 256];
    let ed_len = write_ed25519_ix_data(
        &[env.lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_lazer,
    )
    .unwrap();
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_lazer[..ed_len],
        sysvar_ix_acct.data_mut(),
    );

    let mint_args = MintNoteArgs {
        shares_to_mint,
        max_total_debit_micro: shares_to_mint.saturating_mul(2),
        lazer_ed25519_ix: 0,
        rfq_ed25519_ix: NO_ED25519_IX,
        use_rfq: 0,
        receipt_bump: alice_nr_bump,
        _pad: [0; 4],
        rfq_nonce: 0,
        rfq_expiry_ts_s: 0,
        rfq_quote_spread_micro: 0,
    };
    let n82 = encode_structured_ix(
        StructuredOpcode::MintStructuredNote,
        &mint_args,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            alice_signer.as_account_info(),
            alice_usdc.as_account_info(),
            alice_receipt_ata.as_account_info(),
            alice_nr_acct.as_account_info(),
            series_acct.as_account_info(),
            auth_acct.as_account_info(),
            mint_acct.as_account_info(),
            vault_acct.as_account_info(),
            pool_acct.as_account_info(),
            margin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            env.lazer_storage_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
        ],
        &ix_buf[..n82],
    )
    .unwrap();

    assert_eq!(
        read_token_balance(&alice_receipt_ata.as_account_info()).unwrap(),
        shares_to_mint
    );

    SeriesTestBundle {
        series_pk,
        series_acct,
        auth_acct,
        mint_acct,
        vault_acct,
        margin_acct,
        alice_receipt_ata,
        alice_nr_acct,
    }
}

fn write_lazer_at_with_ema(
    env: &TestClearingEnv,
    sysvar_ix_acct: &SvmTestAccount,
    now_ts_s: i64,
    feed_ts_s: i64,
    spot_micro: u64,
    conf_bps: u16,
    ema_micro: u64,
) {
    env.global_acct
        .write_pod_mut::<GlobalConfig>()
        .last_oracle_sync_ts_s = now_ts_s;
    let msg =
        build_lazer_message_with_ema((feed_ts_s as u64) * 1_000_000, 6, spot_micro, conf_bps, ema_micro);
    let mut ed = [0u8; 256];
    let len = write_ed25519_ix_data(
        &[env.lazer_signer],
        &[[0xCCu8; 64]],
        &msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed,
    )
    .unwrap();
    let _ = write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed[..len],
        sysvar_ix_acct.data_mut(),
    );
}

fn write_lazer_at(
    env: &TestClearingEnv,
    sysvar_ix_acct: &SvmTestAccount,
    ts_s: i64,
    spot_micro: u64,
    conf_bps: u16,
) {
    write_lazer_at_with_ema(env, sysvar_ix_acct, ts_s, ts_s, spot_micro, conf_bps, spot_micro);
}

fn redeem_all_shares(
    env: &TestClearingEnv,
    bundle: &SeriesTestBundle,
    alice_signer: &SvmTestAccount,
    alice_usdc: &SvmTestAccount,
    shares: u64,
) -> u64 {
    let mut ix_buf = [0u8; 128];
    let pre = read_token_balance(&alice_usdc.as_account_info()).unwrap();
    let redeem_args = RedeemNoteArgs {
        shares,
        instant_exit: 0,
        lazer_ed25519_ix: NO_ED25519_IX,
        _pad: [0; 6],
    };
    let n85 = encode_structured_ix(
        StructuredOpcode::RedeemStructuredNote,
        &redeem_args,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            alice_signer.as_account_info(),
            alice_usdc.as_account_info(),
            bundle.alice_receipt_ata.as_account_info(),
            bundle.alice_nr_acct.as_account_info(),
            bundle.series_acct.as_account_info(),
            bundle.auth_acct.as_account_info(),
            bundle.mint_acct.as_account_info(),
            bundle.vault_acct.as_account_info(),
            bundle.margin_acct.as_account_info(),
            env.global_acct.as_account_info(),
            env.ins_vault_acct.as_account_info(),
            env.clearing_prog_acct.as_account_info(),
            env.tok_prog_acct.as_account_info(),
        ],
        &ix_buf[..n85],
    )
    .unwrap();
    assert_eq!(
        read_token_balance(&bundle.alice_receipt_ata.as_account_info()).unwrap(),
        0
    );
    let post = read_token_balance(&alice_usdc.as_account_info()).unwrap();
    post.saturating_sub(pre)
}

fn build_cln_dcr_message(
    program_id: &[u8; 32],
    series_pk: &[u8; 32],
    event_ts_s: i64,
    default_flag: u8,
) -> [u8; CLN_DCR_MSG_LEN] {
    let mut msg = [0u8; CLN_DCR_MSG_LEN];
    msg[0..16].copy_from_slice(CLN_DCR_DOMAIN_PREFIX);
    msg[16..48].copy_from_slice(program_id);
    msg[48..80].copy_from_slice(series_pk);
    msg[80..88].copy_from_slice(&event_ts_s.to_le_bytes());
    msg[88] = default_flag;
    msg
}

#[test]
fn test_phase1_stage1b_all_11_new_templates_e2e_lifecycle() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 512];
    let t0 = 1_700_000_000i64;
    let day = 86_400i64;
    let shares = 10_000_000_000u64; // $10,000 par (10,000 shares @ 1e6)
    let seed = 50_000_000_000u64; // $50,000 hedge-backing seed per series

    // Init OP-AMM pool #1
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let pool_acct = SvmTestAccount::new(pool_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    let mlp_vault_acct = SvmTestAccount::new([0x21u8; 32], CLEARING_ID, false, false, 1, 0);
    let init_pool_args = InitOpAmmPoolArgs {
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
        &init_pool_args,
        &mut ix_buf,
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            pool_acct.as_account_info(),
            mlp_vault_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n80],
    )
    .unwrap();

    let alice_pk = [2u8; 32];
    let alice_signer = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let creator_usdc = SvmTestAccount::new_spl_token(
        [0x71u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        10_000_000_000_000,
        true,
    );
    let alice_usdc = SvmTestAccount::new_spl_token(
        [0x72u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        10_000_000_000_000,
        true,
    );
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        2048,
    );

    // ------------------------------------------------------------------------
    // Guard check: invalid template_kind == TEMPLATE_COUNT (14) rejected on 0x81
    // ------------------------------------------------------------------------
    {
        let bad_id = 999u64;
        let bad_le = bad_id.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &bad_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &bad_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) = derive_pda(&[SEED_SERIES_RECEIPT_MINT, &bad_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &bad_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let sa = SvmTestAccount::new(s_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
        let aa = SvmTestAccount::new(a_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
        let ma = SvmTestAccount::new(m_pk, SPL_TOKEN_PROGRAM_ID, false, true, 2_000_000, 82);
        let va = SvmTestAccount::new(v_pk, SPL_TOKEN_PROGRAM_ID, false, true, 2_039_280, 165);
        let mga = SvmTestAccount::new(mg_pk, CLEARING_ID, false, true, 10_000_000, 1280);
        let bad_create = CreateSeriesArgs {
            series_id: bad_id,
            template_kind: TEMPLATE_COUNT,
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
        };
        let n = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &bad_create,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    sa.as_account_info(),
                    aa.as_account_info(),
                    ma.as_account_info(),
                    va.as_account_info(),
                    creator_usdc.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    mga.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );
    }

    // ------------------------------------------------------------------------
    // Template 3: TEMPLATE_BASIS_TRADE (Direct Basis -> spot-invariant par + 3%)
    // ------------------------------------------------------------------------
    {
        let b = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            103,
            TEMPLATE_BASIS_TRADE,
            0,
            0,
            300,
            30,
            1,
            shares,
            seed,
            t0,
        );
        assert_eq!(
            load_pod_ref::<StructuredNoteSeries>(b.series_acct.data())
                .unwrap()
                .leg_count,
            2
        );
        // Invalid action == 5 must reject with InvalidOpcode
        let bad_obs = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: 5,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let nb = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &bad_obs,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..nb],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOpcode as u32)
        );

        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 60_000_000, 10);
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b.series_acct.as_account_info(),
                b.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                b.margin_acct.as_account_info(),
                b.vault_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(s.settled_payout_per_share_micro, 1_030_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b, &alice_signer, &alice_usdc, shares),
            10_300_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 4: TEMPLATE_REVERSE_CONVERTIBLE (above strike vs put knock-in)
    // ------------------------------------------------------------------------
    {
        let b_ok = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            104,
            TEMPLATE_REVERSE_CONVERTIBLE,
            135_000_000,
            0,
            600,
            30,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 140_000_000, 10);
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_ok.series_acct.as_account_info(),
                b_ok.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_ok.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(s.settled_payout_per_share_micro, 1_060_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_ok, &alice_signer, &alice_usdc, shares),
            10_600_000_000
        );

        let b_ki = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            114,
            TEMPLATE_REVERSE_CONVERTIBLE,
            135_000_000,
            0,
            600,
            30,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 108_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_ki.series_acct.as_account_info(),
                b_ki.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_ki.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_KNOCKED_IN);
        assert_eq!(s.settled_payout_per_share_micro, 860_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_ki, &alice_signer, &alice_usdc, shares),
            8_600_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 5: TEMPLATE_PPN (100% floor in -80% crash + capped call-spread rally)
    // ------------------------------------------------------------------------
    {
        let b_crash = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            105,
            TEMPLATE_PPN,
            195_000_000,
            150_000_000,
            4_500,
            90,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 90 * day, 30_000_000, 10);
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_crash.series_acct.as_account_info(),
                b_crash.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_crash.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(s.settled_payout_per_share_micro, PAR_NAV_MICRO);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_crash, &alice_signer, &alice_usdc, shares),
            10_000_000_000
        );

        let b_rally = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            115,
            TEMPLATE_PPN,
            195_000_000,
            150_000_000,
            4_500,
            90,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 90 * day, 250_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_rally.series_acct.as_account_info(),
                b_rally.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_rally.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(s.settled_payout_per_share_micro, 1_134_955);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_rally, &alice_signer, &alice_usdc, shares),
            11_349_550_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 6: TEMPLATE_DCI (Sell-High Call AND Buy-Low Put)
    // ------------------------------------------------------------------------
    {
        let b_high = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            106,
            TEMPLATE_DCI,
            165_000_000,
            0,
            400,
            14,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 14 * day, 200_000_000, 10);
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_high.series_acct.as_account_info(),
                b_high.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_high.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_SETTLED);
        assert_eq!(s.settled_payout_per_share_micro, 1_140_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_high, &alice_signer, &alice_usdc, shares),
            11_400_000_000
        );

        let b_low = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            116,
            TEMPLATE_DCI,
            130_000_000,
            0,
            400,
            14,
            1,
            shares,
            seed,
            t0,
        );
        assert_ne!(
            load_pod_ref::<StructuredNoteSeries>(b_low.series_acct.data())
                .unwrap()
                .legs[1]
                .flags
                & LEG_FLAG_IS_PUT,
            0
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 14 * day, 104_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_low.series_acct.as_account_info(),
                b_low.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_low.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_SETTLED);
        assert_eq!(s.settled_payout_per_share_micro, 840_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_low, &alice_signer, &alice_usdc, shares),
            8_400_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 7: TEMPLATE_SHARK_FIN (action = 2 KO + 1,800s anomaly deferral + rebate redeem)
    // ------------------------------------------------------------------------
    {
        let b_sf = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            107,
            TEMPLATE_SHARK_FIN,
            150_000_000,
            185_000_000,
            400,
            60,
            2,
            shares,
            seed,
            t0,
        );
        let ko_args = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_SHARK_FIN_KO,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83_ko = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ko_args,
            &mut ix_buf,
        );
        // Anomalous confidence (500 bps > 250 bps) defers for 1,800s
        let t_obs = t0 + 15 * day;
        write_lazer_at(&env, &sysvar_ix_acct, t_obs, 190_000_000, 500);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_sf.series_acct.as_account_info(),
                b_sf.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83_ko],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<StructuredNoteSeries>(b_sf.series_acct.data())
                .unwrap()
                .status,
            SERIES_STATUS_ACTIVE
        );

        // At t_obs + 1_799s: still deferred
        write_lazer_at(&env, &sysvar_ix_acct, t_obs + 1_799, 190_000_000, 500);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_sf.series_acct.as_account_info(),
                b_sf.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83_ko],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<StructuredNoteSeries>(b_sf.series_acct.data())
                .unwrap()
                .status,
            SERIES_STATUS_ACTIVE
        );

        // At t_obs + 1_800s: deterministic KO triggers -> 100% + 4% rebate = $1.04/share!
        write_lazer_at(&env, &sysvar_ix_acct, t_obs + 1_800, 190_000_000, 500);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_sf.series_acct.as_account_info(),
                b_sf.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                b_sf.margin_acct.as_account_info(),
                b_sf.vault_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n83_ko],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_sf.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_KNOCKED_OUT);
        assert_eq!(s.settled_payout_per_share_micro, 1_040_000);
        assert_ne!(s.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
        assert_eq!(s.legs[1].survival_weight_bps, 0);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_sf, &alice_signer, &alice_usdc, shares),
            10_400_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 8: TEMPLATE_LEVERAGED_BOOSTER (2x collared floor $130 & cap $180)
    // ------------------------------------------------------------------------
    {
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );

        let b_crash = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            108,
            TEMPLATE_LEVERAGED_BOOSTER,
            180_000_000,
            130_000_000,
            0,
            60,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 60 * day, 50_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_crash.series_acct.as_account_info(),
                b_crash.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_crash.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_SETTLED);
        assert_eq!(s.settled_payout_per_share_micro, 733_334);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_crash, &alice_signer, &alice_usdc, shares),
            7_333_340_000
        );

        let b_moon = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            118,
            TEMPLATE_LEVERAGED_BOOSTER,
            180_000_000,
            130_000_000,
            0,
            60,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 60 * day, 300_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_moon.series_acct.as_account_info(),
                b_moon.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_moon.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_SETTLED);
        assert_eq!(s.settled_payout_per_share_micro, 1_400_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_moon, &alice_signer, &alice_usdc, shares),
            14_000_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 9: TEMPLATE_CLN (3-of-5 TEE DCR default + reject < 3 sigs + 14d emergency-void)
    // ------------------------------------------------------------------------
    {
        // Case A: 3-of-5 TEE DCR credit default
        let b_cln = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            109,
            TEMPLATE_CLN,
            350,
            2_000,
            1_000,
            90,
            1,
            shares,
            seed,
            t0,
        );
        let t_def = t0 + 10 * day;
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = t_def;
        let dcr_msg = build_cln_dcr_message(&STRUCTURED_ID, &b_cln.series_pk, t_def, 1);

        // Only 2 signers (< 3 quorum) MUST revert with QuorumNotMet (7033)
        let mut ed_2 = [0u8; 512];
        let ed_2_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1]],
            &[[0x11u8; 64], [0x22u8; 64]],
            &dcr_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_2,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_2[..ed_2_len],
            sysvar_ix_acct.data_mut(),
        );
        let dcr_args = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_CLN_DCR,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83_dcr = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &dcr_args,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b_cln.series_acct.as_account_info(),
                    b_cln.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_dcr],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::QuorumNotMet as u32)
        );

        // Valid 3-of-5 TEE DCR quorum triggers credit default -> 20% recovery!
        let mut ed_3 = [0u8; 512];
        let ed_3_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &dcr_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_3,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_3[..ed_3_len],
            sysvar_ix_acct.data_mut(),
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_cln.series_acct.as_account_info(),
                b_cln.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                b_cln.margin_acct.as_account_info(),
                b_cln.vault_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n83_dcr],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_cln.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_CREDIT_DEFAULT);
        assert_eq!(s.settled_payout_per_share_micro, 200_000);
        assert_ne!(s.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_cln, &alice_signer, &alice_usdc, shares),
            2_000_000_000
        );

        // Case B: 14-day permissionless emergency-void fallback (NO Ed25519 ix!)
        let b_void = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            119,
            TEMPLATE_CLN,
            350,
            2_000,
            1_000,
            90,
            1,
            shares,
            seed,
            t0,
        );
        let exp_ts = load_pod_ref::<StructuredNoteSeries>(b_void.series_acct.data())
            .unwrap()
            .expiry_ts_s;
        let void_args = ObserveArgs {
            lazer_ed25519_ix: NO_ED25519_IX,
            action: OBSERVE_ACTION_CLN_DCR,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83_void = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &void_args,
            &mut ix_buf,
        );
        // 1 second before 14-day deadline MUST revert with ObservationNotDue (7020)
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = exp_ts + CLN_DCR_EMERGENCY_VOID_S - 1;
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    b_void.series_acct.as_account_info(),
                    b_void.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n83_void],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::ObservationNotDue as u32)
        );

        // At exact expiry + 14 days: permissionless emergency-void returns 100% + 10% coupon!
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = exp_ts + CLN_DCR_EMERGENCY_VOID_S;
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                b_void.series_acct.as_account_info(),
                b_void.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                b_void.margin_acct.as_account_info(),
                b_void.vault_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n83_void],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_void.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_EMERGENCY_VOID);
        assert_eq!(s.settled_payout_per_share_micro, 1_100_000);
        assert_ne!(s.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_void, &alice_signer, &alice_usdc, shares),
            11_000_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 10: TEMPLATE_ETN (#9 SOL^2 Equation Perp open-ended vault + quadratic settle)
    // ------------------------------------------------------------------------
    {
        let b_etn = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            110,
            TEMPLATE_ETN,
            0,
            0,
            0,
            365,
            0,
            shares,
            seed,
            t0,
        );
        {
            let s = load_pod_ref::<StructuredNoteSeries>(b_etn.series_acct.data()).unwrap();
            assert_eq!(s.series_type, SERIES_TYPE_OPEN_ENDED_VAULT);
            assert_eq!(s.legs[1].market_id, ETN_DEFAULT_EQUATION_MARKET_ID);
            assert_eq!(s.legs[1].strike_micro, 150_000_000);
        }
        // 0x84 RequestNoteExitNotice works on open-ended ETN vault
        let n84 = encode_structured_ix(
            StructuredOpcode::RequestNoteExitNotice,
            &ExitNoticeArgs { shares: shares / 2 },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                b_etn.series_acct.as_account_info(),
                b_etn.alice_nr_acct.as_account_info(),
                b_etn.alice_receipt_ata.as_account_info(),
            ],
            &ix_buf[..n84],
        )
        .unwrap();

        // Settle at maturity (t0 + 365d) at $300 -> (300/150)^2 = 4.0x quadratic payoff!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 365 * day, 300_000_000, 10);
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_etn.series_acct.as_account_info(),
                b_etn.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_etn.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_SETTLED);
        assert_eq!(s.settled_payout_per_share_micro, 4_000_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_etn, &alice_signer, &alice_usdc, shares),
            40_000_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 11: TEMPLATE_RANGE_ACCRUAL (5-leg multi-bucket: 2/2 in-range hits -> +10%)
    // ------------------------------------------------------------------------
    {
        let b_ra = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            111,
            TEMPLATE_RANGE_ACCRUAL,
            175_000_000,
            130_000_000,
            1_000,
            30,
            2,
            shares,
            seed,
            t0,
        );
        assert_eq!(
            load_pod_ref::<StructuredNoteSeries>(b_ra.series_acct.data())
                .unwrap()
                .leg_count,
            5
        );
        // Obs #1 (mid-tenor, t0 + 15d): $155 in [$130, $175] -> hit #1
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 15 * day, 155_000_000, 10);
        let obs1 = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_AUTOCALL,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83_1 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &obs1,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_ra.series_acct.as_account_info(),
                b_ra.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83_1],
        )
        .unwrap();
        {
            let s = load_pod_ref::<StructuredNoteSeries>(b_ra.series_acct.data()).unwrap();
            assert_eq!(s.status, SERIES_STATUS_ACTIVE);
            assert_eq!(s.obs_index, 1);
            assert_eq!(s.coupons_paid_count, 1);
        }

        // Maturity (t0 + 30d) via action = 4: $160 in [$130, $175] -> 2/2 hits -> $1.10/share!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 160_000_000, 10);
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83_4 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_ra.series_acct.as_account_info(),
                b_ra.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83_4],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_ra.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(s.coupons_paid_count, 2);
        assert_eq!(s.settled_payout_per_share_micro, 1_100_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_ra, &alice_signer, &alice_usdc, shares),
            11_000_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 12: TEMPLATE_FIXED_YIELD (#8 SOL-FUND-SWAP locked 8% APR)
    // ------------------------------------------------------------------------
    {
        let b_fy = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            112,
            TEMPLATE_FIXED_YIELD,
            0,
            0,
            800,
            90,
            1,
            shares,
            seed,
            t0,
        );
        {
            let s = load_pod_ref::<StructuredNoteSeries>(b_fy.series_acct.data()).unwrap();
            assert_eq!(s.leg_count, 3);
            assert_eq!(s.legs[2].market_id, FIXED_YIELD_FUND_SWAP_MARKET_ID);
        }
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 90 * day, 60_000_000, 10);
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_fy.series_acct.as_account_info(),
                b_fy.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_fy.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(s.settled_payout_per_share_micro, 1_080_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_fy, &alice_signer, &alice_usdc, shares),
            10_800_000_000
        );
    }

    // ------------------------------------------------------------------------
    // Template 13: TEMPLATE_DELTA_NEUTRAL_YIELD (6-leg Iron Condor: in-range + bounded tail)
    // ------------------------------------------------------------------------
    {
        let settle = ObserveArgs {
            lazer_ed25519_ix: 0,
            action: OBSERVE_ACTION_MATURITY_SETTLE,
            _pad: [0; 6],
            funding_apr_bps: 0,
        };
        let n83 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &settle,
            &mut ix_buf,
        );

        let b_in = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            113,
            TEMPLATE_DELTA_NEUTRAL_YIELD,
            175_000_000,
            125_000_000,
            500,
            30,
            1,
            shares,
            seed,
            t0,
        );
        assert_eq!(
            load_pod_ref::<StructuredNoteSeries>(b_in.series_acct.data())
                .unwrap()
                .leg_count,
            6
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 155_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_in.series_acct.as_account_info(),
                b_in.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_in.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_SETTLED);
        assert_eq!(s.settled_payout_per_share_micro, 1_050_000);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_in, &alice_signer, &alice_usdc, shares),
            10_500_000_000
        );

        let b_tail = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            123,
            TEMPLATE_DELTA_NEUTRAL_YIELD,
            175_000_000,
            125_000_000,
            500,
            30,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 500_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_tail.series_acct.as_account_info(),
                b_tail.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_tail.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_SETTLED);
        assert_eq!(s.settled_payout_per_share_micro, 966_675);
        let _ = s;
        assert_eq!(
            redeem_all_shares(&env, &b_tail, &alice_signer, &alice_usdc, shares),
            9_666_750_000
        );
    }
}

#[test]
fn test_phase1_stage1_audit_adversarial_regressions() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 512];
    let t0 = 1_700_000_000i64;
    let day = 86_400i64;
    let shares = 10_000_000_000u64; // $10,000 par
    let seed = 20_000_000_000u64;

    // Pool #1 (risk_group_id = 0) and Pool #2 (risk_group_id = 1)
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let pool_acct = SvmTestAccount::new(pool_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    let (pool2_pk, pool2_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &2u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let pool2_acct = SvmTestAccount::new(pool2_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
    let mlp_vault_acct = SvmTestAccount::new([0x21u8; 32], CLEARING_ID, false, false, 1, 0);

    for (pid, rg, bump, acct) in [
        (1u16, 0u8, pool_bump, &pool_acct),
        (2u16, 1u8, pool2_bump, &pool2_acct),
    ] {
        let n80 = encode_structured_ix(
            StructuredOpcode::InitOpAmmPool,
            &InitOpAmmPoolArgs {
                pool_id: pid,
                risk_group_id: rg,
                bump,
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                acct.as_account_info(),
                mlp_vault_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n80],
        )
        .unwrap();
    }

    let alice_pk = [0x22u8; 32];
    let bob_pk = [0x23u8; 32];
    let alice_signer = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let bob_signer = SvmTestAccount::new(bob_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let creator_usdc = SvmTestAccount::new_spl_token(
        [0x71u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        10_000_000_000_000,
        true,
    );
    let alice_usdc = SvmTestAccount::new_spl_token(
        [0x72u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        10_000_000_000_000,
        true,
    );
    let bob_usdc = SvmTestAccount::new_spl_token(
        [0x73u8; 32],
        env.usdc_mint_pk,
        bob_pk,
        10_000_000_000_000,
        true,
    );
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        2048,
    );

    // ------------------------------------------------------------------------
    // [P0-1] Attacker passing own USDC ATA as unwind_accounts[1] on 0x83 REJECTED
    // ------------------------------------------------------------------------
    {
        let b = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            501,
            TEMPLATE_BASIS_TRADE,
            0,
            0,
            300,
            30,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 150_000_000, 10);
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
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    b.margin_acct.as_account_info(),
                    bob_usdc.as_account_info(), // Attacker's own USDC ATA!
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n83],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );
    }

    // ------------------------------------------------------------------------
    // [P0-2] Maker RFQ auth (throwaway key), spread == 0, spread < base_fee, nonce jump
    // ------------------------------------------------------------------------
    {
        let b = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            502,
            TEMPLATE_SOL_COVERED_CALL,
            170_000_000,
            0,
            0,
            30,
            1,
            shares,
            seed,
            t0,
        );
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = t0;
        let lazer_msg = build_lazer_message((t0 as u64) * 1_000_000, 6, 150_000_000, 10);
        let mut ed_lazer = [0u8; 256];
        let ed_lazer_len = write_ed25519_ix_data(
            &[env.lazer_signer],
            &[[0xCCu8; 64]],
            &lazer_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_lazer,
        )
        .unwrap();

        let (bob_nr_pk, bob_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_nr_acct =
            SvmTestAccount::new(bob_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_rec_ata = SvmTestAccount::new_spl_token(
            [0x95u8; 32],
            *b.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );

        let rfq_cases: [([u8; 32], u64, u64, StructuredError); 5] = [
            // Throwaway self-signed maker key
            ([0x99u8; 32], 60_000_000, 1, StructuredError::UnauthorizedCaller),
            // $0 spread
            (env.admin_pk, 0, 1, StructuredError::InvalidRfqQuote),
            // Spread below base protocol fee (~$50 on $100k)
            (env.admin_pk, 1_000_000, 1, StructuredError::InvalidRfqQuote),
            // Nonce = u64::MAX bricking attack
            (env.admin_pk, 60_000_000, u64::MAX, StructuredError::InvalidRfqQuote),
            // Nonce jump > +1_000_000
            (env.admin_pk, 60_000_000, 1_000_001, StructuredError::InvalidRfqQuote),
        ];

        for (maker_pk, spread, nonce, expected_err) in rfq_cases {
            let rfq_msg = StructuredRfqQuoteMsg {
                domain: *RFQ_DOMAIN_PREFIX,
                program_id: STRUCTURED_ID,
                series_pubkey: b.series_pk,
                maker_pubkey: maker_pk,
                taker_pubkey: bob_pk,
                side: 0,
                _pad: [0; 7],
                shares: 100_000_000_000,
                quote_spread_micro: spread,
                expiry_ts_s: t0 + 600,
                nonce,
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
            let _ = write_two_sysvar_instructions(
                &ED25519_PROGRAM_ID,
                &ed_lazer[..ed_lazer_len],
                &ED25519_PROGRAM_ID,
                &ed_rfq[..ed_rfq_len],
                sysvar_ix_acct.data_mut(),
            );
            let n82 = encode_structured_ix(
                StructuredOpcode::MintStructuredNote,
                &MintNoteArgs {
                    shares_to_mint: 100_000_000_000,
                    max_total_debit_micro: 150_000_000_000,
                    lazer_ed25519_ix: 0,
                    rfq_ed25519_ix: 1,
                    use_rfq: 1,
                    receipt_bump: bob_nr_bump,
                    _pad: [0; 4],
                    rfq_nonce: nonce,
                    rfq_expiry_ts_s: t0 + 600,
                    rfq_quote_spread_micro: spread,
                },
                &mut ix_buf,
            );
            assert_eq!(
                process_instruction(
                    &STRUCTURED_ID,
                    &[
                        bob_signer.as_account_info(),
                        bob_usdc.as_account_info(),
                        bob_rec_ata.as_account_info(),
                        bob_nr_acct.as_account_info(),
                        b.series_acct.as_account_info(),
                        b.auth_acct.as_account_info(),
                        b.mint_acct.as_account_info(),
                        b.vault_acct.as_account_info(),
                        pool_acct.as_account_info(),
                        b.margin_acct.as_account_info(),
                        env.global_acct.as_account_info(),
                        env.ins_vault_acct.as_account_info(),
                        env.lazer_storage_acct.as_account_info(),
                        sysvar_ix_acct.as_account_info(),
                        env.clearing_prog_acct.as_account_info(),
                        env.tok_prog_acct.as_account_info(),
                        env.sys_prog_acct.as_account_info(),
                    ],
                    &ix_buf[..n82],
                )
                .unwrap_err(),
                ProgramError::Custom(expected_err as u32)
            );
        }

        // [P0-3] Stale (>60s old) and future (>30s ahead) Pyth Lazer payloads REJECTED!
        let now_ts = t0 + 1_000;
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = now_ts;
        for bad_feed_ts in [now_ts - 61, now_ts + 31] {
            let bad_msg = build_lazer_message((bad_feed_ts as u64) * 1_000_000, 6, 150_000_000, 10);
            let mut ed_bad = [0u8; 256];
            let ed_bad_len = write_ed25519_ix_data(
                &[env.lazer_signer],
                &[[0xCCu8; 64]],
                &bad_msg,
                SELF_INSTRUCTION_INDEX,
                &mut ed_bad,
            )
            .unwrap();
            let _ = write_single_sysvar_instructions(
                &ED25519_PROGRAM_ID,
                &ed_bad[..ed_bad_len],
                sysvar_ix_acct.data_mut(),
            );
            let n82 = encode_structured_ix(
                StructuredOpcode::MintStructuredNote,
                &MintNoteArgs {
                    shares_to_mint: shares,
                    max_total_debit_micro: shares * 2,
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
            assert_eq!(
                process_instruction(
                    &STRUCTURED_ID,
                    &[
                        bob_signer.as_account_info(),
                        bob_usdc.as_account_info(),
                        bob_rec_ata.as_account_info(),
                        bob_nr_acct.as_account_info(),
                        b.series_acct.as_account_info(),
                        b.auth_acct.as_account_info(),
                        b.mint_acct.as_account_info(),
                        b.vault_acct.as_account_info(),
                        pool_acct.as_account_info(),
                        b.margin_acct.as_account_info(),
                        env.global_acct.as_account_info(),
                        env.ins_vault_acct.as_account_info(),
                        env.lazer_storage_acct.as_account_info(),
                        sysvar_ix_acct.as_account_info(),
                        env.clearing_prog_acct.as_account_info(),
                        env.tok_prog_acct.as_account_info(),
                        env.sys_prog_acct.as_account_info(),
                    ],
                    &ix_buf[..n82],
                )
                .unwrap_err(),
                ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
            );
        }

        // [P1-5] Mismatched pool.risk_group_id (1) != series.risk_group_id (0) REJECTED!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 1_000, 150_000_000, 10);
        let n82_rg = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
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
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_rec_ata.as_account_info(),
                    bob_nr_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    b.mint_acct.as_account_info(),
                    b.vault_acct.as_account_info(),
                    pool2_acct.as_account_info(), // risk_group_id = 1 != 0!
                    b.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_rg],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // [P0-4] Post-expiry mint REJECTED with SeriesNotActive!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 150_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_rec_ata.as_account_info(),
                    bob_nr_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    b.mint_acct.as_account_info(),
                    b.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_rg],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SeriesNotActive as u32)
        );

        // [P0-4] Pre-expiry feed_ts_s < series.expiry_ts_s on action=4 REJECTED!
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = t0 + 30 * day;
        let pre_exp_msg =
            build_lazer_message(((t0 + 30 * day - 10) as u64) * 1_000_000, 6, 150_000_000, 10);
        let mut ed_pre = [0u8; 256];
        let ed_pre_len = write_ed25519_ix_data(
            &[env.lazer_signer],
            &[[0xCCu8; 64]],
            &pre_exp_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_pre,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_pre[..ed_pre_len],
            sysvar_ix_acct.data_mut(),
        );
        let n83_settle = encode_structured_ix(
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_settle],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // [P1-1] Pledged NoteReceiptAccount cannot bypass lock via SYSTEM_PROGRAM_ID or normal redeem!
        // Reset clock strictly prior to expiry (`t0 + 1_000 < expiry_ts_s`) with fresh Lazer MTM
        // so `[R2-P0-2]` active-fixed MTM passes and we specifically verify `SharesStillPledged`!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 1_000, 150_000_000, 10);
        {
            let nr_mut = load_pod_mut::<NoteReceiptAccount>(b.alice_nr_acct.data_mut()).unwrap();
            nr_mut.shares_pledged_margin = shares;
        }
        let n85 = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 0,
                lazer_ed25519_ix: 0,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        // Bypass attempt with SYSTEM_PROGRAM_ID -> UnauthorizedCaller
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b.alice_receipt_ata.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    b.mint_acct.as_account_info(),
                    b.vault_acct.as_account_info(),
                    b.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n85],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );
        // Canonical PDA enforces SharesStillPledged
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b.alice_receipt_ata.as_account_info(),
                    b.alice_nr_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    b.mint_acct.as_account_info(),
                    b.vault_acct.as_account_info(),
                    b.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n85],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SharesStillPledged as u32)
        );
    }

    // ------------------------------------------------------------------------
    // [P0-4] Shark-Fin post-KO mint, Autocallable post-next_obs mint, non-admin custom legs,
    //        action=4 CLN / non-admin mBASIS / premature ETN, and [P2-4] 0x84 wrong-mint ATA
    // ------------------------------------------------------------------------
    {
        // Post-KO Shark-Fin mint rejected
        let b_sf = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            503,
            TEMPLATE_SHARK_FIN,
            150_000_000,
            185_000_000,
            400,
            60,
            2,
            shares,
            seed,
            t0,
        );
        let (bob_nr_pk, bob_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_sf.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_nr_acct =
            SvmTestAccount::new(bob_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_rec_ata = SvmTestAccount::new_spl_token(
            [0x96u8; 32],
            *b_sf.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10 * day, 185_000_000, 10);
        let n82 = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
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
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_rec_ata.as_account_info(),
                    bob_nr_acct.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    b_sf.mint_acct.as_account_info(),
                    b_sf.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_sf.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SeriesNotActive as u32)
        );

        // Post-next_obs_ts_s Autocallable mint rejected
        let b_ac = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            504,
            TEMPLATE_SOL_AUTOCALLABLE,
            160_000_000,
            115_000_000,
            750,
            90,
            2,
            shares,
            seed,
            t0,
        );
        let q1_ts = load_pod_ref::<StructuredNoteSeries>(b_ac.series_acct.data())
            .unwrap()
            .next_obs_ts_s;
        let (bob_ac_nr_pk, bob_ac_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_ac.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_ac_nr =
            SvmTestAccount::new(bob_ac_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_ac_ata = SvmTestAccount::new_spl_token(
            [0x97u8; 32],
            *b_ac.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );
        write_lazer_at(&env, &sysvar_ix_acct, q1_ts, 150_000_000, 10);
        let n82_ac = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_ac_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_ac_ata.as_account_info(),
                    bob_ac_nr.as_account_info(),
                    b_ac.series_acct.as_account_info(),
                    b_ac.auth_acct.as_account_info(),
                    b_ac.mint_acct.as_account_info(),
                    b_ac.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_ac.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_ac],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SeriesNotActive as u32)
        );

        // Non-admin 0x81 custom legs (`leg_count > 0`) rejected with UnauthorizedCaller
        let cid = 505u64;
        let cid_le = cid.to_le_bytes();
        let (cs_pk, cs_b) = derive_pda(&[SEED_NOTE_SERIES, &cid_le], &STRUCTURED_ID).unwrap();
        let (ca_pk, ca_b) = derive_pda(&[SEED_SERIES_AUTH, &cid_le], &STRUCTURED_ID).unwrap();
        let (cm_pk, cm_b) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &cid_le], &STRUCTURED_ID).unwrap();
        let (cv_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &cid_le], &STRUCTURED_ID).unwrap();
        let (cmg_pk, _) =
            derive_pda(&[SEED_MARGIN, &ca_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let c_sa = SvmTestAccount::new(cs_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
        let c_aa = SvmTestAccount::new(ca_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
        let c_ma = SvmTestAccount::new(cm_pk, SPL_TOKEN_PROGRAM_ID, false, true, 2_000_000, 82);
        let c_va = SvmTestAccount::new(cv_pk, SPL_TOKEN_PROGRAM_ID, false, true, 2_039_280, 165);
        let c_mga = SvmTestAccount::new(cmg_pk, CLEARING_ID, false, true, 10_000_000, 1280);
        let n81_hdr = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: cid,
                template_kind: TEMPLATE_BASIS_TRADE,
                series_type: 0,
                leg_count: 1,
                risk_group_id: 0,
                bump: cs_b,
                auth_bump: ca_b,
                mint_bump: cm_b,
                obs_count: 1,
                expiry_ts_s: t0 + 30 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 0,
                barrier_ki_micro: 0,
                coupon_bps: 300,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: 1_000,
            },
            &mut ix_buf,
        );
        let leg0 = meridian_structured_svm::StructuredLegDesc {
            market_id: 0,
            leg_kind: meridian_structured_svm::LEG_KIND_FIXED_YIELD,
            flags: 0,
            base_spread_bps: 2,
            adv_sel_bps: 2,
            qty_per_share_e6: 1_000_000,
            strike_micro: 0,
            tau_days_e4: 300_000,
            ext_hedge_floor_bps: 1,
            survival_weight_bps: meridian_structured_svm::DEFAULT_SURVIVAL_WEIGHT_BPS,
        };
        let lsz = core::mem::size_of::<meridian_structured_svm::StructuredLegDesc>();
        unsafe {
            core::ptr::copy_nonoverlapping(
                &leg0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n81_hdr),
                lsz,
            );
        }
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(), // Non-admin!
                    c_sa.as_account_info(),
                    c_aa.as_account_info(),
                    c_ma.as_account_info(),
                    c_va.as_account_info(),
                    alice_usdc.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    c_mga.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n81_hdr + lsz],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // mBASIS-SOL: [P0-4] action=4 by non-admin rejected AND [P2-4] 0x84 wrong-mint/wrong-owner ATA rejected
        let b_mb = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            506,
            TEMPLATE_MBASIS_SOL,
            0,
            0,
            0,
            0,
            0,
            shares,
            seed,
            t0,
        );
        // Set expiry_ts_s = 0 (open-ended mBASIS) and test non-admin action=4 -> UnauthorizedCaller
        {
            load_pod_mut::<StructuredNoteSeries>(b_mb.series_acct.data_mut())
                .unwrap()
                .expiry_ts_s = 0;
        }
        write_lazer_at(&env, &sysvar_ix_acct, t0 + day, 150_000_000, 10);
        let n83_m = encode_structured_ix(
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    b_mb.series_acct.as_account_info(),
                    b_mb.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_m],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // [P2-4] 0x84 wrong-mint (USDC ATA instead of receipt mint) and wrong-owner ATA rejected
        let n84 = encode_structured_ix(
            StructuredOpcode::RequestNoteExitNotice,
            &ExitNoticeArgs { shares },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    b_mb.series_acct.as_account_info(),
                    b_mb.alice_nr_acct.as_account_info(),
                    alice_usdc.as_account_info(), // Wrong mint!
                ],
                &ix_buf[..n84],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );
        let bob_fake_mb_ata = SvmTestAccount::new_spl_token(
            [0x98u8; 32],
            *b_mb.mint_acct.as_account_info().key(),
            bob_pk,
            shares,
            true,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    b_mb.series_acct.as_account_info(),
                    b_mb.alice_nr_acct.as_account_info(),
                    bob_fake_mb_ata.as_account_info(), // Wrong owner!
                ],
                &ix_buf[..n84],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );
    }

    // ------------------------------------------------------------------------
    // [P1-2] TEMPLATE_RANGE_ACCRUAL at expiry cannot replay action=0 twice in same slot
    // ------------------------------------------------------------------------
    {
        let b_ra = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            507,
            TEMPLATE_RANGE_ACCRUAL,
            175_000_000,
            130_000_000,
            1_000,
            30,
            4, // 4 observations configured, skip straight to expiry
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 155_000_000, 10);
        let n83_0 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_AUTOCALL,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_ra.series_acct.as_account_info(),
                b_ra.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83_0],
        )
        .unwrap();
        let s = load_pod_ref::<StructuredNoteSeries>(b_ra.series_acct.data()).unwrap();
        assert_eq!(s.status, SERIES_STATUS_MATURED_PAR);
        assert_eq!(s.coupons_paid_count, 1); // At most 1 hit, NOT 4!
        assert_eq!(s.settled_payout_per_share_micro, 1_025_000);
        let _ = s;

        // Second same-slot replay MUST revert with SeriesNotActive!
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b_ra.series_acct.as_account_info(),
                    b_ra.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_0],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SeriesNotActive as u32)
        );
    }

    // ------------------------------------------------------------------------
    // [P0-4 & P1-3] TEMPLATE_CLN action=4 rejected + pre-expiry default_flag=0 / bad flag / stale / wrong program_id rejected
    // ------------------------------------------------------------------------
    {
        let b_cln = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            508,
            TEMPLATE_CLN,
            350,
            2_000,
            1_000,
            90,
            1,
            shares,
            seed,
            t0,
        );
        let exp_ts = load_pod_ref::<StructuredNoteSeries>(b_cln.series_acct.data())
            .unwrap()
            .expiry_ts_s;

        // [P0-4] action=4 MUST reject TEMPLATE_CLN with InvalidTemplateConfig
        write_lazer_at(&env, &sysvar_ix_acct, exp_ts, 150_000_000, 10);
        let n83_4 = encode_structured_ix(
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b_cln.series_acct.as_account_info(),
                    b_cln.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_4],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        let n83_3 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_CLN_DCR,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = exp_ts;

        // Pre-expiry no-default heartbeat (event_ts_s = exp_ts - 60, default_flag = 0)
        // Stale event_ts_s (exp_ts - 3_601, default_flag = 1)
        // Invalid default_flag = 2
        // Cross-cluster wrong program_id ([0xFF; 32])
        let bad_dcr_msgs = [
            build_cln_dcr_message(&STRUCTURED_ID, &b_cln.series_pk, exp_ts - 60, 0),
            build_cln_dcr_message(&STRUCTURED_ID, &b_cln.series_pk, exp_ts - 3_601, 1),
            build_cln_dcr_message(&STRUCTURED_ID, &b_cln.series_pk, exp_ts, 2),
            build_cln_dcr_message(&[0xFFu8; 32], &b_cln.series_pk, exp_ts, 0),
        ];
        for msg in bad_dcr_msgs {
            let mut ed_3 = [0u8; 512];
            let ed_3_len = write_ed25519_ix_data(
                &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
                &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
                &msg,
                SELF_INSTRUCTION_INDEX,
                &mut ed_3,
            )
            .unwrap();
            let _ = write_single_sysvar_instructions(
                &ED25519_PROGRAM_ID,
                &ed_3[..ed_3_len],
                sysvar_ix_acct.data_mut(),
            );
            assert_eq!(
                process_instruction(
                    &STRUCTURED_ID,
                    &[
                        env.admin_acct.as_account_info(),
                        b_cln.series_acct.as_account_info(),
                        b_cln.auth_acct.as_account_info(),
                        env.global_acct.as_account_info(),
                        sysvar_ix_acct.as_account_info(),
                    ],
                    &ix_buf[..n83_3],
                )
                .unwrap_err(),
                ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
            );
        }
    }

    // ------------------------------------------------------------------------
    // [P0-4 & P0-6] Active TEMPLATE_ETN: non-admin premature action=4 rejected,
    //               active 0x85 without Lazer rejected, underwater 0x85 marks live MTM ($0.25/sh)
    // ------------------------------------------------------------------------
    {
        let b_etn = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            509,
            TEMPLATE_ETN,
            0,
            0,
            0,
            365,
            0,
            shares,
            seed,
            t0,
        );
        // Non-admin premature action=4 -> UnauthorizedCaller
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10 * day, 75_000_000, 10);
        let n83_4 = encode_structured_ix(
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_4],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // Active ETN 0x85 WITHOUT Lazer (NO_ED25519_IX) -> InvalidOracleAttestation
        let n85_no_lazer = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 1,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_etn.alice_receipt_ata.as_account_info(),
                    b_etn.alice_nr_acct.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n85_no_lazer],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // Active ETN 0x85 WITH fresh Lazer at $75 -> (75/150)^2 = $0.25/share MTM payout (NOT $1.00 par!)
        let pre_alice = read_token_balance(&alice_usdc.as_account_info()).unwrap();
        let n85_mtm = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares,
                instant_exit: 1,
                lazer_ed25519_ix: 0,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                alice_usdc.as_account_info(),
                b_etn.alice_receipt_ata.as_account_info(),
                b_etn.alice_nr_acct.as_account_info(),
                b_etn.series_acct.as_account_info(),
                b_etn.auth_acct.as_account_info(),
                b_etn.mint_acct.as_account_info(),
                b_etn.vault_acct.as_account_info(),
                b_etn.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n85_mtm],
        )
        .unwrap();
        let got = read_token_balance(&alice_usdc.as_account_info()).unwrap() - pre_alice;
        assert!(got > 0 && got <= 2_500_000_000);
        assert_eq!(
            load_pod_ref::<StructuredNoteSeries>(b_etn.series_acct.data())
                .unwrap()
                .nav_per_share_micro,
            250_000
        );
    }

    // ------------------------------------------------------------------------
    // Terminal 0x85 underfunded vault pro-rata solvency cap (no bank-run drain)
    // ------------------------------------------------------------------------
    {
        let half_shares = 5_000_000_000u64; // $5,000 each for Alice & Bob
        let b_uf = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            510,
            TEMPLATE_BASIS_TRADE,
            0,
            0,
            1_000, // 10% coupon -> $1.10/share formula payout, but only ~$1.00 backed!
            30,
            1,
            half_shares,
            1_000, // Minimal seed so vault+margin holds ~$10,000.001 < $11,000 owed
            t0,
        );
        let (bob_nr_pk, bob_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_uf.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_nr_acct =
            SvmTestAccount::new(bob_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_rec_ata = SvmTestAccount::new_spl_token(
            [0x99u8; 32],
            *b_uf.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0, 150_000_000, 10);
        let n82_b = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: half_shares,
                max_total_debit_micro: half_shares * 2,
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_rec_ata.as_account_info(),
                bob_nr_acct.as_account_info(),
                b_uf.series_acct.as_account_info(),
                b_uf.auth_acct.as_account_info(),
                b_uf.mint_acct.as_account_info(),
                b_uf.vault_acct.as_account_info(),
                pool_acct.as_account_info(),
                b_uf.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n82_b],
        )
        .unwrap();

        // Settle at maturity -> formula payout = $1.10/share ($11,000 total owed vs $10,000.001 backed)
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 150_000_000, 10);
        let n83_4 = encode_structured_ix(
            StructuredOpcode::ObserveAutocallOrBreaker,
            &ObserveArgs {
                lazer_ed25519_ix: 0,
                action: OBSERVE_ACTION_MATURITY_SETTLE,
                _pad: [0; 6],
                funding_apr_bps: 0,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_uf.series_acct.as_account_info(),
                b_uf.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                b_uf.margin_acct.as_account_info(),
                b_uf.vault_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n83_4],
        )
        .unwrap();

        // Alice redeems 50% -> pro-rata capped at $5,000 (NOT $5,500!)
        let alice_got = redeem_all_shares(&env, &b_uf, &alice_signer, &alice_usdc, half_shares);
        assert_eq!(alice_got, 5_000_000_000);

        // Bob redeems remaining 50% -> also receives $5,000 (fair pro-rata, zero bank-run drain!)
        let bob_pre = read_token_balance(&bob_usdc.as_account_info()).unwrap();
        let n85_b = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: half_shares,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_rec_ata.as_account_info(),
                bob_nr_acct.as_account_info(),
                b_uf.series_acct.as_account_info(),
                b_uf.auth_acct.as_account_info(),
                b_uf.mint_acct.as_account_info(),
                b_uf.vault_acct.as_account_info(),
                b_uf.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n85_b],
        )
        .unwrap();
        let bob_got = read_token_balance(&bob_usdc.as_account_info()).unwrap() - bob_pre;
        assert_eq!(bob_got, 5_000_000_000);
    }
}

#[test]
fn test_phase1_stage2b_universal_4asset_fair_genesis_and_security_hardening() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 2048];
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let it_sz = core::mem::size_of::<RevealBidItem>();

    let launch_mint_pk = [0xD1u8; 32];
    let fake_usdc_mint_pk = [0xD2u8; 32];
    let launch_mint_acct = new_spl_mint(launch_mint_pk, env.admin_pk, 6);
    let usdc_mint_acct = new_spl_mint(env.usdc_mint_pk, env.admin_pk, 6);
    let fake_usdc_mint_acct = new_spl_mint(fake_usdc_mint_pk, env.admin_pk, 6);

    let creator_tok = SvmTestAccount::new_spl_token(
        [0xD3u8; 32],
        launch_mint_pk,
        env.admin_pk,
        50_000_000,
        true,
    );
    let creator_usdc = SvmTestAccount::new_spl_token(
        [0xD4u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        500_000_000_000,
        true,
    );
    let creator_fake_usdc = SvmTestAccount::new_spl_token(
        [0xD5u8; 32],
        fake_usdc_mint_pk,
        env.admin_pk,
        100_000_000_000,
        true,
    );

    let alice_pk = [0xE1u8; 32];
    let bob_pk = [0xE2u8; 32];
    let charlie_pk = [0xE3u8; 32];
    let dave_pk = [0xE4u8; 32];
    let alice = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 50_000_000, 0);
    let bob = SvmTestAccount::new(bob_pk, SYSTEM_PROGRAM_ID, true, true, 50_000_000, 0);
    let charlie = SvmTestAccount::new(charlie_pk, SYSTEM_PROGRAM_ID, true, true, 50_000_000, 0);
    let dave = SvmTestAccount::new(dave_pk, SYSTEM_PROGRAM_ID, true, true, 50_000_000, 0);

    let alice_usdc = SvmTestAccount::new_spl_token(
        [0xF1u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        500_000_000_000,
        true,
    );
    let bob_usdc = SvmTestAccount::new_spl_token(
        [0xF2u8; 32],
        env.usdc_mint_pk,
        bob_pk,
        500_000_000_000,
        true,
    );
    let charlie_usdc = SvmTestAccount::new_spl_token(
        [0xF3u8; 32],
        env.usdc_mint_pk,
        charlie_pk,
        500_000_000_000,
        true,
    );
    let dave_usdc = SvmTestAccount::new_spl_token(
        [0xF4u8; 32],
        env.usdc_mint_pk,
        dave_pk,
        500_000_000_000,
        true,
    );
    let dave_tok =
        SvmTestAccount::new_spl_token([0xF5u8; 32], launch_mint_pk, dave_pk, 0, true);
    let alice_tok =
        SvmTestAccount::new_spl_token([0xF6u8; 32], launch_mint_pk, alice_pk, 0, true);

    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        1024,
    );

    let write_vrf = |sysvar: &SvmTestAccount,
                     auc_acct: &SvmTestAccount,
                     auc_pk: &[u8; 32],
                     vrf_slot: u64,
                     root: &[u8; 32],
                     entries: &[(u8, u64)],
                     bid_count: u64,
                     escrow_sum: u64| {
        let mut hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        for &(b, amt) in entries {
            hist[b as usize] = amt;
        }
        let hist_hash = hash_price_histogram_usdc(&hist);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;
        let msg = build_genesis_vrf_close_msg(
            auc_pk,
            vrf_slot,
            root,
            &hist_hash,
            &commit_chain,
            bid_count,
            escrow_sum,
            0,
        );
        let mut ed = [0u8; 768];
        let len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ =
            write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed[..len], sysvar.data_mut());
    };

    // ========================================================================
    // 1. GENESIS_TARGET_PREDICTION (2): Sealed opening probability p* + GlobalConfig usdc_mint check
    // ========================================================================
    {
        let auc_id = 2_001u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        // Prediction anchor_floor_price_micro > $1.00 (1_000_000) MUST fail InvalidTemplateConfig!
        let bad_pred_floor = InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_PREDICTION,
            bump: auc_bump,
            auth_bump,
            _pad: [0; 5],
            total_supply_lots: 100_000,
            anchor_floor_price_micro: 1_000_001,
            organic_quorum_micro: 10_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 500,
            tee_bond_micro: 2_000_000_000,
            target_mint_or_market: launch_mint_pk,
        };
        let n = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &bad_pred_floor,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // Optional trailing GlobalConfig (accounts[11]) rejects non-canonical usdc_mint!
        let good_pred = InitGenesisArgs {
            anchor_floor_price_micro: 50_000, // $0.05 probability floor
            ..bad_pred_floor
        };
        let n = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &good_pred,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_fake_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    fake_usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // Canonical GlobalConfig + valid $0.05 prediction floor succeeds!
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        let salt_a = [0x21u8; 32];
        let salt_b = [0x22u8; 32];
        let ca = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 700_000, 40_000_000_000, &salt_a);
        let cb = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 550_000, 20_000_000_000, &salt_b);
        let (br_a_pk, br_a_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br_b_pk, br_b_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_a = SvmTestAccount::new(br_a_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br_b = SvmTestAccount::new(br_b_pk, STRUCTURED_ID, false, true, 5_000_000, 128);

        for (signer, ata, br, seq, bump, esc, cm) in [
            (&alice, &alice_usdc, &br_a, 0u32, br_a_b, 40_000_000_000u64, ca),
            (&bob, &bob_usdc, &br_b, 1u32, br_b_b, 20_000_000_000u64, cb),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }

        let ticks = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .bucket_tick_prices_micro;
        let ba = find_bucket_idx(&ticks, 700_000).unwrap();
        let bb = find_bucket_idx(&ticks, 550_000).unwrap();
        assert_ne!(ba, bb);
        let l0 = sum_tree_leaf_hash(&alice_pk, 0, ba, 40_000_000_000, &ca);
        let l1 = sum_tree_leaf_hash(&bob_pk, 1, bb, 20_000_000_000, &cb);
        let root = sum_tree_node_hash(&l0, 1, 40_000_000_000, &l1, 1, 20_000_000_000);
        write_vrf(
            &sysvar_ix_acct,
            &auc_acct,
            &auc_pk,
            1_200,
            &root,
            &[(ba, 40_000_000_000), (bb, 20_000_000_000)],
            2,
            60_000_000_000,
        );

        let fin = FinalizeP1Args {
            sum_tree_root: root,
            root_total_escrow_micro: 60_000_000_000,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 2,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let b0 = FinalizeP1BucketEntry {
            bucket_idx: ba,
            _pad: [0; 7],
            amount_usdc_micro: 40_000_000_000,
        };
        let b1 = FinalizeP1BucketEntry {
            bucket_idx: bb,
            _pad: [0; 7],
            amount_usdc_micro: 20_000_000_000,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &b0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
            core::ptr::copy_nonoverlapping(
                &b1 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b + e_sz),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + 2 * e_sz],
        )
        .unwrap();

        // Clear P1 (Alice fills P1 supply @ ~$0.70, Bob rolls 100% to P2) & transition P1 -> P2,
        // then Charlie joins Bob in P2 targeting exact $0.50005 clearing -> derive p* = 50.00%
        let item_a = RevealBidItem {
            bid_seq: 0,
            _pad: [0; 4],
            max_price_micro: 700_000,
            salt: salt_a,
        };
        let item_b = RevealBidItem {
            bid_seq: 1,
            _pad: [0; 4],
            max_price_micro: 550_000,
            salt: salt_b,
        };
        let n8d_1 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 2,
                finalize_epoch: 1,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_a as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_1),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &item_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_1 + it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_a.as_account_info(),
                alice_usdc.as_account_info(),
                br_b.as_account_info(),
                bob_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_1 + 2 * it_sz],
        )
        .unwrap();

        let rem_p2 = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .p2_supply_lots;
        let charlie_esc = rem_p2
            .saturating_mul(500_050)
            .saturating_sub(20_000_000_000);
        let salt_c = [0x23u8; 32];
        let cc = compute_bid_commit_hash(&auc_pk, &charlie_pk, 2, 550_000, charlie_esc, &salt_c);
        let (br_c_pk, br_c_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &2u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_c = SvmTestAccount::new(br_c_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let n89_c = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 2,
                receipt_bump: br_c_b,
                _pad: [0; 3],
                escrow_usdc_micro: charlie_esc,
                bid_commit: cc,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                charlie_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br_c.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89_c],
        )
        .unwrap();

        let item_c = RevealBidItem {
            bid_seq: 2,
            _pad: [0; 4],
            max_price_micro: 550_000,
            salt: salt_c,
        };
        let n8d_2 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 2,
                finalize_epoch: 2,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_2),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &item_c as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_2 + it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_b.as_account_info(),
                bob_usdc.as_account_info(),
                br_c.as_account_info(),
                charlie_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_2 + 2 * it_sz],
        )
        .unwrap();

        let pred_auc = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
        assert_eq!(pred_auc.phase, GENESIS_PHASE_SETTLED);
        assert_eq!(pred_auc.target_kind, GENESIS_TARGET_PREDICTION);
        let p_star_bps = derive_prediction_opening_prob_bps(
            pred_auc.last_clearing_price_micro,
            pred_auc.anchor_floor_price_micro,
        );
        assert_eq!(p_star_bps, 5_000); // 50.00% opening probability vector p* in [100, 9_900]
        assert_eq!(pred_auc.settlement_derived_bps, 5_000); // Persisted on-chain at 0x8D(2)!
    }

    // ========================================================================
    // 2. GENESIS_TARGET_STRUCTURED_NOTE (3): Sealed bookbuilding launch & clearing
    // ========================================================================
    {
        let auc_id = 2_002u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_STRUCTURED_NOTE,
                bump: auc_bump,
                auth_bump,
                _pad: [0; 5],
                total_supply_lots: 50_000,
                anchor_floor_price_micro: 980_000, // $0.98 floor
                organic_quorum_micro: 15_000_000_000,
                max_bid_usdc_micro: 200_000_000_000,
                min_slot_delay: 10,
                vest_slots: 500,
                tee_bond_micro: 0,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        let salt_sn = [0x31u8; 32];
        let c_sn =
            compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 1_000_000, 50_000_000_000, &salt_sn);
        let (br_pk, br_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br = SvmTestAccount::new(br_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let n89 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 0,
                receipt_bump: br_b,
                _pad: [0; 3],
                escrow_usdc_micro: 50_000_000_000,
                bid_commit: c_sn,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                alice_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89],
        )
        .unwrap();

        let root = sum_tree_leaf_hash(&alice_pk, 0, 0, 50_000_000_000, &c_sn);
        write_vrf(
            &sysvar_ix_acct,
            &auc_acct,
            &auc_pk,
            1_200,
            &root,
            &[(0, 50_000_000_000)],
            1,
            50_000_000_000,
        );
        let n8b = encode_structured_ix(
            StructuredOpcode::FinalizeP1VrfClose,
            &FinalizeP1Args {
                sum_tree_root: root,
                root_total_escrow_micro: 50_000_000_000,
                vrf_close_slot: 1_200,
                root_bid_count: 1,
                ed25519_ix: 0,
                num_nonzero_buckets: 1,
                _pad: [0; 2],
                below_floor_escrow_micro: 0,
            },
            &mut ix_buf,
        );
        let ent = FinalizeP1BucketEntry {
            bucket_idx: 0,
            _pad: [0; 7],
            amount_usdc_micro: 50_000_000_000,
        };
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ent as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + e_sz],
        )
        .unwrap();

        let item_sn = RevealBidItem {
            bid_seq: 0,
            _pad: [0; 4],
            max_price_micro: 1_000_000,
            salt: salt_sn,
        };
        let n8d_1 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 1,
                finalize_epoch: 1,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_sn as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_1),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br.as_account_info(),
                alice_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_1 + it_sz],
        )
        .unwrap();

        let n8d_2 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 1,
                finalize_epoch: 2,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_sn as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_2),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br.as_account_info(),
                alice_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_2 + it_sz],
        )
        .unwrap();

        let sn_auc = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
        assert_eq!(sn_auc.phase, GENESIS_PHASE_SETTLED);
        assert_eq!(sn_auc.target_kind, GENESIS_TARGET_STRUCTURED_NOTE);
        let (alloc_shares, spread_bps) = compute_structured_bookbuild_allocation(
            sn_auc.last_clearing_price_micro,
            sn_auc.anchor_floor_price_micro,
            sn_auc.total_cleared_usdc_micro,
        )
        .unwrap();
        assert!(alloc_shares > 0);
        assert_eq!(sn_auc.settlement_bookbuild_shares, alloc_shares);
        assert_eq!(sn_auc.settlement_derived_bps, spread_bps);
    }

    // ========================================================================
    // 3. Full 20-Epoch P2 CCA (GENESIS_TARGET_PERP) + P1 Outbid Retail 100% Rollover
    //    + 0x8E Stop-Loss (0% skim) vs >2x Windfall (20%/65% skim) + 0x8F + 0x90
    // ========================================================================
    {
        let auc_id = 2_003u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        let tee_bond = 10_000_000_000u64;
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_PERP,
                bump: auc_bump,
                auth_bump,
                _pad: [0; 5],
                total_supply_lots: 1_000_000,
                anchor_floor_price_micro: 20_000,
                organic_quorum_micro: 20_000_000_000, // $20k -> $73.68k raised at bucket 127 > 3.375x ($67.5k) -> hits exact 45% cap (360k lots)
                max_bid_usdc_micro: 200_000_000_000,
                min_slot_delay: 10,
                vest_slots: 1_000,
                tee_bond_micro: tee_bond,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        // P1 bids: Alice (whale $100k @ $0.60 -> triggers 45% elastic pull-forward cap on 800k auctionable lots) and Bob (retail $20k @ $0.05)
        let salt_w = [0x41u8; 32];
        let salt_r = [0x42u8; 32];
        let cw = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 600_000, 100_000_000_000, &salt_w);
        let cr = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 50_000, 20_000_000_000, &salt_r);
        let (br_w_pk, br_w_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br_r_pk, br_r_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_w = SvmTestAccount::new(br_w_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br_r = SvmTestAccount::new(br_r_pk, STRUCTURED_ID, false, true, 5_000_000, 128);

        for (signer, ata, br, seq, bump, esc, cm) in [
            (&alice, &alice_usdc, &br_w, 0u32, br_w_b, 100_000_000_000u64, cw),
            (&bob, &bob_usdc, &br_r, 1u32, br_r_b, 20_000_000_000u64, cr),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }

        let ticks = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .bucket_tick_prices_micro;
        let bw = find_bucket_idx(&ticks, 600_000).unwrap();
        let br_idx = find_bucket_idx(&ticks, 50_000).unwrap();
        let lw = sum_tree_leaf_hash(&alice_pk, 0, bw, 100_000_000_000, &cw);
        let lr = sum_tree_leaf_hash(&bob_pk, 1, br_idx, 20_000_000_000, &cr);
        let root = sum_tree_node_hash(&lw, 1, 100_000_000_000, &lr, 1, 20_000_000_000);
        write_vrf(
            &sysvar_ix_acct,
            &auc_acct,
            &auc_pk,
            1_200,
            &root,
            &[(bw, 100_000_000_000), (br_idx, 20_000_000_000)],
            2,
            120_000_000_000,
        );

        // Adversarial 0x8B checks: duplicate bucket_idx & mismatched escrow rejected before honest 0x8B
        {
            let fin_dup = FinalizeP1Args {
                sum_tree_root: root,
                root_total_escrow_micro: 120_000_000_000,
                vrf_close_slot: 1_200,
                root_bid_count: 2,
                ed25519_ix: 0,
                num_nonzero_buckets: 2,
                _pad: [0; 2],
                below_floor_escrow_micro: 0,
            };
            let d0 = FinalizeP1BucketEntry {
                bucket_idx: bw,
                _pad: [0; 7],
                amount_usdc_micro: 100_000_000_000,
            };
            let d1 = FinalizeP1BucketEntry {
                bucket_idx: bw, // duplicate bucket index!
                _pad: [0; 7],
                amount_usdc_micro: 20_000_000_000,
            };
            let n8b =
                encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_dup, &mut ix_buf);
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &d0 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8b),
                    e_sz,
                );
                core::ptr::copy_nonoverlapping(
                    &d1 as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8b + e_sz),
                    e_sz,
                );
            }
            assert_eq!(
                process_instruction(
                    &STRUCTURED_ID,
                    &[
                        env.admin_acct.as_account_info(),
                        auc_acct.as_account_info(),
                        env.global_acct.as_account_info(),
                        sysvar_ix_acct.as_account_info(),
                    ],
                    &ix_buf[..n8b + 2 * e_sz],
                )
                .unwrap_err(),
                ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
            );
        }

        // Honest 0x8B FinalizeP1VrfClose
        let fin_ok = FinalizeP1Args {
            sum_tree_root: root,
            root_total_escrow_micro: 120_000_000_000,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 2,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let ew = FinalizeP1BucketEntry {
            bucket_idx: bw,
            _pad: [0; 7],
            amount_usdc_micro: 100_000_000_000,
        };
        let er = FinalizeP1BucketEntry {
            bucket_idx: br_idx,
            _pad: [0; 7],
            amount_usdc_micro: 20_000_000_000,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_ok, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ew as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
            core::ptr::copy_nonoverlapping(
                &er as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b + e_sz),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + 2 * e_sz],
        )
        .unwrap();
        let auc_p1 = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
        assert_eq!(auc_p1.p1_quorum_met, 1);
        assert_eq!(auc_p1.pol_reserve_lots, 200_000);
        assert_eq!(auc_p1.p1_supply_lots, 360_000); // 45% elastic cap of 800,000 auctionable lots
        assert_eq!(auc_p1.p2_supply_lots, 440_000);
        let _ = auc_p1;

        // Adversarial 0x8C wrong-owner challenger_usdc_ata rejected with UnauthorizedCaller
        {
            let n8c = encode_structured_ix(
                StructuredOpcode::ChallengeTeeSettlement,
                &ChallengeTeeArgs {
                    bid_seq: 0,
                    claimed_bucket_idx: bw,
                    proof_depth: 0,
                    mode: 0,
                    claimed_leaf_count: 1,
                    claimed_escrow_micro: 0,
                    leaf_index: 0,
                    _pad2: 0,
                },
                &mut ix_buf,
            );
            assert_eq!(
                process_instruction(
                    &STRUCTURED_ID,
                    &[
                        bob.as_account_info(),
                        alice_usdc.as_account_info(), // Wrong owner (Alice != Bob)!
                        auc_acct.as_account_info(),
                        auth_acct.as_account_info(),
                        br_w.as_account_info(),
                        uv.as_account_info(),
                        env.tok_prog_acct.as_account_info(),
                    ],
                    &ix_buf[..n8c],
                )
                .unwrap_err(),
                ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
            );
        }

        // Adversarial 0x8D duplicate bid_receipt_pda rejected with DuplicateAccountAlias
        let item_w = RevealBidItem {
            bid_seq: 0,
            _pad: [0; 4],
            max_price_micro: 600_000,
            salt: salt_w,
        };
        let item_r = RevealBidItem {
            bid_seq: 1,
            _pad: [0; 4],
            max_price_micro: 50_000,
            salt: salt_r,
        };
        {
            let n8d_dup = encode_structured_ix(
                StructuredOpcode::RevealAndClearGenesisBatch,
                &RevealClearArgs {
                    item_count: 2,
                    finalize_epoch: 1,
                    _pad: [0; 5],
                },
                &mut ix_buf,
            );
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &item_w as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d_dup),
                    it_sz,
                );
                core::ptr::copy_nonoverlapping(
                    &item_w as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d_dup + it_sz),
                    it_sz,
                );
            }
            assert_eq!(
                process_instruction(
                    &STRUCTURED_ID,
                    &[
                        env.admin_acct.as_account_info(),
                        auc_acct.as_account_info(),
                        auth_acct.as_account_info(),
                        uv.as_account_info(),
                        env.tok_prog_acct.as_account_info(),
                        br_w.as_account_info(),
                        alice_usdc.as_account_info(),
                        br_w.as_account_info(), // Duplicate receipt!
                        alice_usdc.as_account_info(),
                    ],
                    &ix_buf[..n8d_dup + 2 * it_sz],
                )
                .unwrap_err(),
                ProgramError::Custom(StructuredError::DuplicateAccountAlias as u32)
            );
        }

        // 0x8D(finalize_epoch = 1): clears Whale in P1 @ $0.222222 and 100% auto-rolls outbid Bob into P2!
        let n8d_p1 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 2,
                finalize_epoch: 1,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_w as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p1),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &item_r as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p1 + it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_w.as_account_info(),
                alice_usdc.as_account_info(),
                br_r.as_account_info(),
                bob_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_p1 + 2 * it_sz],
        )
        .unwrap();

        let br_w_state = load_pod_ref::<GenesisBidReceipt>(br_w.data()).unwrap();
        assert_eq!(br_w_state.status, BID_STATUS_CUSTODY_LOCKED);
        assert_eq!(br_w_state.phase_filled, BID_PHASE_1);
        assert!(
            (359_900..=360_000).contains(&br_w_state.allocated_lots),
            "expected ~360,000 lots (<= 45% cap with integer floor safety), got {}",
            br_w_state.allocated_lots
        );
        let _ = br_w_state;

        let br_r_state = load_pod_ref::<GenesisBidReceipt>(br_r.data()).unwrap();
        assert_eq!(br_r_state.status, BID_STATUS_COMMITTED);
        assert_eq!(br_r_state.phase_filled, BID_PHASE_ROLLED_P2);
        assert_eq!(br_r_state.escrow_usdc_micro, 20_000_000_000);
        let _ = br_r_state;

        let auc_p2 = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
        assert_eq!(auc_p2.phase, GENESIS_PHASE_P2_CCA);
        assert_eq!(auc_p2.p2_epoch_demand_usdc, [1_000_000_000u64; GENESIS_P2_EPOCHS]);
        let _ = auc_p2;

        // Commit 2 P2 bids: Charlie (sniper @ $0.05) & Dave (vested holder @ $0.05)
        let salt_c = [0x43u8; 32];
        let salt_d = [0x44u8; 32];
        let cc = compute_bid_commit_hash(&auc_pk, &charlie_pk, 2, 50_000, 5_000_000_000, &salt_c);
        let cd = compute_bid_commit_hash(&auc_pk, &dave_pk, 3, 50_000, 5_000_000_000, &salt_d);
        let (br_c_pk, br_c_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &2u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br_d_pk, br_d_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &dave_pk, &3u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_c = SvmTestAccount::new(br_c_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br_d = SvmTestAccount::new(br_d_pk, STRUCTURED_ID, false, true, 5_000_000, 128);

        for (signer, ata, br, seq, bump, esc, cm) in [
            (&charlie, &charlie_usdc, &br_c, 2u32, br_c_b, 5_000_000_000u64, cc),
            (&dave, &dave_usdc, &br_d, 3u32, br_d_b, 5_000_000_000u64, cd),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }

        // Run ALL 20 sequential P2 CCA epochs via 0x8D(finalize_epoch = 3)!
        let item_c = RevealBidItem {
            bid_seq: 2,
            _pad: [0; 4],
            max_price_micro: 50_000,
            salt: salt_c,
        };
        let item_d = RevealBidItem {
            bid_seq: 3,
            _pad: [0; 4],
            max_price_micro: 50_000,
            salt: salt_d,
        };
        for (item, br, ata) in [
            (&item_r, &br_r, &bob_usdc),
            (&item_c, &br_c, &charlie_usdc),
            (&item_d, &br_d, &dave_usdc),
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
            unsafe {
                core::ptr::copy_nonoverlapping(
                    item as *const _ as *const u8,
                    ix_buf.as_mut_ptr().add(n8d_ep),
                    it_sz,
                );
            }
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    br.as_account_info(),
                    ata.as_account_info(),
                ],
                &ix_buf[..n8d_ep + it_sz],
            )
            .unwrap();
        }
        // Step remaining 17 P2 CCA epochs (3..20)
        let n8d_ep_empty = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 0,
                finalize_epoch: 3,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        for _ in 3..GENESIS_P2_EPOCHS {
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8d_ep_empty],
            )
            .unwrap();
        }
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .current_p2_epoch,
            GENESIS_P2_EPOCHS as u8
        );
        // 21st P2 CCA epoch MUST fail InvalidGenesisPhase!
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8d_ep_empty],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidGenesisPhase as u32)
        );

        // Settle all 3 revealed P2 receipts (Bob, Charlie, Dave) atomically via 0x8D(finalize_epoch = 2)
        // locking the global P2 clearing price and seeding POL at exact 1.00x parity!
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_c.data())
                .unwrap()
                .status,
            BID_STATUS_REVEALED
        );
        let n8d_settle = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 3,
                finalize_epoch: 2,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_r as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_settle),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &item_c as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_settle + it_sz),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &item_d as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_settle + 2 * it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_r.as_account_info(),
                bob_usdc.as_account_info(),
                br_c.as_account_info(),
                charlie_usdc.as_account_info(),
                br_d.as_account_info(),
                dave_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_settle + 3 * it_sz],
        )
        .unwrap();
        {
            let auc_done = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
            assert_eq!(auc_done.phase, GENESIS_PHASE_SETTLED);
            assert!(auc_done.pol_token_lots >= 200_000);
            assert_eq!(
                auc_done.pol_usdc_micro,
                auc_done.pol_token_lots * auc_done.last_clearing_price_micro
            );
        }
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_c.data())
                .unwrap()
                .phase_filled,
            BID_PHASE_2
        );

        // Adversarial 0x8E wrong-owner ATA rejected with UnauthorizedCaller
        let n8e_w = encode_structured_ix(
            StructuredOpcode::EarlySellGenesisAllocation,
            &EarlySellArgs {
                bid_seq: 0,
                _pad: [0; 4],
                lots_to_sell: 100_000,
                min_usdc_out_micro: 1,
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice.as_account_info(),
                    bob_usdc.as_account_info(), // Wrong owner!
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br_w.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8e_w],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );
        // Adversarial 0x8E slippage guard (`min_usdc_out_micro = u64::MAX`) -> SlippageExceeded (7013)
        let n8e_slip = encode_structured_ix(
            StructuredOpcode::EarlySellGenesisAllocation,
            &EarlySellArgs {
                bid_seq: 0,
                _pad: [0; 4],
                lots_to_sell: 100_000,
                min_usdc_out_micro: u64::MAX,
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice.as_account_info(),
                    alice_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br_w.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8e_slip],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SlippageExceeded as u32)
        );

        // 0x8E Stop-Loss (Alice P1 entry $0.277777 sells 100k lots into POL @ ~$0.05 -> 0% profit skim!)
        let alice_pre = read_token_balance(&alice_usdc.as_account_info()).unwrap();
        let pol_u_pre = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .pol_usdc_micro;
        let pol_t_pre = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .pol_token_lots;
        let n8e_alice = encode_structured_ix(
            StructuredOpcode::EarlySellGenesisAllocation,
            &EarlySellArgs {
                bid_seq: 0,
                _pad: [0; 4],
                lots_to_sell: 100_000,
                min_usdc_out_micro: 1,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                alice_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br_w.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8e_alice],
        )
        .unwrap();
        let alice_payout = read_token_balance(&alice_usdc.as_account_info()).unwrap() - alice_pre;
        // Exact stop-loss check: raw_out - 50 bps fee == alice_payout (0% profit skim!)
        let expected_new_u =
            ((pol_u_pre as u128) * (pol_t_pre as u128)).div_ceil((pol_t_pre + 100_000) as u128)
                as u64;
        let expected_raw_out = pol_u_pre - expected_new_u;
        let expected_fee = ((expected_raw_out as u128) * 50).div_ceil(10_000) as u64;
        assert_eq!(alice_payout, expected_raw_out - expected_fee);

        // 0x8E Charlie exits full P2 allocation cleanly into POL (at/below entry after Alice's sell -> 0% skim)
        let c_lots = load_pod_ref::<GenesisBidReceipt>(br_c.data())
            .unwrap()
            .allocated_lots;
        assert!(c_lots > 0);
        let charlie_pre = read_token_balance(&charlie_usdc.as_account_info()).unwrap();
        let pol_u_pre_c = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .pol_usdc_micro;
        let n8e_c = encode_structured_ix(
            StructuredOpcode::EarlySellGenesisAllocation,
            &EarlySellArgs {
                bid_seq: 2,
                _pad: [0; 4],
                lots_to_sell: c_lots,
                min_usdc_out_micro: 1,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                charlie_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br_c.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8e_c],
        )
        .unwrap();
        let charlie_payout =
            read_token_balance(&charlie_usdc.as_account_info()).unwrap() - charlie_pre;
        assert!(charlie_payout > 0);
        let pol_u_post_c = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .pol_usdc_micro;
        assert_eq!(pol_u_pre_c - charlie_payout, pol_u_post_c);

        // Adversarial 0x8F wrong-owner bidder_token_ata rejected with UnauthorizedCaller
        let n8f_d = encode_structured_ix(
            StructuredOpcode::ClaimVestedGenesisTokens,
            &ClaimGenesisArgs { bid_seq: 3 },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    dave.as_account_info(),
                    alice_tok.as_account_info(), // Wrong owner (Alice != Dave)!
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br_d.as_account_info(),
                    tv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8f_d],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // 0x8F Post-vesting SPL unlock succeeds for Dave
        let d_lots = load_pod_ref::<GenesisBidReceipt>(br_d.data())
            .unwrap()
            .allocated_lots;
        process_instruction(
            &STRUCTURED_ID,
            &[
                dave.as_account_info(),
                dave_tok.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br_d.as_account_info(),
                tv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8f_d],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&dave_tok.as_account_info()).unwrap(),
            d_lots
        );
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_d.data())
                .unwrap()
                .status,
            BID_STATUS_CLAIMED
        );

        // 0x90 Creator reclaims unslashed $10k TEE bond
        let creator_pre = read_token_balance(&creator_usdc.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                creator_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&creator_usdc.as_account_info()).unwrap() - creator_pre,
            tee_bond
        );
    }

    // ========================================================================
    // 4. Adversarial Security Rejections (0x88, 0x89, 0x8A)
    // ========================================================================
    {
        let auc_id = 2_004u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        let base = InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_bump,
            auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 22_000_000_000,
            max_bid_usdc_micro: 100_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 0,
            target_mint_or_market: launch_mint_pk,
        };

        // target_kind = 4 -> InvalidTemplateConfig
        let bad_kind = InitGenesisArgs {
            target_kind: 4,
            ..base
        };
        let n = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &bad_kind,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // vest_slots = 0 -> InvalidTemplateConfig (blocks instant-unlock bypass!)
        let zero_vest = InitGenesisArgs {
            vest_slots: 0,
            min_slot_delay: 0,
            ..base
        };
        let n = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &zero_vest,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // Wrong-owner creator_usdc_ata & creator_token_ata -> UnauthorizedCaller
        let n = encode_structured_ix(StructuredOpcode::InitFairGenesisAuction, &base, &mut ix_buf);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    alice_usdc.as_account_info(), // Wrong owner!
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    alice_tok.as_account_info(), // Wrong owner!
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // Valid 0x88 init so we can test 0x89 & 0x8A adversarial checks
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        let (br0_pk, br0_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br0 = SvmTestAccount::new(br0_pk, STRUCTURED_ID, false, true, 5_000_000, 128);

        // 0x89 zero bid_commit -> InvalidCommitPreimage
        let n89_zero = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 0,
                receipt_bump: br0_b,
                _pad: [0; 3],
                escrow_usdc_micro: 1_000_000_000,
                bid_commit: [0u8; 32],
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice.as_account_info(),
                    alice_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    br0.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89_zero],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidCommitPreimage as u32)
        );

        // 0x89 wrong-owner bidder_usdc_ata -> UnauthorizedCaller
        let n89_ok = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 0,
                receipt_bump: br0_b,
                _pad: [0; 3],
                escrow_usdc_micro: 1_000_000_000,
                bid_commit: [0xABu8; 32],
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice.as_account_info(),
                    bob_usdc.as_account_info(), // Wrong owner!
                    auc_acct.as_account_info(),
                    br0.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89_ok],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // Legitimate commit then post-w_min_slot cancel rejection in 0x8A!
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                alice_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br0.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89_ok],
        )
        .unwrap();

        // Advance host clock past w_min_slot by setting w_min_slot = start_slot
        {
            let a_mut = load_pod_mut::<FairGenesisAuction>(auc_acct.data_mut()).unwrap();
            a_mut.w_min_slot = a_mut.start_slot;
        }
        let n8a = encode_structured_ix(
            StructuredOpcode::CancelGenesisBid,
            &CancelBidArgs { bid_seq: 0 },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice.as_account_info(),
                    alice_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br0.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8a],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::CancelWindowClosed as u32)
        );
    }
}

#[test]
fn test_phase1_stage1_round2_adversarial_regressions() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 512];
    let t0 = 1_700_000_000i64;
    let day = 86_400i64;
    let shares = 10_000_000_000u64; // $10,000 par
    let seed = 20_000_000_000u64;

    let alice_pk = [0xA2u8; 32];
    let bob_pk = [0xB3u8; 32];
    let attacker_pk = [0x99u8; 32];
    let alice_signer = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let bob_signer = SvmTestAccount::new(bob_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let attacker_signer =
        SvmTestAccount::new(attacker_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);

    let creator_usdc = SvmTestAccount::new_spl_token(
        [0xC1u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        10_000_000_000_000,
        true,
    );
    let alice_usdc = SvmTestAccount::new_spl_token(
        [0xC2u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        10_000_000_000_000,
        true,
    );
    let bob_usdc = SvmTestAccount::new_spl_token(
        [0xC3u8; 32],
        env.usdc_mint_pk,
        bob_pk,
        10_000_000_000_000,
        true,
    );
    let attacker_usdc = SvmTestAccount::new_spl_token(
        [0xC4u8; 32],
        env.usdc_mint_pk,
        attacker_pk,
        10_000_000_000_000,
        true,
    );
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        2048,
    );
    let mlp_vault_acct = SvmTestAccount::new([0x21u8; 32], CLEARING_ID, false, false, 1, 0);

    // Legitimate protocol Pool #1 (`authority == global.admin_authority`)
    let (pool_pk, pool_bump) =
        derive_pda(&[SEED_OP_AMM_POOL, &1u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
    let pool_acct = SvmTestAccount::new(pool_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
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

    // [R2-P0-1] Reject e_mlp_micro == 0 and non-admin when GlobalConfig passed to 0x80
    let zero_mlp_args = InitOpAmmPoolArgs {
        e_mlp_micro: 0,
        ..base_pool_args
    };
    let n80_zero =
        encode_structured_ix(StructuredOpcode::InitOpAmmPool, &zero_mlp_args, &mut ix_buf);
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                pool_acct.as_account_info(),
                mlp_vault_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n80_zero],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
    );
    let n80_ok = encode_structured_ix(
        StructuredOpcode::InitOpAmmPool,
        &base_pool_args,
        &mut ix_buf,
    );
    assert_eq!(
        process_instruction(
            &STRUCTURED_ID,
            &[
                attacker_signer.as_account_info(),
                pool_acct.as_account_info(),
                mlp_vault_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n80_ok],
        )
        .unwrap_err(),
        ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
    );
    process_instruction(
        &STRUCTURED_ID,
        &[
            env.admin_acct.as_account_info(),
            pool_acct.as_account_info(),
            mlp_vault_acct.as_account_info(),
            env.sys_prog_acct.as_account_info(),
            env.global_acct.as_account_info(),
        ],
        &ix_buf[..n80_ok],
    )
    .unwrap();

    // ========================================================================
    // [R2-P0-1 / R3-P1-1]: `0x80 InitOpAmmPool` unconditionally requires `global_config`
    //            (omitting it -> `NotEnoughAccountKeys`, non-admin -> `UnauthorizedCaller` 7005,
    //            blocking canonical `pool_id` squatting); defense-in-depth `0x82` ALSO rejects
    //            any artificially injected rogue pool (`authority != global_admin`) with 7005!
    // ========================================================================
    {
        let (rogue_pk, rogue_bump) =
            derive_pda(&[SEED_OP_AMM_POOL, &99u16.to_le_bytes()], &STRUCTURED_ID).unwrap();
        let rogue_pool_acct =
            SvmTestAccount::new(rogue_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
        let rogue_args = InitOpAmmPoolArgs {
            pool_id: 99,
            bump: rogue_bump,
            ..base_pool_args
        };
        let n80_rogue =
            encode_structured_ix(StructuredOpcode::InitOpAmmPool, &rogue_args, &mut ix_buf);
        // (a) Omitting accounts[4] = global_config MUST reject with NotEnoughAccountKeys
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    attacker_signer.as_account_info(),
                    rogue_pool_acct.as_account_info(),
                    mlp_vault_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n80_rogue],
            )
            .unwrap_err(),
            ProgramError::NotEnoughAccountKeys
        );
        // (b) Passing global_config with non-admin attacker_pk MUST reject with UnauthorizedCaller (7005)
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    attacker_signer.as_account_info(),
                    rogue_pool_acct.as_account_info(),
                    mlp_vault_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n80_rogue],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );
        // (c) Defense-in-depth: artificially inject a rogue OpAmmPoolState (`authority = attacker_pk`)
        //     to verify `0x82` ALSO rejects it with UnauthorizedCaller (7005)!
        {
            let rp = init_pod_mut::<OpAmmPoolState>(rogue_pool_acct.data_mut()).unwrap();
            rp.apply_default_risk_params();
            rp.authority = attacker_pk;
            rp.mlp_vault = *mlp_vault_acct.as_account_info().key();
            rp.pool_id = 99;
            rp.risk_group_id = 0;
            rp.bump = rogue_bump;
            rp.e_mlp_micro = base_pool_args.e_mlp_micro;
        }

        let b = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            601,
            TEMPLATE_SOL_COVERED_CALL,
            170_000_000,
            0,
            0,
            30,
            1,
            shares,
            seed,
            t0,
        );

        // Pause legitimate Pool #1 via 0x86
        let pause_args = UpdateOpAmmArgs {
            svi_a_q64: bps_to_q64(462),
            svi_b_q64: bps_to_q64(200),
            svi_rho_q64: -bps_to_q64(2_000),
            svi_m_q64: 0,
            svi_sigma_q64: bps_to_q64(1_000),
            rf_rate_q64: bps_to_q64(500),
            q_yield_q64: 0,
            e_mlp_micro: 25_000_000_000_000,
            is_paused: 1,
            min_digital_cliff_tau_min: 30,
            _pad: [0; 6],
        };
        let n86_pause =
            encode_structured_ix(StructuredOpcode::UpdateOpAmmPool, &pause_args, &mut ix_buf);
        process_instruction(
            &STRUCTURED_ID,
            &[env.admin_acct.as_account_info(), pool_acct.as_account_info()],
            &ix_buf[..n86_pause],
        )
        .unwrap();

        let (att_nr_pk, att_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b.series_pk, &attacker_pk], &STRUCTURED_ID).unwrap();
        let att_nr_acct =
            SvmTestAccount::new(att_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let att_rec_ata = SvmTestAccount::new_spl_token(
            [0xD0u8; 32],
            *b.mint_acct.as_account_info().key(),
            attacker_pk,
            0,
            true,
        );

        // Legit paused pool rejects with PoolPaused (7007)
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10, 150_000_000, 10);
        let n82_plain = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: att_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    attacker_signer.as_account_info(),
                    attacker_usdc.as_account_info(),
                    att_rec_ata.as_account_info(),
                    att_nr_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    b.mint_acct.as_account_info(),
                    b.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_plain],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::PoolPaused as u32)
        );

        // Rogue unpaused pool #99 (OP-AMM only) MUST reject with UnauthorizedCaller (7005)!
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    attacker_signer.as_account_info(),
                    attacker_usdc.as_account_info(),
                    att_rec_ata.as_account_info(),
                    att_nr_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    b.mint_acct.as_account_info(),
                    b.vault_acct.as_account_info(),
                    rogue_pool_acct.as_account_info(),
                    b.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_plain],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // Rogue unpaused pool #99 WITH self-signed Maker RFQ (`maker_pk == attacker_pk == rogue.authority`)
        // MUST STILL reject with UnauthorizedCaller (7005)!
        let lazer_msg = build_lazer_message(((t0 + 10) as u64) * 1_000_000, 6, 150_000_000, 10);
        let mut ed_lazer = [0u8; 256];
        let ed_lazer_len = write_ed25519_ix_data(
            &[env.lazer_signer],
            &[[0xCCu8; 64]],
            &lazer_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_lazer,
        )
        .unwrap();
        let rogue_rfq_msg = StructuredRfqQuoteMsg {
            domain: *RFQ_DOMAIN_PREFIX,
            program_id: STRUCTURED_ID,
            series_pubkey: b.series_pk,
            maker_pubkey: attacker_pk,
            taker_pubkey: attacker_pk,
            side: 0,
            _pad: [0; 7],
            shares,
            quote_spread_micro: 60_000_000,
            expiry_ts_s: t0 + 600,
            nonce: 1,
        };
        let rogue_rfq_bytes = rogue_rfq_msg.encode();
        let mut ed_rfq = [0u8; 512];
        let ed_rfq_len = write_ed25519_ix_data(
            &[attacker_pk],
            &[[0xDDu8; 64]],
            &rogue_rfq_bytes,
            SELF_INSTRUCTION_INDEX,
            &mut ed_rfq,
        )
        .unwrap();
        let _ = write_two_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_lazer[..ed_lazer_len],
            &ED25519_PROGRAM_ID,
            &ed_rfq[..ed_rfq_len],
            sysvar_ix_acct.data_mut(),
        );
        let n82_rogue_rfq = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: 1,
                use_rfq: 1,
                receipt_bump: att_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 1,
                rfq_expiry_ts_s: t0 + 600,
                rfq_quote_spread_micro: 60_000_000,
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    attacker_signer.as_account_info(),
                    attacker_usdc.as_account_info(),
                    att_rec_ata.as_account_info(),
                    att_nr_acct.as_account_info(),
                    b.series_acct.as_account_info(),
                    b.auth_acct.as_account_info(),
                    b.mint_acct.as_account_info(),
                    b.vault_acct.as_account_info(),
                    rogue_pool_acct.as_account_info(),
                    b.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_rogue_rfq],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // Unpause legitimate Pool #1 for subsequent tests
        let unpause_args = UpdateOpAmmArgs {
            is_paused: 0,
            ..pause_args
        };
        let n86_unpause =
            encode_structured_ix(StructuredOpcode::UpdateOpAmmPool, &unpause_args, &mut ix_buf);
        process_instruction(
            &STRUCTURED_ID,
            &[env.admin_acct.as_account_info(), pool_acct.as_account_info()],
            &ix_buf[..n86_unpause],
        )
        .unwrap();
    }

    // ========================================================================
    // [R2-P0-2]: Underwater active fixed-series 0x85 MTM cap + post-expiry 0x85 rejection
    //            + 1-second pre-maturity fair MTM mint floor on winning Leveraged Booster!
    // ========================================================================
    {
        // (a) Underwater TEMPLATE_REVERSE_CONVERTIBLE (strike = $150, spot crashes to $75)
        let b_rc = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            602,
            TEMPLATE_REVERSE_CONVERTIBLE,
            150_000_000,
            0,
            600,
            30,
            1,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10 * day, 75_000_000, 10);
        // Active 0x85 WITHOUT Lazer -> InvalidOracleAttestation (7016)
        let mut ix_85_no_lazer = [0u8; 64];
        let n85_no_lazer = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: shares / 2,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_85_no_lazer,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_rc.alice_receipt_ata.as_account_info(),
                    b_rc.alice_nr_acct.as_account_info(),
                    b_rc.series_acct.as_account_info(),
                    b_rc.auth_acct.as_account_info(),
                    b_rc.mint_acct.as_account_info(),
                    b_rc.vault_acct.as_account_info(),
                    b_rc.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_85_no_lazer[..n85_no_lazer],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );
        // [R3-P0-1] Active fixed 0x85 WITH anomalous conf_bps = 300 (> 250) -> InvalidOracleAttestation (7016)
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10 * day, 75_000_000, 300);
        let mut ix_85_mtm = [0u8; 64];
        let n85_mtm = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: shares / 2,
                instant_exit: 0,
                lazer_ed25519_ix: 0,
                _pad: [0; 6],
            },
            &mut ix_85_mtm,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_rc.alice_receipt_ata.as_account_info(),
                    b_rc.alice_nr_acct.as_account_info(),
                    b_rc.series_acct.as_account_info(),
                    b_rc.auth_acct.as_account_info(),
                    b_rc.mint_acct.as_account_info(),
                    b_rc.vault_acct.as_account_info(),
                    b_rc.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_mtm[..n85_mtm],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );
        // Active 0x85 WITH crashed $75 Lazer (conf_bps = 10) pays conservative MTM (~$0.50/share, NOT $1.00 par!)
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10 * day, 75_000_000, 10);
        let pre_rc = read_token_balance(&alice_usdc.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                alice_usdc.as_account_info(),
                b_rc.alice_receipt_ata.as_account_info(),
                b_rc.alice_nr_acct.as_account_info(),
                b_rc.series_acct.as_account_info(),
                b_rc.auth_acct.as_account_info(),
                b_rc.mint_acct.as_account_info(),
                b_rc.vault_acct.as_account_info(),
                b_rc.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_85_mtm[..n85_mtm],
        )
        .unwrap();
        let rc_got = read_token_balance(&alice_usdc.as_account_info()).unwrap() - pre_rc;
        assert!(rc_got > 2_000_000_000 && rc_got <= 2_500_000_000);

        // Post-expiry active 0x85 MUST reject with SeriesNotActive (7008)!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 30 * day, 75_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_rc.alice_receipt_ata.as_account_info(),
                    b_rc.alice_nr_acct.as_account_info(),
                    b_rc.series_acct.as_account_info(),
                    b_rc.auth_acct.as_account_info(),
                    b_rc.mint_acct.as_account_info(),
                    b_rc.vault_acct.as_account_info(),
                    b_rc.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_mtm[..n85_mtm],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SeriesNotActive as u32)
        );

        // (b) Underwater TEMPLATE_SOL_AUTOCALLABLE (ref $150 -> crashed $75 -> ~$0.50/share)
        //     + post-next_obs_ts_s active 0x85 rejected with SeriesNotActive (7008)
        let b_ac = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            603,
            TEMPLATE_SOL_AUTOCALLABLE,
            160_000_000,
            115_000_000,
            750,
            90,
            2,
            shares,
            seed,
            t0,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10 * day, 75_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_ac.alice_receipt_ata.as_account_info(),
                    b_ac.alice_nr_acct.as_account_info(),
                    b_ac.series_acct.as_account_info(),
                    b_ac.auth_acct.as_account_info(),
                    b_ac.mint_acct.as_account_info(),
                    b_ac.vault_acct.as_account_info(),
                    b_ac.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_85_no_lazer[..n85_no_lazer],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );
        let pre_ac = read_token_balance(&alice_usdc.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                alice_usdc.as_account_info(),
                b_ac.alice_receipt_ata.as_account_info(),
                b_ac.alice_nr_acct.as_account_info(),
                b_ac.series_acct.as_account_info(),
                b_ac.auth_acct.as_account_info(),
                b_ac.mint_acct.as_account_info(),
                b_ac.vault_acct.as_account_info(),
                b_ac.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_85_mtm[..n85_mtm],
        )
        .unwrap();
        let ac_got = read_token_balance(&alice_usdc.as_account_info()).unwrap() - pre_ac;
        assert!(ac_got > 2_000_000_000 && ac_got <= 2_500_000_000);

        let q1_ts = load_pod_ref::<StructuredNoteSeries>(b_ac.series_acct.data())
            .unwrap()
            .next_obs_ts_s;
        write_lazer_at(&env, &sysvar_ix_acct, q1_ts, 75_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_ac.alice_receipt_ata.as_account_info(),
                    b_ac.alice_nr_acct.as_account_info(),
                    b_ac.series_acct.as_account_info(),
                    b_ac.auth_acct.as_account_info(),
                    b_ac.mint_acct.as_account_info(),
                    b_ac.vault_acct.as_account_info(),
                    b_ac.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_mtm[..n85_mtm],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SeriesNotActive as u32)
        );

        // (c) 1-second pre-maturity 0x82 mint on winning TEMPLATE_LEVERAGED_BOOSTER ($250 spot
        //     -> collared intrinsic = $1.40/share) prices at fair MTM floor (>= $1.40, NOT $1.00!)
        let b_lb = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            604,
            TEMPLATE_LEVERAGED_BOOSTER,
            180_000_000,
            130_000_000,
            0,
            60,
            1,
            shares,
            seed,
            t0,
        );
        let (bob_lb_nr_pk, bob_lb_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_lb.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_lb_nr =
            SvmTestAccount::new(bob_lb_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_lb_ata = SvmTestAccount::new_spl_token(
            [0xD1u8; 32],
            *b_lb.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 60 * day - 1, 250_000_000, 10);
        // Trying to mint at par ($1.10 max slippage) MUST revert with SlippageExceeded (7013)
        let n82_low_cap = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: 11_000_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_lb_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_lb_ata.as_account_info(),
                    bob_lb_nr.as_account_info(),
                    b_lb.series_acct.as_account_info(),
                    b_lb.auth_acct.as_account_info(),
                    b_lb.mint_acct.as_account_info(),
                    b_lb.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_lb.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_low_cap],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SlippageExceeded as u32)
        );
        // With fair MTM budget ($20k), Bob's actual debit MUST be >= $14,000 ($1.40/share)!
        let bob_pre_lb = read_token_balance(&bob_usdc.as_account_info()).unwrap();
        let n82_fair = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: 20_000_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_lb_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_lb_ata.as_account_info(),
                bob_lb_nr.as_account_info(),
                b_lb.series_acct.as_account_info(),
                b_lb.auth_acct.as_account_info(),
                b_lb.mint_acct.as_account_info(),
                b_lb.vault_acct.as_account_info(),
                pool_acct.as_account_info(),
                b_lb.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n82_fair],
        )
        .unwrap();
        let bob_debited = bob_pre_lb - read_token_balance(&bob_usdc.as_account_info()).unwrap();
        assert!(bob_debited >= 14_000_000_000);
    }

    // ========================================================================
    // [R2-P0-3 / R3-P0-2]: TEMPLATE_ETN stale (> 2s), future-skew (> +1s), wide-conf (> 250 bps),
    //            backwards-timestamp (`feed_ts_s < last_funding_check_ts_s` with 1s <= 2s lag),
    //            and same-second (`now_ts_s <= series.obs_defer_start_ts_s`) mint->redeem across
    //            BOTH direct minter AND secondary SPL transferee (`has_user_receipt == false`)!
    // ========================================================================
    {
        let b_etn = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            605,
            TEMPLATE_ETN,
            0,
            0,
            0,
            365,
            0,
            shares,
            seed,
            t0,
        );
        let (bob_etn_nr_pk, bob_etn_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_etn.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_etn_nr =
            SvmTestAccount::new(bob_etn_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_etn_ata = SvmTestAccount::new_spl_token(
            [0xD2u8; 32],
            *b_etn.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );

        let mut ix_85_half = [0u8; 64];
        let n85_half = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: 4_000_000_000,
                instant_exit: 1,
                lazer_ed25519_ix: 0,
                _pad: [0; 6],
            },
            &mut ix_85_half,
        );
        let mut ix_82_bob_etn = [0u8; 128];
        let n82_bob_etn = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares / 2,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_etn_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_82_bob_etn,
        );

        // (a) Same-second direct minter mint->redeem (`now_ts_s == minted_ts_s == t0`) -> InsufficientNoticePeriod (7021)
        write_lazer_at(&env, &sysvar_ix_acct, t0, 150_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_etn.alice_receipt_ata.as_account_info(),
                    b_etn.alice_nr_acct.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_half[..n85_half],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InsufficientNoticePeriod as u32)
        );

        // (a2) [R3-P0-2 / R4-P1-2] Secondary-wallet SPL transfer at same second (`now_ts_s == t0`,
        //      `has_user_receipt == false`):
        //      - Price uptick (`$150 -> $155`, `nav > barrier_ki_micro`) REJECTED (`InsufficientNoticePeriod` 7021)
        //      - Same-second drawdown (`$150 -> $140`, `nav < barrier_ki_micro`) ALLOWED at `t0` (kills dust-mint griefing!)
        //      - Next-second uptick (`t0 + 1`, `$155`) ALLOWED!
        let charlie_pk = [0xC5u8; 32];
        let charlie_signer =
            SvmTestAccount::new(charlie_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
        let charlie_usdc = SvmTestAccount::new_spl_token(
            [0xC6u8; 32],
            env.usdc_mint_pk,
            charlie_pk,
            0,
            true,
        );
        let charlie_etn_ata = SvmTestAccount::new_spl_token(
            [0xD6u8; 32],
            *b_etn.mint_acct.as_account_info().key(),
            charlie_pk,
            2_000_000_000,
            true,
        );
        // Simulate SPL transfer of 2B receipt tokens from Alice -> Charlie at t0 (Alice keeps 8B)
        b_etn.alice_receipt_ata.data_mut()[64..72]
            .copy_from_slice(&(shares - 2_000_000_000).to_le_bytes());
        let (charlie_nr_pk, _) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_etn.series_pk, &charlie_pk], &STRUCTURED_ID)
                .unwrap();
        let charlie_nr_uninit =
            SvmTestAccount::new(charlie_nr_pk, SYSTEM_PROGRAM_ID, false, false, 0, 0);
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
        // Uptick $150 -> $155 at t0: REJECTED with InsufficientNoticePeriod (7021)
        write_lazer_at(&env, &sysvar_ix_acct, t0, 155_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    charlie_signer.as_account_info(),
                    charlie_usdc.as_account_info(),
                    charlie_etn_ata.as_account_info(),
                    charlie_nr_uninit.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_1b[..n85_1b],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InsufficientNoticePeriod as u32)
        );
        // Same-second drawdown $150 -> $140 at t0: ALLOWED (redeems first 1B shares)
        write_lazer_at(&env, &sysvar_ix_acct, t0, 140_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie_signer.as_account_info(),
                charlie_usdc.as_account_info(),
                charlie_etn_ata.as_account_info(),
                charlie_nr_uninit.as_account_info(),
                b_etn.series_acct.as_account_info(),
                b_etn.auth_acct.as_account_info(),
                b_etn.mint_acct.as_account_info(),
                b_etn.vault_acct.as_account_info(),
                b_etn.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_85_1b[..n85_1b],
        )
        .unwrap();
        let charlie_after_drawdown = read_token_balance(&charlie_usdc.as_account_info()).unwrap();
        assert!(charlie_after_drawdown > 0);
        // Next-second uptick $155 at t0 + 1: ALLOWED (redeems remaining 1B shares)
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 1, 155_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie_signer.as_account_info(),
                charlie_usdc.as_account_info(),
                charlie_etn_ata.as_account_info(),
                charlie_nr_uninit.as_account_info(),
                b_etn.series_acct.as_account_info(),
                b_etn.auth_acct.as_account_info(),
                b_etn.mint_acct.as_account_info(),
                b_etn.vault_acct.as_account_info(),
                b_etn.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_85_1b[..n85_1b],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&charlie_etn_ata.as_account_info()).unwrap(),
            0
        );
        assert!(read_token_balance(&charlie_usdc.as_account_info()).unwrap() > charlie_after_drawdown);

        // (b) Stale > 2s (`now = t0 + 10`, `feed = t0 + 7` -> 3s old > 2s) rejected on BOTH 0x82 and 0x85!
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10,
            t0 + 7,
            150_000_000,
            10,
            150_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_etn_ata.as_account_info(),
                    bob_etn_nr.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_82_bob_etn[..n82_bob_etn],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_etn.alice_receipt_ata.as_account_info(),
                    b_etn.alice_nr_acct.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_half[..n85_half],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // (b2) [R3-P0-2 / R3-P0-1] Future skew > +1s (`now = t0 + 10`, `feed = t0 + 12`) AND
        //      wide confidence (`conf_bps = 300 > 250`) rejected on active ETN 0x85 (7016)!
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10,
            t0 + 12,
            160_000_000,
            10,
            160_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_etn.alice_receipt_ata.as_account_info(),
                    b_etn.alice_nr_acct.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_half[..n85_half],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10, 160_000_000, 300);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_etn.alice_receipt_ata.as_account_info(),
                    b_etn.alice_nr_acct.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_half[..n85_half],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // (c) Advance `now_ts_s = t0 + 10`, fresh `feed_ts_s = t0 + 10` -> Alice redeems 4B cleanly!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 10, 160_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                alice_usdc.as_account_info(),
                b_etn.alice_receipt_ata.as_account_info(),
                b_etn.alice_nr_acct.as_account_info(),
                b_etn.series_acct.as_account_info(),
                b_etn.auth_acct.as_account_info(),
                b_etn.mint_acct.as_account_info(),
                b_etn.vault_acct.as_account_info(),
                b_etn.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_85_half[..n85_half],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<StructuredNoteSeries>(b_etn.series_acct.data())
                .unwrap()
                .last_funding_check_ts_s,
            t0 + 10
        );

        // (d) Backwards-timestamp replay (`now = t0 + 10`, `feed = t0 + 9 < last_funding_check_ts_s = t0 + 10`)
        //     rejected on BOTH 0x82 and 0x85 even though lag = 1s <= 2s!
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10,
            t0 + 9,
            150_000_000,
            10,
            150_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_etn_ata.as_account_info(),
                    bob_etn_nr.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_82_bob_etn[..n82_bob_etn],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice_signer.as_account_info(),
                    alice_usdc.as_account_info(),
                    b_etn.alice_receipt_ata.as_account_info(),
                    b_etn.alice_nr_acct.as_account_info(),
                    b_etn.series_acct.as_account_info(),
                    b_etn.auth_acct.as_account_info(),
                    b_etn.mint_acct.as_account_info(),
                    b_etn.vault_acct.as_account_info(),
                    b_etn.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_85_half[..n85_half],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // (e) Forward monotonic timestamp (`now = t0 + 12`, `feed = t0 + 12`) succeeds!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 12, 160_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice_signer.as_account_info(),
                alice_usdc.as_account_info(),
                b_etn.alice_receipt_ata.as_account_info(),
                b_etn.alice_nr_acct.as_account_info(),
                b_etn.series_acct.as_account_info(),
                b_etn.auth_acct.as_account_info(),
                b_etn.mint_acct.as_account_info(),
                b_etn.vault_acct.as_account_info(),
                b_etn.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_85_half[..n85_half],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&b_etn.alice_receipt_ata.as_account_info()).unwrap(),
            0
        );
    }

    // ========================================================================
    // [R2-P0-4 / R2-P1-1]: TEMPLATE_SHARK_FIN 0x82 mint with `ema_300s >= barrier > spot`
    //                      REJECTED (`SeriesNotActive` 7008); `0x83 action=2` & `action=4`
    //                      with missing EMA (`ema == 0`) REJECTED (`InvalidOracleAttestation` 7016);
    //                      missing confidence (`conf == 0`) REJECTED (`ERR_ORACLE_STALE_OR_INVALID` 6005)!
    // ========================================================================
    {
        let b_sf = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            606,
            TEMPLATE_SHARK_FIN,
            150_000_000,
            185_000_000,
            400,
            60,
            2,
            shares,
            seed,
            t0,
        );
        let (bob_sf_nr_pk, bob_sf_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_sf.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_sf_nr =
            SvmTestAccount::new(bob_sf_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_sf_ata = SvmTestAccount::new_spl_token(
            [0xD3u8; 32],
            *b_sf.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );
        let n82_sf = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_sf_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );

        // (a) spot = $180 (< $185 barrier) BUT ema_300s = $186 (>= $185 barrier) -> SeriesNotActive (7008)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10 * day,
            t0 + 10 * day,
            180_000_000,
            10,
            186_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_sf_ata.as_account_info(),
                    bob_sf_nr.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    b_sf.mint_acct.as_account_info(),
                    b_sf.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_sf.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_sf],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SeriesNotActive as u32)
        );

        // (a2) [R3-P0-1] `0x82` on `TEMPLATE_SHARK_FIN` with `ema == 0` -> InvalidOracleAttestation (7016)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10 * day,
            t0 + 10 * day,
            160_000_000,
            10,
            0,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_sf_ata.as_account_info(),
                    bob_sf_nr.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    b_sf.mint_acct.as_account_info(),
                    b_sf.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_sf.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_sf],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // (a3) [R3-P0-1] `0x82` with wide confidence (`conf_bps = 300 > 250`) -> InvalidOracleAttestation (7016)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10 * day,
            t0 + 10 * day,
            160_000_000,
            300,
            160_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_sf_ata.as_account_info(),
                    bob_sf_nr.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    b_sf.mint_acct.as_account_info(),
                    b_sf.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_sf.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_sf],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // (a4) [R3-P0-2] `0x82` with `user_receipt_ata` owned by another user (`alice_receipt_ata`) -> UnauthorizedCaller (7005)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10 * day,
            t0 + 10 * day,
            160_000_000,
            10,
            160_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    b_sf.alice_receipt_ata.as_account_info(),
                    bob_sf_nr.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    b_sf.mint_acct.as_account_info(),
                    b_sf.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_sf.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_sf],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // (b) Missing confidence (`conf_bps == 0` -> `raw_conf = 0`) rejected with ERR_ORACLE_STALE_OR_INVALID (6005)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 10 * day,
            t0 + 10 * day,
            160_000_000,
            0,
            160_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_sf_ata.as_account_info(),
                    bob_sf_nr.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    b_sf.mint_acct.as_account_info(),
                    b_sf.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_sf.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_sf],
            )
            .unwrap_err(),
            ProgramError::Custom(ERR_ORACLE_STALE_OR_INVALID)
        );

        // (c) `0x83 action=2` (Shark-Fin KO) with missing EMA (`ema == 0`) -> InvalidOracleAttestation (7016)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_ko],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // (d) `0x83 action=4` (Shark-Fin maturity settle) with missing EMA (`ema == 0`) -> InvalidOracleAttestation (7016)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + 60 * day,
            t0 + 60 * day,
            170_000_000,
            10,
            0,
        );
        let n83_mat = encode_structured_ix(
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b_sf.series_acct.as_account_info(),
                    b_sf.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_mat],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );
    }

    // ========================================================================
    // [R2-P1-2]: Near-expiry < 30m 0x82 mint on fixed digital template triggers
    //            DigitalCliffFreeze (7012)!
    // ========================================================================
    {
        let b_dig = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            607,
            TEMPLATE_SOL_AUTOCALLABLE,
            160_000_000,
            115_000_000,
            750,
            90,
            2,
            shares,
            seed,
            t0,
        );
        let q1_ts = load_pod_ref::<StructuredNoteSeries>(b_dig.series_acct.data())
            .unwrap()
            .next_obs_ts_s;
        let (bob_dig_nr_pk, bob_dig_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_dig.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_dig_nr =
            SvmTestAccount::new(bob_dig_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_dig_ata = SvmTestAccount::new_spl_token(
            [0xD4u8; 32],
            *b_dig.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );
        let n82_dig = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: shares,
                max_total_debit_micro: shares * 2,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_dig_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );

        // 20 minutes (< 30m cliff freeze) before Q1 digital coupon boundary -> DigitalCliffFreeze (7012)
        write_lazer_at(&env, &sysvar_ix_acct, q1_ts - 20 * 60, 150_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_dig_ata.as_account_info(),
                    bob_dig_nr.as_account_info(),
                    b_dig.series_acct.as_account_info(),
                    b_dig.auth_acct.as_account_info(),
                    b_dig.mint_acct.as_account_info(),
                    b_dig.vault_acct.as_account_info(),
                    pool_acct.as_account_info(),
                    b_dig.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n82_dig],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::DigitalCliffFreeze as u32)
        );
    }

    // ========================================================================
    // [R2-P1-3]: TEMPLATE_RANGE_ACCRUAL missed periods advance fixed cadence (cannot
    //            compress 29 days into 29s), `0x83 action=0` rejects `feed_ts_s < next_obs_ts_s`,
    //            and `0x81` rejects `tenor_days > 3_650`!
    // ========================================================================
    {
        // Reject > 3_650d tenor on 0x81
        let bad_id = 608u64;
        let bad_le = bad_id.to_le_bytes();
        let (s_pk, s_b) = derive_pda(&[SEED_NOTE_SERIES, &bad_le], &STRUCTURED_ID).unwrap();
        let (a_pk, a_b) = derive_pda(&[SEED_SERIES_AUTH, &bad_le], &STRUCTURED_ID).unwrap();
        let (m_pk, m_b) =
            derive_pda(&[SEED_SERIES_RECEIPT_MINT, &bad_le], &STRUCTURED_ID).unwrap();
        let (v_pk, _) = derive_pda(&[SEED_SERIES_USDC_VAULT, &bad_le], &STRUCTURED_ID).unwrap();
        let (mg_pk, _) =
            derive_pda(&[SEED_MARGIN, &a_pk, &0u16.to_le_bytes()], &CLEARING_ID).unwrap();
        let sa = SvmTestAccount::new(s_pk, STRUCTURED_ID, false, true, 10_000_000, 512);
        let aa = SvmTestAccount::new(a_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
        let ma = SvmTestAccount::new(m_pk, SPL_TOKEN_PROGRAM_ID, false, true, 2_000_000, 82);
        let va = SvmTestAccount::new(v_pk, SPL_TOKEN_PROGRAM_ID, false, true, 2_039_280, 165);
        let mga = SvmTestAccount::new(mg_pk, CLEARING_ID, false, true, 10_000_000, 1280);
        env.global_acct
            .write_pod_mut::<GlobalConfig>()
            .last_oracle_sync_ts_s = t0;
        let n81_long = encode_structured_ix(
            StructuredOpcode::CreateStructuredSeries,
            &CreateSeriesArgs {
                series_id: bad_id,
                template_kind: TEMPLATE_BASIS_TRADE,
                series_type: 0,
                leg_count: 0,
                risk_group_id: 0,
                bump: s_b,
                auth_bump: a_b,
                mint_bump: m_b,
                obs_count: 1,
                expiry_ts_s: t0 + 3_651 * day,
                cliff_vest_s: 7 * day,
                strike_price_micro: 0,
                barrier_ki_micro: 0,
                coupon_bps: 300,
                pyth_lazer_feed_id: 6,
                seed_usdc_micro: 1_000,
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    sa.as_account_info(),
                    aa.as_account_info(),
                    ma.as_account_info(),
                    va.as_account_info(),
                    creator_usdc.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    mga.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n81_long],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        let b_ra = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            609,
            TEMPLATE_RANGE_ACCRUAL,
            175_000_000,
            130_000_000,
            1_000,
            30,
            30, // 30 daily observations (period_s = 1 day)
            shares,
            seed,
            t0,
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

        // Pre-boundary `feed_ts_s < next_obs_ts_s` rejected with InvalidOracleAttestation (7016)
        write_lazer_at_with_ema(
            &env,
            &sysvar_ix_acct,
            t0 + day,
            t0 + day - 10,
            155_000_000,
            10,
            155_000_000,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b_ra.series_acct.as_account_info(),
                    b_ra.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_ra],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidOracleAttestation as u32)
        );

        // Jump straight to day 25 (24 missed periods): advances obs_index=25, next_obs_ts_s=t0+26d
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 25 * day, 155_000_000, 10);
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                b_ra.series_acct.as_account_info(),
                b_ra.auth_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n83_ra],
        )
        .unwrap();
        {
            let s = load_pod_ref::<StructuredNoteSeries>(b_ra.series_acct.data()).unwrap();
            assert_eq!(s.obs_index, 25);
            assert_eq!(s.coupons_paid_count, 1);
            assert_eq!(s.next_obs_ts_s, t0 + 26 * day);
        }

        // Retrying 1 second later MUST reject with ObservationNotDue (7020) — zero 29s compression!
        write_lazer_at(&env, &sysvar_ix_acct, t0 + 25 * day + 1, 155_000_000, 10);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    b_ra.series_acct.as_account_info(),
                    b_ra.auth_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.lazer_storage_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n83_ra],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::ObservationNotDue as u32)
        );
    }

    // ========================================================================
    // [R2-P1-4]: Secondary SPL holder with an existing initialized NoteReceiptAccount
    //            (`shares_active == 0, shares_pledged_margin == 0`) CAN redeem
    //            legitimately purchased secondary SPL receipt tokens cleanly!
    // ========================================================================
    {
        let b_sec = create_and_mint_template_series(
            &env,
            &pool_acct,
            &creator_usdc,
            &alice_signer,
            &alice_usdc,
            &sysvar_ix_acct,
            610,
            TEMPLATE_BASIS_TRADE,
            0,
            0,
            300,
            30,
            1,
            shares,
            seed,
            t0,
        );
        let (bob_sec_nr_pk, bob_sec_nr_bump) =
            derive_pda(&[SEED_NOTE_RECEIPT, &b_sec.series_pk, &bob_pk], &STRUCTURED_ID).unwrap();
        let bob_sec_nr =
            SvmTestAccount::new(bob_sec_nr_pk, STRUCTURED_ID, false, true, 5_000_000, 256);
        let bob_sec_ata = SvmTestAccount::new_spl_token(
            [0xD5u8; 32],
            *b_sec.mint_acct.as_account_info().key(),
            bob_pk,
            0,
            true,
        );

        // Bob primary-mints 5B shares so his NoteReceiptAccount PDA is initialized on-chain
        write_lazer_at(&env, &sysvar_ix_acct, t0, 150_000_000, 10);
        let n82_b = encode_structured_ix(
            StructuredOpcode::MintStructuredNote,
            &MintNoteArgs {
                shares_to_mint: 5_000_000_000,
                max_total_debit_micro: 10_000_000_000,
                lazer_ed25519_ix: 0,
                rfq_ed25519_ix: NO_ED25519_IX,
                use_rfq: 0,
                receipt_bump: bob_sec_nr_bump,
                _pad: [0; 4],
                rfq_nonce: 0,
                rfq_expiry_ts_s: 0,
                rfq_quote_spread_micro: 0,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_sec_ata.as_account_info(),
                bob_sec_nr.as_account_info(),
                b_sec.series_acct.as_account_info(),
                b_sec.auth_acct.as_account_info(),
                b_sec.mint_acct.as_account_info(),
                b_sec.vault_acct.as_account_info(),
                pool_acct.as_account_info(),
                b_sec.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.lazer_storage_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n82_b],
        )
        .unwrap();

        // Bob redeems all 5B of his primary shares -> `shares_active == 0, shares_pledged_margin == 0`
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_sec_ata.as_account_info(),
                bob_sec_nr.as_account_info(),
                b_sec.series_acct.as_account_info(),
                b_sec.auth_acct.as_account_info(),
                b_sec.mint_acct.as_account_info(),
                b_sec.vault_acct.as_account_info(),
                b_sec.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n85_5b],
        )
        .unwrap();
        {
            let nr = load_pod_ref::<NoteReceiptAccount>(bob_sec_nr.data()).unwrap();
            assert_eq!(nr.shares_active, 0);
            assert_eq!(nr.shares_pledged_margin, 0);
        }

        // Alice transfers 4B secondary SPL receipt tokens to Bob
        b_sec.alice_receipt_ata.data_mut()[64..72]
            .copy_from_slice(&(shares - 4_000_000_000).to_le_bytes());
        bob_sec_ata.data_mut()[64..72].copy_from_slice(&4_000_000_000u64.to_le_bytes());

        // Pledged protection still holds when shares_pledged_margin > 0
        {
            load_pod_mut::<NoteReceiptAccount>(bob_sec_nr.data_mut())
                .unwrap()
                .shares_pledged_margin = 2_000_000_000;
        }
        let n85_3b = encode_structured_ix(
            StructuredOpcode::RedeemStructuredNote,
            &RedeemNoteArgs {
                shares: 3_000_000_000,
                instant_exit: 0,
                lazer_ed25519_ix: NO_ED25519_IX,
                _pad: [0; 6],
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob_signer.as_account_info(),
                    bob_usdc.as_account_info(),
                    bob_sec_ata.as_account_info(),
                    bob_sec_nr.as_account_info(),
                    b_sec.series_acct.as_account_info(),
                    b_sec.auth_acct.as_account_info(),
                    b_sec.mint_acct.as_account_info(),
                    b_sec.vault_acct.as_account_info(),
                    b_sec.margin_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    env.ins_vault_acct.as_account_info(),
                    env.clearing_prog_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n85_3b],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::SharesStillPledged as u32)
        );
        // Clear pledge -> Bob cleanly redeems all 4B secondary SPL tokens with his existing PDA!
        {
            load_pod_mut::<NoteReceiptAccount>(bob_sec_nr.data_mut())
                .unwrap()
                .shares_pledged_margin = 0;
        }
        let bob_pre_sec = read_token_balance(&bob_usdc.as_account_info()).unwrap();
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob_signer.as_account_info(),
                bob_usdc.as_account_info(),
                bob_sec_ata.as_account_info(),
                bob_sec_nr.as_account_info(),
                b_sec.series_acct.as_account_info(),
                b_sec.auth_acct.as_account_info(),
                b_sec.mint_acct.as_account_info(),
                b_sec.vault_acct.as_account_info(),
                b_sec.margin_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
                env.clearing_prog_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n85_4b],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&bob_sec_ata.as_account_info()).unwrap(),
            0
        );
        assert!(read_token_balance(&bob_usdc.as_account_info()).unwrap() > bob_pre_sec);
    }
}

#[test]
fn test_phase1_stage2b_round1_audit_adversarial_regressions() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 2048];
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let it_sz = core::mem::size_of::<RevealBidItem>();

    let launch_mint_pk = [0x91u8; 32];
    let launch_mint_acct = new_spl_mint(launch_mint_pk, env.admin_pk, 6);
    let usdc_mint_acct = new_spl_mint(env.usdc_mint_pk, env.admin_pk, 6);
    let creator_tok = SvmTestAccount::new_spl_token(
        [0x92u8; 32],
        launch_mint_pk,
        env.admin_pk,
        50_000_000,
        true,
    );
    let creator_usdc = SvmTestAccount::new_spl_token(
        [0x93u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        500_000_000_000,
        true,
    );

    let alice_pk = [0xA6u8; 32];
    let bob_pk = [0xA7u8; 32];
    let charlie_pk = [0xA8u8; 32];
    let alice = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 50_000_000, 0);
    let bob = SvmTestAccount::new(bob_pk, SYSTEM_PROGRAM_ID, true, true, 50_000_000, 0);
    let charlie = SvmTestAccount::new(charlie_pk, SYSTEM_PROGRAM_ID, true, true, 50_000_000, 0);
    let alice_usdc = SvmTestAccount::new_spl_token(
        [0xB1u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        500_000_000_000,
        true,
    );
    let bob_usdc = SvmTestAccount::new_spl_token(
        [0xB2u8; 32],
        env.usdc_mint_pk,
        bob_pk,
        500_000_000_000,
        true,
    );
    let charlie_usdc = SvmTestAccount::new_spl_token(
        [0xB3u8; 32],
        env.usdc_mint_pk,
        charlie_pk,
        500_000_000_000,
        true,
    );
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        1024,
    );

    // ========================================================================
    // 1. [P1-1 / P0-1 / P0-3 / P0-7 / P1-2 / P1-3]:
    //    - 0x88 rejects missing global_config, launch_mint == usdc_mint, and wrong Spot target
    //    - 0x89 rejects duplicate bid_seq
    //    - 0x8B rejects forged price_histogram_usdc not matching 3-of-5 TEE VRF signature
    //    - 0x8C mode == 2 rejects honest bucket, slashes mis-bucketing, rolls 100% supply to P2,
    //      and allows new 0x89 commits in GENESIS_PHASE_TEE_FALLBACK_REVEAL!
    // ========================================================================
    {
        let auc_id = 3_001u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        let init_args = InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_bump,
            auth_bump,
            _pad: [0; 5],
            total_supply_lots: 1_000_000,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 10_000_000_000,
            max_bid_usdc_micro: 200_000_000_000,
            min_slot_delay: 10,
            vest_slots: 1_000,
            tee_bond_micro: 6_000_000_000,
            target_mint_or_market: launch_mint_pk,
        };
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &init_args,
            &mut ix_buf,
        );
        // Missing global_config (only 11 accounts) -> NotEnoughAccountKeys
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n88],
            )
            .unwrap_err(),
            ProgramError::NotEnoughAccountKeys
        );
        // launch_mint == usdc_mint -> InvalidTemplateConfig
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_usdc.as_account_info(),
                    creator_usdc.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n88],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );
        // GENESIS_TARGET_SPOT with mismatched target_mint_or_market -> InvalidTemplateConfig
        let bad_target = InitGenesisArgs {
            target_mint_or_market: [0xFFu8; 32],
            ..init_args
        };
        let n88_bad = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &bad_target,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n88_bad],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // Valid 0x88 init
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &init_args,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        // Alice commits bid_seq = 0 ($30k @ $0.20)
        let salt_a = [0x11u8; 32];
        let c_a =
            compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 200_000, 30_000_000_000, &salt_a);
        let (br_a_pk, br_a_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_a = SvmTestAccount::new(br_a_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let n89_a = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 0,
                receipt_bump: br_a_b,
                _pad: [0; 3],
                escrow_usdc_micro: 30_000_000_000,
                bid_commit: c_a,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                alice_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br_a.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89_a],
        )
        .unwrap();

        // [P0-3] Bob attempting duplicate bid_seq = 0 MUST fail InvalidCommitPreimage (7029)!
        let (br_b_dup_pk, br_b_dup_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_b_dup =
            SvmTestAccount::new(br_b_dup_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let n89_dup = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 0,
                receipt_bump: br_b_dup_b,
                _pad: [0; 3],
                escrow_usdc_micro: 5_000_000_000,
                bid_commit: [0x22u8; 32],
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob.as_account_info(),
                    bob_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    br_b_dup.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89_dup],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidCommitPreimage as u32)
        );

        // [P0-1 / P0-6] 0x8B with forged price_histogram_usdc (TEE signed bucket 0, relayer submits bucket 90)
        // MUST fail UnauthorizedCaller (7005)!
        let mis_root = sum_tree_leaf_hash(&alice_pk, 0, 0, 30_000_000_000, &c_a);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;
        let mut signed_hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        signed_hist[0] = 30_000_000_000; // Malicious TEE mis-buckets $0.20 bid into bucket 0!
        let signed_hist_hash = hash_price_histogram_usdc(&signed_hist);
        let vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &mis_root,
            &signed_hist_hash,
            &commit_chain,
            1,
            30_000_000_000,
            0,
        );
        let mut ed = [0u8; 768];
        let ed_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len],
            sysvar_ix_acct.data_mut(),
        );

        let fin = FinalizeP1Args {
            sum_tree_root: mis_root,
            root_total_escrow_micro: 30_000_000_000,
            vrf_close_slot: 1_200,
            root_bid_count: 1,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let forged_ent = FinalizeP1BucketEntry {
            bucket_idx: 90, // Forged bucket != signed bucket 0!
            _pad: [0; 7],
            amount_usdc_micro: 30_000_000_000,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &forged_ent as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n8b + e_sz],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::UnauthorizedCaller as u32)
        );

        // Matching signed bucket 0 passes 0x8B, then 0x8C mode == 2 proves real mis-bucketing!
        let signed_ent = FinalizeP1BucketEntry {
            bucket_idx: 0,
            _pad: [0; 7],
            amount_usdc_micro: 30_000_000_000,
        };
        unsafe {
            core::ptr::copy_nonoverlapping(
                &signed_ent as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + e_sz],
        )
        .unwrap();

        let chal_m2 = ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: 0,
            proof_depth: 0,
            mode: 2,
            claimed_leaf_count: 1,
            claimed_escrow_micro: 30_000_000_000,
            leaf_index: 0,
            _pad2: 0,
        };
        let rev_m2 = ChallengeMisbucketReveal {
            max_price_micro: 200_000,
            salt: salt_a,
        };
        let n8c = encode_structured_ix(
            StructuredOpcode::ChallengeTeeSettlement,
            &chal_m2,
            &mut ix_buf,
        );
        let rev_sz = core::mem::size_of::<ChallengeMisbucketReveal>();
        unsafe {
            core::ptr::copy_nonoverlapping(
                &rev_m2 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8c),
                rev_sz,
            );
        }
        let bob_pre_m2 = read_token_balance(&bob_usdc.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob.as_account_info(),
                bob_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br_a.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8c + rev_sz],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&bob_usdc.as_account_info()).unwrap() - bob_pre_m2,
            3_000_000_000 // 50% of $6k TEE bond!
        );
        {
            let a_post = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
            assert_eq!(a_post.phase, GENESIS_PHASE_TEE_FALLBACK_REVEAL);
            assert_eq!(a_post.p1_supply_lots, 0);
            assert_eq!(a_post.p2_supply_lots, 800_000); // 100% of auctionable supply rolled to P2!
            assert_eq!(a_post.price_histogram_usdc[0], 0); // Histogram cleanly zeroed!
        }

        // [P1-3] New 0x89 CommitGenesisBid succeeds during GENESIS_PHASE_TEE_FALLBACK_REVEAL!
        let salt_b = [0x22u8; 32];
        let c_b = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 100_000, 10_000_000_000, &salt_b);
        let (br_b_pk, br_b_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_b = SvmTestAccount::new(br_b_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let n89_fb = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 1,
                receipt_bump: br_b_b,
                _pad: [0; 3],
                escrow_usdc_micro: 10_000_000_000,
                bid_commit: c_b,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob.as_account_info(),
                bob_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br_b.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89_fb],
        )
        .unwrap();
    }

    // ========================================================================
    // 2. [P0-4 / P0-5 / P1-5 / P2-3]:
    //    - 1-bid P1 floor cherry-picking cannot steal P1 lots or overwrite p1_clearing_price_micro
    //    - Rising P1 ($0.04) -> P2 ($0.12) opens POL at EXACT 1.00x ($0.12) even on 100%-sold
    //      auction via dedicated 20% pol_reserve_lots
    //    - P1 buyer ($0.04) selling into $0.12 POL (>2.5x) triggers Tier-1 20% + Tier-2 65% skim
    // ========================================================================
    {
        let auc_id = 3_002u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_SPOT,
                bump: auc_bump,
                auth_bump,
                _pad: [0; 5],
                total_supply_lots: 1_000_000,
                anchor_floor_price_micro: 20_000,
                organic_quorum_micro: 5_000_000_000, // $5k
                max_bid_usdc_micro: 200_000_000_000,
                min_slot_delay: 10,
                vest_slots: 1_000,
                tee_bond_micro: 0,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        let ticks = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .bucket_tick_prices_micro;
        let b_40k = find_bucket_idx(&ticks, 40_000).unwrap();
        let b_20k = find_bucket_idx(&ticks, 20_000).unwrap();
        let px_40k = ticks[b_40k as usize];
        let alice_esc = 160_000 * px_40k; // Exact P1 20% auctionable supply @ px_40k
        let bob_esc = 2_000_000_000u64;

        let salt_a = [0x51u8; 32];
        let salt_b = [0x52u8; 32];
        let c_a = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, px_40k, alice_esc, &salt_a);
        let c_b = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 20_000, bob_esc, &salt_b);
        let (br_a_pk, br_a_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br_b_pk, br_b_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_a = SvmTestAccount::new(br_a_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br_b = SvmTestAccount::new(br_b_pk, STRUCTURED_ID, false, true, 5_000_000, 128);

        for (signer, ata, br, seq, bump, esc, cm) in [
            (&alice, &alice_usdc, &br_a, 0u32, br_a_b, alice_esc, c_a),
            (&bob, &bob_usdc, &br_b, 1u32, br_b_b, bob_esc, c_b),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }

        let l0 = sum_tree_leaf_hash(&alice_pk, 0, b_40k, alice_esc, &c_a);
        let l1 = sum_tree_leaf_hash(&bob_pk, 1, b_20k, bob_esc, &c_b);
        let root = sum_tree_node_hash(&l0, 1, alice_esc, &l1, 1, bob_esc);
        let mut hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        hist[b_40k as usize] = alice_esc;
        hist[b_20k as usize] = bob_esc;
        let hist_hash = hash_price_histogram_usdc(&hist);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;
        let vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &root,
            &hist_hash,
            &commit_chain,
            2,
            alice_esc + bob_esc,
            0,
        );
        let mut ed = [0u8; 768];
        let ed_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len],
            sysvar_ix_acct.data_mut(),
        );

        let fin = FinalizeP1Args {
            sum_tree_root: root,
            root_total_escrow_micro: alice_esc + bob_esc,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 2,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let e0 = FinalizeP1BucketEntry {
            bucket_idx: b_40k,
            _pad: [0; 7],
            amount_usdc_micro: alice_esc,
        };
        let e1 = FinalizeP1BucketEntry {
            bucket_idx: b_20k,
            _pad: [0; 7],
            amount_usdc_micro: bob_esc,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &e0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
            core::ptr::copy_nonoverlapping(
                &e1 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b + e_sz),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + 2 * e_sz],
        )
        .unwrap();
        let locked_p1_px = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .p1_clearing_price_micro;
        assert_eq!(locked_p1_px, px_40k);

        // [P0-4] Bob tries 1-bid floor cherry-picking in P1 (0x8D(0) with ONLY Bob @ $0.02):
        // MUST get 0 lots AND p1_clearing_price_micro MUST remain locked at px_40k!
        let item_b = RevealBidItem {
            bid_seq: 1,
            _pad: [0; 4],
            max_price_micro: 20_000,
            salt: salt_b,
        };
        let n8d_cp = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 1,
                finalize_epoch: 0,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_cp),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_b.as_account_info(),
                bob_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_cp + it_sz],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_b.data())
                .unwrap()
                .allocated_lots,
            0
        );
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .p1_clearing_price_micro,
            locked_p1_px
        );

        // Alice clears 160,000 lots in P1 @ px_40k and transitions to P2_CCA
        let item_a = RevealBidItem {
            bid_seq: 0,
            _pad: [0; 4],
            max_price_micro: px_40k,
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
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_a as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p1),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_a.as_account_info(),
                alice_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_p1 + it_sz],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_a.data())
                .unwrap()
                .allocated_lots,
            160_000
        );

        // P2: Charlie commits $100k @ $0.12 -> clears 100% of remaining 640,000 auctionable lots @ ~$0.12!
        let b_120k = find_bucket_idx(&ticks, 120_000).unwrap();
        let px_120k = ticks[b_120k as usize];
        let salt_c = [0x53u8; 32];
        let charlie_esc = 100_000_000_000u64;
        let c_c = compute_bid_commit_hash(&auc_pk, &charlie_pk, 2, px_120k, charlie_esc, &salt_c);
        let (br_c_pk, br_c_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &2u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_c = SvmTestAccount::new(br_c_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let n89_c = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 2,
                receipt_bump: br_c_b,
                _pad: [0; 3],
                escrow_usdc_micro: charlie_esc,
                bid_commit: c_c,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                charlie_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br_c.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89_c],
        )
        .unwrap();

        // Step 1: Reveal-only via 0x8D(finalize_epoch = 4) -> ZERO lots allocated yet!
        let item_c = RevealBidItem {
            bid_seq: 2,
            _pad: [0; 4],
            max_price_micro: px_120k,
            salt: salt_c,
        };
        let n8d_rev4 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 2,
                finalize_epoch: 4,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_rev4),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &item_c as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_rev4 + it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_b.as_account_info(),
                bob_usdc.as_account_info(),
                br_c.as_account_info(),
                charlie_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_rev4 + 2 * it_sz],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_c.data())
                .unwrap()
                .status,
            BID_STATUS_REVEALED
        );
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_c.data())
                .unwrap()
                .allocated_lots,
            0
        );

        // Step 2+3: 0x8D(finalize_epoch = 2) locks global P2 clearing, deducts 50 bps P2 fee,
        // seeds POL at EXACT 1.00x * last_clear using dedicated 200,000 pol_reserve_lots!
        let n8d_set = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 2,
                finalize_epoch: 2,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_set),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &item_c as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_set + it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_b.as_account_info(),
                bob_usdc.as_account_info(),
                br_c.as_account_info(),
                charlie_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_set + 2 * it_sz],
        )
        .unwrap();
        let auc_settled = *load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
        assert_eq!(auc_settled.phase, GENESIS_PHASE_SETTLED);
        assert_eq!(auc_settled.last_clearing_price_micro, px_120k);
        assert!(auc_settled.pol_token_lots >= 200_000);
        // Exact 1.00x parity: initial POL spot == last_clearing_price_micro!
        assert_eq!(
            auc_settled.pol_usdc_micro,
            auc_settled.pol_token_lots * auc_settled.last_clearing_price_micro
        );
        assert!(auc_settled.treasury_usdc_micro > 0);

        // Alice (P1 entry ~$0.04) early-sells 10,000 lots into ~$0.12 POL (>2.5x profit!)
        // -> triggers BOTH Tier-1 20% and Tier-2 65% profit skim retained 100% in POL!
        let alice_pre = read_token_balance(&alice_usdc.as_account_info()).unwrap();
        let pol_u_pre = auc_settled.pol_usdc_micro;
        let pol_t_pre = auc_settled.pol_token_lots;
        let n8e_win = encode_structured_ix(
            StructuredOpcode::EarlySellGenesisAllocation,
            &EarlySellArgs {
                bid_seq: 0,
                _pad: [0; 4],
                lots_to_sell: 10_000,
                min_usdc_out_micro: 1,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                alice_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br_a.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8e_win],
        )
        .unwrap();
        let alice_got = read_token_balance(&alice_usdc.as_account_info()).unwrap() - alice_pre;
        let exp_new_u =
            ((pol_u_pre as u128) * (pol_t_pre as u128)).div_ceil((pol_t_pre + 10_000) as u128)
                as u64;
        let exp_raw = pol_u_pre - exp_new_u;
        let exp_fee = ((exp_raw as u128) * 50).div_ceil(10_000) as u64;
        let exp_gross = exp_raw - exp_fee;
        assert!(exp_gross > 10_000 * px_40k * 2); // > 2x cost basis!
        assert!(alice_got < exp_gross); // Significant 20%/65% profit skim applied!
        assert_eq!(
            pol_u_pre - alice_got,
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .pol_usdc_micro
        );
    }

    // ========================================================================
    // 3. [P1-4 & P0-8]: Permissionless TEE Offline Timeout (0x8D finalize_epoch = 5)
    //    + Creator Launch-Token Reclaim on GENESIS_PHASE_ABORTED (0x90 with trailing vaults)!
    // ========================================================================
    {
        let auc_id = 3_003u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();

        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_SPOT,
                bump: auc_bump,
                auth_bump,
                _pad: [0; 5],
                total_supply_lots: 250_000,
                anchor_floor_price_micro: 20_000,
                organic_quorum_micro: 50_000_000_000,
                max_bid_usdc_micro: 100_000_000_000,
                min_slot_delay: 10,
                vest_slots: 500,
                tee_bond_micro: 4_000_000_000,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        // Permissionless TEE offline timeout -> slashes $4k bond ($2k bounty to Alice / $2k POL)
        let alice_pre_to = read_token_balance(&alice_usdc.as_account_info()).unwrap();
        let n8d_to = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 0,
                finalize_epoch: 5,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                alice_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_to],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&alice_usdc.as_account_info()).unwrap() - alice_pre_to,
            2_000_000_000
        );
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .phase,
            GENESIS_PHASE_TEE_FALLBACK_REVEAL
        );

        // Abort 0-bid unmet auction via 0x8D(0xFF, item_count = 0), then creator reclaims 100% of
        // 250,000 launch tokens via 0x90 even though TEE bond was already slashed (`tee_bond_micro == 0`)!
        let n8d_ab = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 0,
                finalize_epoch: 0xFF,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8d_ab],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .phase,
            GENESIS_PHASE_ABORTED
        );

        let creator_tok_pre = read_token_balance(&creator_tok.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                creator_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&creator_tok.as_account_info()).unwrap() - creator_tok_pre,
            250_000
        );
        assert_eq!(read_token_balance(&tv.as_account_info()).unwrap(), 0);
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .total_supply_lots,
            0
        );
    }
}

#[test]
fn test_phase1_stage2b_round2_audit_adversarial_regressions() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 2048];
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    let rev_sz = core::mem::size_of::<ChallengeMisbucketReveal>();
    let it_sz = core::mem::size_of::<RevealBidItem>();

    let launch_mint_pk = [0x91u8; 32];
    let launch_mint_acct = new_spl_mint(launch_mint_pk, env.admin_pk, 6);
    let usdc_mint_acct = new_spl_mint(env.usdc_mint_pk, env.admin_pk, 6);
    let creator_tok = SvmTestAccount::new_spl_token(
        [0x92u8; 32],
        launch_mint_pk,
        env.admin_pk,
        10_000_000,
        true,
    );
    let creator_usdc = SvmTestAccount::new_spl_token(
        [0x93u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        500_000_000_000,
        true,
    );

    let alice_pk = [0x94u8; 32];
    let bob_pk = [0x95u8; 32];
    let charlie_pk = [0x96u8; 32];
    let alice = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let bob = SvmTestAccount::new(bob_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let charlie = SvmTestAccount::new(charlie_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let alice_usdc = SvmTestAccount::new_spl_token(
        [0x97u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        500_000_000_000,
        true,
    );
    let bob_usdc = SvmTestAccount::new_spl_token(
        [0x98u8; 32],
        env.usdc_mint_pk,
        bob_pk,
        500_000_000_000,
        true,
    );
    let charlie_usdc = SvmTestAccount::new_spl_token(
        [0x99u8; 32],
        env.usdc_mint_pk,
        charlie_pk,
        500_000_000_000,
        true,
    );
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        1536,
    );

    // ------------------------------------------------------------------------
    // 1. [P2-2] 0x88 rejects total_supply_lots == 4 (pol_reserve_lots == 0), accepts >= 5
    // ------------------------------------------------------------------------
    {
        let auc_id = 3_001u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let bad_supply = InitGenesisArgs {
            auction_id: auc_id,
            target_kind: GENESIS_TARGET_SPOT,
            bump: auc_bump,
            auth_bump,
            _pad: [0; 5],
            total_supply_lots: 4,
            anchor_floor_price_micro: 20_000,
            organic_quorum_micro: 1_000,
            max_bid_usdc_micro: 100_000_000,
            min_slot_delay: 10,
            vest_slots: 100,
            tee_bond_micro: 0,
            target_mint_or_market: launch_mint_pk,
        };
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &bad_supply,
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n88],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );
        let ok_supply = InitGenesisArgs {
            total_supply_lots: 5,
            ..bad_supply
        };
        let n88_ok = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &ok_supply,
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88_ok],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .pol_reserve_lots,
            1
        );
    }

    // ------------------------------------------------------------------------
    // 2. [P0-2 & P2-1] Sealed below-floor bid (`BUCKET_IDX_BELOW_FLOOR`) + Prediction zero-price
    //    upper bucket rejection + `0x8D(0xFF)` P1_OPEN rejection + `0x8C mode == 2` honest protection
    // ------------------------------------------------------------------------
    {
        let auc_id = 3_002u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_PREDICTION,
                bump: auc_bump,
                auth_bump,
                _pad: [0; 5],
                total_supply_lots: 100_000,
                anchor_floor_price_micro: 100_000, // $0.10 floor -> upper buckets zeroed
                organic_quorum_micro: 5_000_000_000,
                max_bid_usdc_micro: 100_000_000_000,
                min_slot_delay: 10,
                vest_slots: 500,
                tee_bond_micro: 4_000_000_000,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        // [P1-2] 0x8D(0xFF) MUST reject GENESIS_PHASE_P1_OPEN (cannot skip offline TEE slash!)
        let n8d_ff = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 0,
                finalize_epoch: 0xFF,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8d_ff],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidGenesisPhase as u32)
        );

        // Alice commits below-floor bid ($0.05 < $0.10 floor), Bob commits valid above-floor bid ($0.50)
        let salt_a = [0xA1u8; 32];
        let salt_b = [0xA2u8; 32];
        let esc_a = 10_000_000_000u64;
        let esc_b = 20_000_000_000u64;
        let c_a = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 50_000, esc_a, &salt_a);
        let c_b = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 500_000, esc_b, &salt_b);
        let (br_a_pk, br_a_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br_b_pk, br_b_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_a = SvmTestAccount::new(br_a_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br_b = SvmTestAccount::new(br_b_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        for (signer, ata, br, seq, bump, esc, cm) in [
            (&alice, &alice_usdc, &br_a, 0u32, br_a_b, esc_a, c_a),
            (&bob, &bob_usdc, &br_b, 1u32, br_b_b, esc_b, c_b),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }

        let ticks = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .bucket_tick_prices_micro;
        assert_eq!(ticks[127], 0); // Unused upper Prediction bucket!
        let b_bob = find_bucket_idx(&ticks, 500_000).unwrap();
        let l0_bf = sum_tree_leaf_hash(&alice_pk, 0, BUCKET_IDX_BELOW_FLOOR, esc_a, &c_a);
        let l1_ok = sum_tree_leaf_hash(&bob_pk, 1, b_bob, esc_b, &c_b);
        let root_ok = sum_tree_node_hash(&l0_bf, 1, esc_a, &l1_ok, 1, esc_b);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;

        // [P2-1] 0x8B MUST reject non-zero demand in unused zero-price upper Prediction bucket 127!
        let mut bad_hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        bad_hist[b_bob as usize] = esc_b;
        bad_hist[127] = esc_a;
        let bad_hist_hash = hash_price_histogram_usdc(&bad_hist);
        let bad_vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &root_ok,
            &bad_hist_hash,
            &commit_chain,
            2,
            esc_a + esc_b,
            0,
        );
        let mut ed = [0u8; 768];
        let ed_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &bad_vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len],
            sysvar_ix_acct.data_mut(),
        );
        let fin_bad_bucket = FinalizeP1Args {
            sum_tree_root: root_ok,
            root_total_escrow_micro: esc_a + esc_b,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 2,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let ent_b = FinalizeP1BucketEntry {
            bucket_idx: b_bob,
            _pad: [0; 7],
            amount_usdc_micro: esc_b,
        };
        let ent_127 = FinalizeP1BucketEntry {
            bucket_idx: 127,
            _pad: [0; 7],
            amount_usdc_micro: esc_a,
        };
        let n8b_bad = encode_structured_ix(
            StructuredOpcode::FinalizeP1VrfClose,
            &fin_bad_bucket,
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ent_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b_bad),
                e_sz,
            );
            core::ptr::copy_nonoverlapping(
                &ent_127 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b_bad + e_sz),
                e_sz,
            );
        }
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                    sysvar_ix_acct.as_account_info(),
                ],
                &ix_buf[..n8b_bad + 2 * e_sz],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // Honest 0x8B with below_floor_escrow_micro = esc_a succeeds!
        let mut ok_hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        ok_hist[b_bob as usize] = esc_b;
        let ok_hist_hash = hash_price_histogram_usdc(&ok_hist);
        let ok_vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &root_ok,
            &ok_hist_hash,
            &commit_chain,
            2,
            esc_a + esc_b,
            esc_a,
        );
        let ed_len2 = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &ok_vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len2],
            sysvar_ix_acct.data_mut(),
        );
        let fin_ok = FinalizeP1Args {
            sum_tree_root: root_ok,
            root_total_escrow_micro: esc_a + esc_b,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: esc_a,
        };
        let n8b_ok =
            encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_ok, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ent_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b_ok),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b_ok + e_sz],
        )
        .unwrap();

        // [P0-2] Attacker CANNOT false-slash honest TEE via 0x8C mode == 2 on sealed below-floor bid!
        let chal_bf = ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: BUCKET_IDX_BELOW_FLOOR,
            proof_depth: 1,
            mode: 2,
            claimed_leaf_count: 1,
            claimed_escrow_micro: esc_a,
            leaf_index: 0,
            _pad2: 0,
        };
        let sib_l1 = SumTreeSibling {
            hash: l1_ok,
            count: 1,
            _pad: 0,
            sum_usdc_micro: esc_b,
        };
        let rev_bf = ChallengeMisbucketReveal {
            max_price_micro: 50_000,
            salt: salt_a,
        };
        let n8c_bf = encode_structured_ix(
            StructuredOpcode::ChallengeTeeSettlement,
            &chal_bf,
            &mut ix_buf,
        );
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice.as_account_info(),
                    alice_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br_a.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8c_bf + sib_sz + rev_sz],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidMerkleChallenge as u32)
        );
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .tee_slashed,
            0
        );
    }

    // ------------------------------------------------------------------------
    // 3. [P0-3 / P1-1] Dummy (count=0, sum=0) omission slash (mode == 1) & Phantom leaf slash (mode == 3)
    // ------------------------------------------------------------------------
    for test_mode in [1u8, 3u8] {
        let auc_id = 3_010u64 + test_mode as u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_SPOT,
                bump: auc_bump,
                auth_bump,
                _pad: [0; 5],
                total_supply_lots: 100_000,
                anchor_floor_price_micro: 20_000,
                organic_quorum_micro: 5_000_000_000,
                max_bid_usdc_micro: 100_000_000_000,
                min_slot_delay: 10,
                vest_slots: 500,
                tee_bond_micro: 6_000_000_000,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        let esc = 10_000_000_000u64;
        let c0 = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 50_000, esc, &[0xB1u8; 32]);
        let c1 = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 50_000, esc, &[0xB2u8; 32]);
        let c2 = compute_bid_commit_hash(&auc_pk, &charlie_pk, 2, 50_000, esc, &[0xB3u8; 32]);
        let (br0_pk, br0_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br1_pk, br1_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br2_pk, br2_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &2u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br0 = SvmTestAccount::new(br0_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br1 = SvmTestAccount::new(br1_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br2 = SvmTestAccount::new(br2_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        for (signer, ata, br, seq, bump, cm) in [
            (&alice, &alice_usdc, &br0, 0u32, br0_b, c0),
            (&bob, &bob_usdc, &br1, 1u32, br1_b, c1),
            (&charlie, &charlie_usdc, &br2, 2u32, br2_b, c2),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }
        // Charlie cancels seq=2 -> p1_end_bid_seq == 3 (canonical depth == 2), active_bids == 2!
        let n8a_c = encode_structured_ix(
            StructuredOpcode::CancelGenesisBid,
            &CancelBidArgs { bid_seq: 2 },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                charlie_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br2.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8a_c],
        )
        .unwrap();

        // Malicious TEE omits active bid 0 with (count=0, sum=0) dummy leaf and stuffs phantom leaf
        // at slot 3 (>= p1_end_bid_seq == 3, canonical depth == 2) with (count=1, sum=esc) so root count/sum still match!
        let dummy = [0u8; 32];
        let l1 = sum_tree_leaf_hash(&bob_pk, 1, 0, esc, &c1);
        let phantom3 = sum_tree_leaf_hash(&charlie_pk, 3, 0, esc, &[0xCCu8; 32]);
        let n01 = sum_tree_node_hash(&dummy, 0, 0, &l1, 1, esc);
        let n23 = sum_tree_node_hash(&dummy, 0, 0, &phantom3, 1, esc);
        let fraud_root = sum_tree_node_hash(&n01, 1, esc, &n23, 1, esc);
        let mut hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        hist[0] = esc * 2;
        let hist_hash = hash_price_histogram_usdc(&hist);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;
        let vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &fraud_root,
            &hist_hash,
            &commit_chain,
            2,
            esc * 2,
            0,
        );
        let mut ed = [0u8; 768];
        let ed_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len],
            sysvar_ix_acct.data_mut(),
        );
        let fin = FinalizeP1Args {
            sum_tree_root: fraud_root,
            root_total_escrow_micro: esc * 2,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let ent0 = FinalizeP1BucketEntry {
            bucket_idx: 0,
            _pad: [0; 7],
            amount_usdc_micro: esc * 2,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ent0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + e_sz],
        )
        .unwrap();

        let charlie_pre = read_token_balance(&charlie_usdc.as_account_info()).unwrap();
        if test_mode == 1 {
            // Mode 1 with claimed_leaf_count = 0 catches dummy leaf omission!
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    charlie.as_account_info(),
                    charlie_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br0.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8c + 2 * sib_sz],
            )
            .unwrap();
        } else {
            // Mode 3 Case A catches phantom leaf at leaf_index = 3 >= p1_end_bid_seq (3)!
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    charlie.as_account_info(),
                    charlie_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br0.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8c + 2 * sib_sz + 32],
            )
            .unwrap();
        }
        assert_eq!(
            read_token_balance(&charlie_usdc.as_account_info()).unwrap() - charlie_pre,
            3_000_000_000
        );
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .tee_slashed,
            1
        );
    }

    // ------------------------------------------------------------------------
    // 4. [P0-3 / P1-1 & P1-3] P1 cancelled bid cannot bypass P1-to-P2 guard (`p1_end_bid_seq`),
    //    AND `0x90` withdraws `treasury_usdc_micro` post-vesting on SETTLED!
    // ------------------------------------------------------------------------
    {
        let auc_id = 3_020u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_SPOT,
                bump: auc_bump,
                auth_bump,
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        let ticks = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .bucket_tick_prices_micro;
        let b_100k = find_bucket_idx(&ticks, 100_000).unwrap();
        let px_100k = ticks[b_100k as usize];
        let esc0 = 1_000_000_000u64;
        let esc1 = 160_000 * px_100k; // Clears 100% of P1 supply!
        let esc2 = 20_000_000_000u64; // Unrevealed P1 bid (seq = 2 == root_bid_count!)

        let s0 = [0xC0u8; 32];
        let s1 = [0xC1u8; 32];
        let s2 = [0xC2u8; 32];
        let c0 = compute_bid_commit_hash(&auc_pk, &charlie_pk, 0, px_100k, esc0, &s0);
        let c1 = compute_bid_commit_hash(&auc_pk, &alice_pk, 1, px_100k, esc1, &s1);
        let c2 = compute_bid_commit_hash(&auc_pk, &bob_pk, 2, px_100k, esc2, &s2);

        let (br0_pk, br0_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br1_pk, br1_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br2_pk, br2_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &2u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br0 = SvmTestAccount::new(br0_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br1 = SvmTestAccount::new(br1_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br2 = SvmTestAccount::new(br2_pk, STRUCTURED_ID, false, true, 5_000_000, 128);

        for (signer, ata, br, seq, bump, esc, cm) in [
            (&charlie, &charlie_usdc, &br0, 0u32, br0_b, esc0, c0),
            (&alice, &alice_usdc, &br1, 1u32, br1_b, esc1, c1),
            (&bob, &bob_usdc, &br2, 2u32, br2_b, esc2, c2),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }
        // Charlie cancels seq=0 in P1_OPEN -> cancelled_count = 1, active = 2, bid_count = 3!
        let n8a = encode_structured_ix(
            StructuredOpcode::CancelGenesisBid,
            &CancelBidArgs { bid_seq: 0 },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                charlie_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br0.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8a],
        )
        .unwrap();

        // Honest 0x8B with root_bid_count = 2 -> p1_end_bid_seq = 3!
        let zero_leaf = [0u8; 32];
        let l1 = sum_tree_leaf_hash(&alice_pk, 1, b_100k, esc1, &c1);
        let l2 = sum_tree_leaf_hash(&bob_pk, 2, b_100k, esc2, &c2);
        let n01 = sum_tree_node_hash(&zero_leaf, 0, 0, &l1, 1, esc1);
        let n23 = sum_tree_node_hash(&l2, 1, esc2, &zero_leaf, 0, 0);
        let root = sum_tree_node_hash(&n01, 1, esc1, &n23, 1, esc2);
        let mut hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        hist[b_100k as usize] = esc1 + esc2;
        let hist_hash = hash_price_histogram_usdc(&hist);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;
        let vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &root,
            &hist_hash,
            &commit_chain,
            2,
            esc1 + esc2,
            0,
        );
        let mut ed = [0u8; 768];
        let ed_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len],
            sysvar_ix_acct.data_mut(),
        );
        let fin = FinalizeP1Args {
            sum_tree_root: root,
            root_total_escrow_micro: esc1 + esc2,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let ent = FinalizeP1BucketEntry {
            bucket_idx: b_100k,
            _pad: [0; 7],
            amount_usdc_micro: esc1 + esc2,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ent as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + e_sz],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .p1_end_bid_seq,
            3
        );

        // Advance to P2_CCA after Alice clears P1 (Bob seq=2 intentionally does NOT reveal in P1!)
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
                finalize_epoch: 0,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item1 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p1),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                alice.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br1.as_account_info(),
                alice_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_p1 + it_sz],
        )
        .unwrap();
        // Force past P1 reveal cutoff on host so auction enters P2_CCA with Bob unrevealed
        {
            let a = load_pod_mut::<FairGenesisAuction>(auc_acct.data_mut()).unwrap();
            let unsold = a.p1_supply_lots.saturating_sub(a.p1_cleared_lots);
            a.p2_supply_lots = a.p2_supply_lots.saturating_add(unsold);
            a.p1_supply_lots = a.p1_cleared_lots;
            a.price_histogram_usdc.fill(0);
            a.phase = GENESIS_PHASE_P2_CCA;
        }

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
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item2 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p2_bad),
                it_sz,
            );
        }
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    bob.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    br2.as_account_info(),
                    bob_usdc.as_account_info(),
                ],
                &ix_buf[..n8d_p2_bad + it_sz],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidGenesisPhase as u32)
        );

        // Settle via 0x8D(2) with a fresh P2 bid (seq = 3) so treasury_usdc_micro > 0, then test 0x90 withdrawal!
        let s3 = [0xC3u8; 32];
        let esc3 = 100_000_000_000u64;
        let c3 = compute_bid_commit_hash(&auc_pk, &charlie_pk, 3, px_100k, esc3, &s3);
        let (br3_pk, br3_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &charlie_pk, &3u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br3 = SvmTestAccount::new(br3_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let n89_3 = encode_structured_ix(
            StructuredOpcode::CommitGenesisBid,
            &CommitBidArgs {
                bid_seq: 3,
                receipt_bump: br3_b,
                _pad: [0; 3],
                escrow_usdc_micro: esc3,
                bid_commit: c3,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                charlie_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br3.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89_3],
        )
        .unwrap();
        let item3 = RevealBidItem {
            bid_seq: 3,
            _pad: [0; 4],
            max_price_micro: px_100k,
            salt: s3,
        };
        let n8d_settle = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 1,
                finalize_epoch: 2,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &item3 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_settle),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                charlie.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br3.as_account_info(),
                charlie_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_settle + it_sz],
        )
        .unwrap();

        let treasury_amt = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .treasury_usdc_micro;
        assert!(treasury_amt > 0);
        // First 0x90 reclaims tee_bond_micro (host fallback = challenge_end_slot + 1)
        let cr_pre1 = read_token_balance(&creator_usdc.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                creator_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&creator_usdc.as_account_info()).unwrap() - cr_pre1,
            2_000_000_000
        );
        // Second 0x90 post-vesting withdraws treasury_usdc_micro and zeroes it!
        let cr_pre2 = read_token_balance(&creator_usdc.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                creator_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&creator_usdc.as_account_info()).unwrap() - cr_pre2,
            treasury_amt
        );
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .treasury_usdc_micro,
            0
        );
    }
}

#[test]
fn test_stage2b_round3_final_zero_bug_regressions() {
    let env = setup_clearing_env();
    let mut ix_buf = [0u8; 2048];
    let e_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    let rev_sz = core::mem::size_of::<ChallengeMisbucketReveal>();
    let it_sz = core::mem::size_of::<RevealBidItem>();

    let launch_mint_pk = [0x95u8; 32];
    let launch_mint_acct = new_spl_mint(launch_mint_pk, env.admin_pk, 6);
    let usdc_mint_acct = new_spl_mint(env.usdc_mint_pk, env.admin_pk, 6);
    let creator_tok = SvmTestAccount::new_spl_token(
        [0x96u8; 32],
        launch_mint_pk,
        env.admin_pk,
        10_000_000,
        true,
    );
    let creator_usdc = SvmTestAccount::new_spl_token(
        [0x97u8; 32],
        env.usdc_mint_pk,
        env.admin_pk,
        500_000_000_000,
        true,
    );

    let alice_pk = [0xA1u8; 32];
    let bob_pk = [0xA2u8; 32];
    let keeper_pk = [0xA3u8; 32];
    let alice = SvmTestAccount::new(alice_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let bob = SvmTestAccount::new(bob_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let keeper = SvmTestAccount::new(keeper_pk, SYSTEM_PROGRAM_ID, true, true, 10_000_000, 0);
    let alice_usdc = SvmTestAccount::new_spl_token(
        [0xB1u8; 32],
        env.usdc_mint_pk,
        alice_pk,
        300_000_000_000,
        true,
    );
    let bob_usdc = SvmTestAccount::new_spl_token(
        [0xB2u8; 32],
        env.usdc_mint_pk,
        bob_pk,
        300_000_000_000,
        true,
    );
    let keeper_usdc = SvmTestAccount::new_spl_token(
        [0xB3u8; 32],
        env.usdc_mint_pk,
        keeper_pk,
        10_000_000_000,
        true,
    );
    let sysvar_ix_acct = SvmTestAccount::new(
        SYSVAR_INSTRUCTIONS_ID,
        SYSTEM_PROGRAM_ID,
        false,
        false,
        1,
        2048,
    );

    let assert_usdc_conserved = |auc_acct: &SvmTestAccount, uv: &SvmTestAccount, label: &str| {
        let a = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
        let tracked = a.total_escrowed_usdc_micro
            + a.pol_usdc_micro
            + a.treasury_usdc_micro
            + a.tee_bond_micro;
        let vault_amt = read_token_balance(&uv.as_account_info()).unwrap();
        assert_eq!(tracked, vault_amt, "USDC conservation drift at {label}");
    };

    // ------------------------------------------------------------------------
    // 1. [P0] Truncated depth-0 internal-node false-slash rejected on honest TEE;
    //    [P1] Prediction > $1.00 bid maps to BUCKET_IDX_BELOW_FLOOR (0xFF) with zero
    //    false-slash AND clean 0-fill immediate refund in 0x8D;
    //    [P0] Exact S == usdc_vault.amount after EVERY transition (0x88, 0x89, 0x8D P1, P2, settle)!
    // ------------------------------------------------------------------------
    {
        let auc_id = 3_101u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        // [P1] min_slot_delay > 250 MUST reject with InvalidTemplateConfig!
        let n88_bad_delay = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_PREDICTION,
                bump: auc_bump,
                auth_bump,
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    tv.as_account_info(),
                    creator_tok.as_account_info(),
                    creator_usdc.as_account_info(),
                    launch_mint_acct.as_account_info(),
                    usdc_mint_acct.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                    env.global_acct.as_account_info(),
                ],
                &ix_buf[..n88_bad_delay],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidTemplateConfig as u32)
        );

        // Valid min_slot_delay = 150 succeeds and extends p2_end_slot cleanly!
        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_PREDICTION,
                bump: auc_bump,
                auth_bump,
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();
        assert_usdc_conserved(&auc_acct, &uv, "0x88 init");

        // Alice commits invalid >$1.00 Prediction bid ($1.50), Bob commits valid $0.50 bid
        let s_a = [0x11u8; 32];
        let s_b = [0x22u8; 32];
        let esc_a = 10_000_000_000u64;
        let esc_b = 20_000_000_000u64;
        let c_a = compute_bid_commit_hash(
            &auc_pk,
            &alice_pk,
            0,
            PREDICTION_PROB_SCALE_MICRO + 500_000,
            esc_a,
            &s_a,
        );
        let c_b = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 500_000, esc_b, &s_b);
        let (br_a_pk, br_a_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br_b_pk, br_b_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_a = SvmTestAccount::new(br_a_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br_b = SvmTestAccount::new(br_b_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        for (signer, ata, br, seq, bump, esc, cm) in [
            (&alice, &alice_usdc, &br_a, 0u32, br_a_b, esc_a, c_a),
            (&bob, &bob_usdc, &br_b, 1u32, br_b_b, esc_b, c_b),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }
        assert_usdc_conserved(&auc_acct, &uv, "0x89 commits");

        let ticks = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .bucket_tick_prices_micro;
        let b_bob = find_bucket_idx(&ticks, 500_000).unwrap();
        let l0_honest = sum_tree_leaf_hash(&alice_pk, 0, BUCKET_IDX_BELOW_FLOOR, esc_a, &c_a);
        let l1_honest = sum_tree_leaf_hash(&bob_pk, 1, b_bob, esc_b, &c_b);
        let honest_root = sum_tree_node_hash(&l0_honest, 1, esc_a, &l1_honest, 1, esc_b);
        let mut ok_hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        ok_hist[b_bob as usize] = esc_b;
        let ok_hist_hash = hash_price_histogram_usdc(&ok_hist);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;
        let vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &honest_root,
            &ok_hist_hash,
            &commit_chain,
            2,
            esc_a + esc_b,
            esc_a,
        );
        let mut ed = [0u8; 768];
        let ed_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len],
            sysvar_ix_acct.data_mut(),
        );
        let fin_ok = FinalizeP1Args {
            sum_tree_root: honest_root,
            root_total_escrow_micro: esc_a + esc_b,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: esc_a,
        };
        let ent_b = FinalizeP1BucketEntry {
            bucket_idx: b_bob,
            _pad: [0; 7],
            amount_usdc_micro: esc_b,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin_ok, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ent_b as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + e_sz],
        )
        .unwrap();
        {
            let a = load_pod_ref::<FairGenesisAuction>(auc_acct.data()).unwrap();
            // min_slot_delay = 150 -> extra_p1_delay = 100 -> p2_end_slot = 1_250 + 100 + 400 = 1_750!
            assert_eq!(a.challenge_end_slot, 1_250);
            assert_eq!(a.p2_end_slot, 1_750);
        }

        // [P0] Truncated proof_depth = 0 false-slash attack on honest 2-bid TEE MUST FAIL!
        let chal_trunc = ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: 0,
            proof_depth: 0,
            mode: 1,
            claimed_leaf_count: 2,
            claimed_escrow_micro: esc_a + esc_b,
            leaf_index: 0,
            _pad2: 0,
        };
        let n8c_t = encode_structured_ix(
            StructuredOpcode::ChallengeTeeSettlement,
            &chal_trunc,
            &mut ix_buf,
        );
        ix_buf[n8c_t..n8c_t + 32].copy_from_slice(&honest_root);
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    keeper.as_account_info(),
                    keeper_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br_a.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8c_t + 32],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidMerkleChallenge as u32)
        );

        // [P1] Honest TEE placing >$1.00 Prediction bid in BUCKET_IDX_BELOW_FLOOR CANNOT be false-slashed!
        let chal_pred = ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: BUCKET_IDX_BELOW_FLOOR,
            proof_depth: 1,
            mode: 2,
            claimed_leaf_count: 1,
            claimed_escrow_micro: esc_a,
            leaf_index: 0,
            _pad2: 0,
        };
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
        let n8c_p = encode_structured_ix(
            StructuredOpcode::ChallengeTeeSettlement,
            &chal_pred,
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &sib_l1 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8c_p),
                sib_sz,
            );
            core::ptr::copy_nonoverlapping(
                &rev_pred as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8c_p + sib_sz),
                rev_sz,
            );
        }
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    alice.as_account_info(),
                    alice_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    br_a.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &ix_buf[..n8c_p + sib_sz + rev_sz],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::InvalidMerkleChallenge as u32)
        );

        // 0x8D P1 clear: Alice's >$1.00 Prediction bid gets clean 0-fill immediate full refund!
        let alice_pre = read_token_balance(&alice_usdc.as_account_info()).unwrap();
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_a.as_account_info(),
                alice_usdc.as_account_info(),
                br_b.as_account_info(),
                bob_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_p1 + 2 * it_sz],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&alice_usdc.as_account_info()).unwrap() - alice_pre,
            esc_a
        );
        assert_eq!(
            load_pod_ref::<GenesisBidReceipt>(br_a.data()).unwrap().status,
            BID_STATUS_REFUNDED
        );
        assert_usdc_conserved(&auc_acct, &uv, "0x8D(1) P1 clear");

        // P2 commit & settle (`0x8D:2`) -> verify exact `S == usdc_vault` (0 micro-USDC drift!)
        let s_p2 = [0x33u8; 32];
        let esc_p2 = 15_000_000_000u64;
        let c_p2 = compute_bid_commit_hash(&auc_pk, &bob_pk, 2, 500_000, esc_p2, &s_p2);
        let (br_p2_pk, br_p2_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &2u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br_p2 = SvmTestAccount::new(br_p2_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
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
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob.as_account_info(),
                bob_usdc.as_account_info(),
                auc_acct.as_account_info(),
                br_p2.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
            ],
            &ix_buf[..n89_p2],
        )
        .unwrap();
        assert_usdc_conserved(&auc_acct, &uv, "0x89 P2 commit");

        let it_p2 = RevealBidItem {
            bid_seq: 2,
            _pad: [0; 4],
            max_price_micro: 500_000,
            salt: s_p2,
        };
        let n8d_p2 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 1,
                finalize_epoch: 2,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &it_p2 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p2),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                bob.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br_p2.as_account_info(),
                bob_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_p2 + it_sz],
        )
        .unwrap();
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .total_escrowed_usdc_micro,
            0
        );
        assert_usdc_conserved(&auc_acct, &uv, "0x8D(2) settle");
    }

    // ------------------------------------------------------------------------
    // 2. [P0] Raw non-leaf hash `H_fake` slashed in `0x8C mode == 2` via trailing 32 bytes;
    //    [P0] P2 settle + unmet-quorum abort preserves exact `S == usdc_vault`;
    //    [P0/P1] `0x90` NEVER pays aborted `pol_usdc_micro` to creator when `[global, ins_vault]`
    //    omitted, AND allows permissionless sweep to `insurance_vault`!
    // ------------------------------------------------------------------------
    {
        let auc_id = 3_102u64;
        let id_le = auc_id.to_le_bytes();
        let (auc_pk, auc_bump) = derive_pda(&[SEED_FAIR_GENESIS, &id_le], &STRUCTURED_ID).unwrap();
        let (auth_pk, auth_bump) =
            derive_pda(&[SEED_AUCTION_AUTH, &id_le], &STRUCTURED_ID).unwrap();
        let (uv_pk, _) = derive_pda(&[SEED_GENESIS_USDC_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let (tv_pk, _) = derive_pda(&[SEED_GENESIS_TOKEN_VAULT, &id_le], &STRUCTURED_ID).unwrap();
        let auc_acct = SvmTestAccount::new(auc_pk, STRUCTURED_ID, false, true, 50_000_000, 8_192);
        let auth_acct = SvmTestAccount::new(auth_pk, SYSTEM_PROGRAM_ID, false, false, 1, 0);
        let uv = SvmTestAccount::new(
            uv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );
        let tv = SvmTestAccount::new(
            tv_pk,
            SPL_TOKEN_PROGRAM_ID,
            false,
            true,
            2_039_280,
            SPL_TOKEN_ACCOUNT_LEN,
        );

        let n88 = encode_structured_ix(
            StructuredOpcode::InitFairGenesisAuction,
            &InitGenesisArgs {
                auction_id: auc_id,
                target_kind: GENESIS_TARGET_SPOT,
                bump: auc_bump,
                auth_bump,
                _pad: [0; 5],
                total_supply_lots: 1_000_000,
                anchor_floor_price_micro: 20_000,
                organic_quorum_micro: 80_000_000_000, // High quorum so we test P2 settle -> abort!
                max_bid_usdc_micro: 100_000_000_000,
                min_slot_delay: 10,
                vest_slots: 500,
                tee_bond_micro: 6_000_000_000,
                target_mint_or_market: launch_mint_pk,
            },
            &mut ix_buf,
        );
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                tv.as_account_info(),
                creator_tok.as_account_info(),
                creator_usdc.as_account_info(),
                launch_mint_acct.as_account_info(),
                usdc_mint_acct.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.sys_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
            ],
            &ix_buf[..n88],
        )
        .unwrap();

        let s0 = [0xE1u8; 32];
        let s1 = [0xE2u8; 32];
        let esc0 = 10_000_000_000u64;
        let esc1 = 10_000_000_000u64;
        let c0 = compute_bid_commit_hash(&auc_pk, &alice_pk, 0, 100_000, esc0, &s0);
        let c1 = compute_bid_commit_hash(&auc_pk, &bob_pk, 1, 100_000, esc1, &s1);
        let (br0_pk, br0_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &alice_pk, &0u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let (br1_pk, br1_b) = derive_pda(
            &[SEED_GENESIS_BID, &auc_pk, &bob_pk, &1u32.to_le_bytes()],
            &STRUCTURED_ID,
        )
        .unwrap();
        let br0 = SvmTestAccount::new(br0_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        let br1 = SvmTestAccount::new(br1_pk, STRUCTURED_ID, false, true, 5_000_000, 128);
        for (signer, ata, br, seq, bump, esc, cm) in [
            (&alice, &alice_usdc, &br0, 0u32, br0_b, esc0, c0),
            (&bob, &bob_usdc, &br1, 1u32, br1_b, esc1, c1),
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
            process_instruction(
                &STRUCTURED_ID,
                &[
                    signer.as_account_info(),
                    ata.as_account_info(),
                    auc_acct.as_account_info(),
                    br.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                    env.sys_prog_acct.as_account_info(),
                ],
                &ix_buf[..n89],
            )
            .unwrap();
        }

        // Malicious TEE puts arbitrary raw non-leaf hash `H_fake` at slot 0 with (count=1, sum=esc0)!
        let ticks = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .bucket_tick_prices_micro;
        let b_100k = find_bucket_idx(&ticks, 100_000).unwrap();
        let h_fake = [0xDEu8; 32];
        let l1 = sum_tree_leaf_hash(&bob_pk, 1, b_100k, esc1, &c1);
        let hfake_root = sum_tree_node_hash(&h_fake, 1, esc0, &l1, 1, esc1);
        let mut hist = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        hist[b_100k as usize] = esc0 + esc1;
        let hist_hash = hash_price_histogram_usdc(&hist);
        let commit_chain = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .commit_chain_hash;
        let vrf_msg = build_genesis_vrf_close_msg(
            &auc_pk,
            1_200,
            &hfake_root,
            &hist_hash,
            &commit_chain,
            2,
            esc0 + esc1,
            0,
        );
        let mut ed = [0u8; 768];
        let ed_len = write_ed25519_ix_data(
            &[env.tee_signers[0], env.tee_signers[1], env.tee_signers[2]],
            &[[0x11u8; 64], [0x22u8; 64], [0x33u8; 64]],
            &vrf_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed[..ed_len],
            sysvar_ix_acct.data_mut(),
        );
        let fin = FinalizeP1Args {
            sum_tree_root: hfake_root,
            root_total_escrow_micro: esc0 + esc1,
            vrf_close_slot: 1_200,
            root_bid_count: 2,
            ed25519_ix: 0,
            num_nonzero_buckets: 1,
            _pad: [0; 2],
            below_floor_escrow_micro: 0,
        };
        let ent = FinalizeP1BucketEntry {
            bucket_idx: b_100k,
            _pad: [0; 7],
            amount_usdc_micro: esc0 + esc1,
        };
        let n8b = encode_structured_ix(StructuredOpcode::FinalizeP1VrfClose, &fin, &mut ix_buf);
        unsafe {
            core::ptr::copy_nonoverlapping(
                &ent as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8b),
                e_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                env.global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
            ],
            &ix_buf[..n8b + e_sz],
        )
        .unwrap();

        // 0x8C mode == 2 with trailing 32-byte raw H_fake SLASHES TEE at canonical depth 1!
        let chal_hf = ChallengeTeeArgs {
            bid_seq: 0,
            claimed_bucket_idx: b_100k,
            proof_depth: 1,
            mode: 2,
            claimed_leaf_count: 1,
            claimed_escrow_micro: esc0,
            leaf_index: 0,
            _pad2: 0,
        };
        let sib_l1 = SumTreeSibling {
            hash: l1,
            count: 1,
            _pad: 0,
            sum_usdc_micro: esc1,
        };
        let rev0 = ChallengeMisbucketReveal {
            max_price_micro: 100_000,
            salt: s0,
        };
        let n8c = encode_structured_ix(
            StructuredOpcode::ChallengeTeeSettlement,
            &chal_hf,
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &sib_l1 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8c),
                sib_sz,
            );
            core::ptr::copy_nonoverlapping(
                &rev0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8c + sib_sz),
                rev_sz,
            );
        }
        ix_buf[n8c + sib_sz + rev_sz..n8c + sib_sz + rev_sz + 32].copy_from_slice(&h_fake);
        let keeper_pre = read_token_balance(&keeper_usdc.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                keeper.as_account_info(),
                keeper_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                br0.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
            ],
            &ix_buf[..n8c + sib_sz + rev_sz + 32],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&keeper_usdc.as_account_info()).unwrap() - keeper_pre,
            3_000_000_000
        );
        assert_usdc_conserved(&auc_acct, &uv, "0x8C H_fake slash");

        // Settle both bids via 0x8D(0) (moves p2_fee to POL, leaves spent in total_escrowed),
        // then abort unmet quorum via 0x8D(0xFF) -> assert exact 0 drift after BOTH!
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
        let n8d_p2 = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 2,
                finalize_epoch: 0,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &it0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p2),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &it1 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_p2 + it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br0.as_account_info(),
                alice_usdc.as_account_info(),
                br1.as_account_info(),
                bob_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_p2 + 2 * it_sz],
        )
        .unwrap();
        assert_usdc_conserved(&auc_acct, &uv, "0x8D(0) P2 settle w/ p2_fee");

        let n8d_ab = encode_structured_ix(
            StructuredOpcode::RevealAndClearGenesisBatch,
            &RevealClearArgs {
                item_count: 2,
                finalize_epoch: 0xFF,
                _pad: [0; 5],
            },
            &mut ix_buf,
        );
        unsafe {
            core::ptr::copy_nonoverlapping(
                &it0 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_ab),
                it_sz,
            );
            core::ptr::copy_nonoverlapping(
                &it1 as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(n8d_ab + it_sz),
                it_sz,
            );
        }
        process_instruction(
            &STRUCTURED_ID,
            &[
                env.admin_acct.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                br0.as_account_info(),
                alice_usdc.as_account_info(),
                br1.as_account_info(),
                bob_usdc.as_account_info(),
            ],
            &ix_buf[..n8d_ab + 2 * it_sz],
        )
        .unwrap();
        assert_usdc_conserved(&auc_acct, &uv, "0x8D(0xFF) P2 abort refund");
        let pol_slashed = load_pod_ref::<FairGenesisAuction>(auc_acct.data())
            .unwrap()
            .pol_usdc_micro;
        assert!(pol_slashed >= 3_000_000_000);

        // [P0/P1] Creator calling 0x90 WITHOUT [global_config, insurance_vault] MUST get $0 of pol_usdc_micro!
        let creator_pre = read_token_balance(&creator_usdc.as_account_info()).unwrap();
        assert_eq!(
            process_instruction(
                &STRUCTURED_ID,
                &[
                    env.admin_acct.as_account_info(),
                    creator_usdc.as_account_info(),
                    auc_acct.as_account_info(),
                    auth_acct.as_account_info(),
                    uv.as_account_info(),
                    env.tok_prog_acct.as_account_info(),
                ],
                &[StructuredOpcode::ClaimTeeBond as u8],
            )
            .unwrap_err(),
            ProgramError::Custom(StructuredError::TeeAlreadySlashed as u32)
        );
        assert_eq!(
            read_token_balance(&creator_usdc.as_account_info()).unwrap(),
            creator_pre
        );
        assert_eq!(
            load_pod_ref::<FairGenesisAuction>(auc_acct.data())
                .unwrap()
                .pol_usdc_micro,
            pol_slashed
        );

        // Permissionless non-creator keeper calling 0x90 WITH [global_config, insurance_vault]
        // sweeps 100% of aborted pol_usdc_micro straight to insurance_vault!
        let ins_pre = read_token_balance(&env.ins_vault_acct.as_account_info()).unwrap();
        process_instruction(
            &STRUCTURED_ID,
            &[
                keeper.as_account_info(),
                keeper_usdc.as_account_info(),
                auc_acct.as_account_info(),
                auth_acct.as_account_info(),
                uv.as_account_info(),
                env.tok_prog_acct.as_account_info(),
                env.global_acct.as_account_info(),
                env.ins_vault_acct.as_account_info(),
            ],
            &[StructuredOpcode::ClaimTeeBond as u8],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&env.ins_vault_acct.as_account_info()).unwrap() - ins_pre,
            pol_slashed
        );
        assert_eq!(read_token_balance(&uv.as_account_info()).unwrap(), 0);
        assert_usdc_conserved(&auc_acct, &uv, "0x90 permissionless sweep");
    }
}
