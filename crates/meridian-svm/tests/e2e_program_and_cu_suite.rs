#![deny(clippy::float_arithmetic)]

//! Project MERIDIAN — End-to-End 18-Opcode Binary Program, Adversarial Security & CU Gate Suite
//! File: `programs/meridian-program/tests/e2e_program_and_cu_suite.rs`
//! Owner: `fuzzer-svm`
//!
//! Covers:
//! - End-to-end serialized binary instruction invocation across ALL 18 opcodes (`0x00..0x43`)
//!   across `LinearPerp` (`SOL-PERP`), `ParametricPyth` (`SOL >= $250`), and `NonParametricDcr` markets.
//! - Duplicate mutable account aliasing rejection (`DuplicateAccountAlias = 6001`).
//! - Invalid discriminator / owner / signer / writable / size / opcode / payload rejection.
//! - Tampered Ed25519 `instruction_index != 0xFFFF` & duplicate TEE signer replay rejection (`6019`).
//! - `CircuitBreakerFrozen` two-factor anomaly triggers (`Cond_A` OI surge + divergence, `Cond_B` split TEE).
//! - Re-initialization & unauthorized DCR finalization security guards.
//! - `#[cfg(feature = "mollusk-bench")]` SBF Compute Unit ceiling & ELF soft-float audit hooks.

#[cfg(feature = "mollusk-bench")]
use meridian_core::payloads::TIF_GOOD_TIL_CANCELLED;
use meridian_core::{
    error::MeridianError,
    payloads::{
        encode_instruction_with_opcode, BatchUpdateHeader, CancelOrderArgs, CancelUpToArgs,
        CollateralArgs, DcrAttestationMessage, DcrChallengeArgs, DcrProposeArgs, FinalizeDcrArgs,
        HybridTradeArgs, InitGlobalArgs, InitMarketArgs, InitOrFundVaultArgs, LiquidateArgs,
        PlaceMakerArgs, PmAmmLpArgs, RedeemArgs, ReduceOrderArgs, SettleParametricArgs,
        SyncLazerArgs, TranchedCollarArgs, ASSET_JITOSOL, ASSET_SOL, ASSET_USDC, DCR_DOMAIN_PREFIX,
        TIF_IMMEDIATE_OR_CANCEL, TIF_PARTIAL_ON_MISSING_MAKER,
    },
    state::{
        GlobalConfig, LiquidityVault, LpPosition, MarginAccount, MarketState, OrderbookSlab,
        COMPARE_GREATER_OR_EQUAL, DCR_STATE_CIRCUIT_BREAKER_FROZEN, DCR_STATE_FAST_TRACK_PENDING,
        DCR_STATE_FINALIZED, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
        MARKET_STATUS_FROZEN_DISPUTE, MARKET_STATUS_RESOLVED, ORDER_FLAG_POST_ONLY,
        RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH, RESOLUTION_PERPETUAL,
        VAULT_KIND_BACKSTOP_MLP, VAULT_KIND_JUNIOR_TAIL,
    },
    GLOBAL_CONFIG_SIZE, LIQUIDITY_VAULT_SIZE, LP_POSITION_SIZE, MARGIN_ACCOUNT_SIZE,
    MARKET_STATE_SIZE, ORDERBOOK_SLAB_SIZE, SEED_JITOSOL_VAULT, SEED_SOL_VAULT,
};
use meridian_svm::{
    cpi::{read_token_balance, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID},
    ed25519::{
        sha256_bytes, write_ed25519_ix_data, write_single_sysvar_instructions, ED25519_PROGRAM_ID,
        LAZER_PROP_CONFIDENCE, LAZER_PROP_EXPONENT, LAZER_PROP_PRICE, PYTH_LAZER_OFFICIAL_MAGIC,
        PYTH_LAZER_PROGRAM_ID, PYTH_LAZER_STORAGE_ID, PYTH_LAZER_STORAGE_SIGNERS_OFFSET,
        SELF_INSTRUCTION_INDEX, SYSVAR_INSTRUCTIONS_ID,
    },
    loader::{derive_pda, SvmTestAccount},
    process_instruction, ID,
};
use pinocchio::program_error::ProgramError;

fn build_lazer_message(ts_us: u64, feed_id: u32, price_micro: u64, conf_bps: u16) -> [u8; 40] {
    let mut msg = [0u8; 40];
    let raw_price = (price_micro as i64) * 100;
    let raw_conf = ((price_micro as u128 * conf_bps as u128) / 100) as i64;
    msg[0..4].copy_from_slice(&PYTH_LAZER_OFFICIAL_MAGIC.to_le_bytes());
    msg[4..12].copy_from_slice(&ts_us.to_le_bytes());
    msg[12] = 1; // channel
    msg[13] = 1; // feeds_count = 1
    msg[14..18].copy_from_slice(&feed_id.to_le_bytes());
    msg[18] = 3; // num_props = 3 (PRICE, EXPONENT, CONFIDENCE)
    msg[19] = LAZER_PROP_PRICE;
    msg[20..28].copy_from_slice(&raw_price.to_le_bytes());
    msg[28] = LAZER_PROP_EXPONENT;
    msg[29..31].copy_from_slice(&(-8i16).to_le_bytes());
    msg[31] = LAZER_PROP_CONFIDENCE;
    msg[32..40].copy_from_slice(&raw_conf.to_le_bytes());
    msg
}

#[cfg(feature = "mollusk-bench")]
fn build_lazer_multi_message(ts_us: u64, feeds: &[(u32, u64, u16)]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(14 + feeds.len() * 26);
    msg.extend_from_slice(&PYTH_LAZER_OFFICIAL_MAGIC.to_le_bytes());
    msg.extend_from_slice(&ts_us.to_le_bytes());
    msg.push(1); // channel
    msg.push(feeds.len() as u8);
    for &(feed_id, price_micro, conf_bps) in feeds {
        let raw_price = (price_micro as i64) * 100;
        let raw_conf = ((price_micro as u128 * conf_bps as u128) / 100) as i64;
        msg.extend_from_slice(&feed_id.to_le_bytes());
        msg.push(3); // num_props = 3 (PRICE, EXPONENT, CONFIDENCE)
        msg.push(LAZER_PROP_PRICE);
        msg.extend_from_slice(&raw_price.to_le_bytes());
        msg.push(LAZER_PROP_EXPONENT);
        msg.extend_from_slice(&(-8i16).to_le_bytes());
        msg.push(LAZER_PROP_CONFIDENCE);
        msg.extend_from_slice(&raw_conf.to_le_bytes());
    }
    msg
}

fn make_official_lazer_storage_acct(signer: [u8; 32]) -> SvmTestAccount {
    let acct = SvmTestAccount::new(
        PYTH_LAZER_STORAGE_ID,
        PYTH_LAZER_PROGRAM_ID,
        false,
        false,
        1,
        381,
    );
    let slot0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
    let data = acct.data_mut();
    data[slot0 - 1] = 1;
    data[slot0..slot0 + 32].copy_from_slice(&signer);
    data[slot0 + 32..slot0 + 40].copy_from_slice(&i64::MAX.to_le_bytes());
    acct
}

fn pack_batch_update(
    cancels: &[CancelOrderArgs],
    posts: &[PlaceMakerArgs],
    takes: &[HybridTradeArgs],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        4 + core::mem::size_of_val(cancels)
            + core::mem::size_of_val(posts)
            + core::mem::size_of_val(takes),
    );
    out.push(meridian_core::InstructionOpcode::BatchUpdateMarket as u8);
    let hdr = BatchUpdateHeader {
        n_cancels: cancels.len() as u8,
        n_posts: posts.len() as u8,
        n_takes: takes.len() as u8,
    };
    let mut tmp = [0u8; 64];
    unsafe {
        core::ptr::copy_nonoverlapping(&hdr as *const _ as *const u8, tmp.as_mut_ptr(), 3);
    }
    out.extend_from_slice(&tmp[..3]);
    for c in cancels {
        let sz = core::mem::size_of::<CancelOrderArgs>();
        unsafe {
            core::ptr::copy_nonoverlapping(c as *const _ as *const u8, tmp.as_mut_ptr(), sz);
        }
        out.extend_from_slice(&tmp[..sz]);
    }
    for p in posts {
        let sz = core::mem::size_of::<PlaceMakerArgs>();
        unsafe {
            core::ptr::copy_nonoverlapping(p as *const _ as *const u8, tmp.as_mut_ptr(), sz);
        }
        out.extend_from_slice(&tmp[..sz]);
    }
    for t in takes {
        let sz = core::mem::size_of::<HybridTradeArgs>();
        unsafe {
            core::ptr::copy_nonoverlapping(t as *const _ as *const u8, tmp.as_mut_ptr(), sz);
        }
        out.extend_from_slice(&tmp[..sz]);
    }
    out
}

#[test]
fn e2e_all_18_opcodes_perp_binary_and_dcr_lifecycle() {
    let admin_pk = [1u8; 32];
    let trader_a_pk = [2u8; 32];
    let trader_b_pk = [3u8; 32];
    let delegate_pk = [9u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_keys = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 50_000_000, 0);
    let trader_a_signer =
        SvmTestAccount::new(trader_a_pk, [0u8; 32], true, true, 50_000_000_000, 0);
    let trader_b_signer =
        SvmTestAccount::new(trader_b_pk, [0u8; 32], true, true, 50_000_000_000, 0);
    let delegate_signer = SvmTestAccount::new(delegate_pk, [0u8; 32], true, false, 10_000_000, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let (global_pk, global_bump) = derive_pda(&[meridian_core::SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (perp_mkt_pk, perp_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &0u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (perp_slab_pk, perp_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &0u16.to_le_bytes()], &ID).unwrap();
    let (perp_vault_pk, perp_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &0u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (bin_mkt_pk, bin_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &1u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (bin_slab_pk, bin_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &1u16.to_le_bytes()], &ID).unwrap();
    let (bin_vault_pk, bin_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &1u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (dcr_mkt_pk, dcr_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &2u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (dcr_slab_pk, dcr_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &2u16.to_le_bytes()], &ID).unwrap();
    let (dcr_vault_pk, dcr_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &2u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (margin_a_pk, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_a_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_b_pk, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_b_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (lp_pos_pk, _) = derive_pda(
        &[meridian_core::SEED_LP_POS, &bin_mkt_pk, &trader_a_pk],
        &ID,
    )
    .unwrap();
    let (tail_pk, tail_bump) = derive_pda(
        &[
            meridian_core::SEED_VAULT_POOL,
            &[VAULT_KIND_JUNIOR_TAIL],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            meridian_core::SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();

    let global_acct =
        SvmTestAccount::new(global_pk, ID, false, true, 10_000_000, GLOBAL_CONFIG_SIZE);
    let perp_mkt_acct =
        SvmTestAccount::new(perp_mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let perp_slab_acct = SvmTestAccount::new(
        perp_slab_pk,
        ID,
        false,
        true,
        100_000_000,
        ORDERBOOK_SLAB_SIZE,
    );
    let perp_vault_acct =
        SvmTestAccount::new_spl_token(perp_vault_pk, usdc_mint_pk, global_pk, 0, true);

    let bin_mkt_acct =
        SvmTestAccount::new(bin_mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let bin_slab_acct = SvmTestAccount::new(
        bin_slab_pk,
        ID,
        false,
        true,
        100_000_000,
        ORDERBOOK_SLAB_SIZE,
    );
    let bin_vault_acct =
        SvmTestAccount::new_spl_token(bin_vault_pk, usdc_mint_pk, global_pk, 0, true);

    let dcr_mkt_acct =
        SvmTestAccount::new(dcr_mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let dcr_slab_acct = SvmTestAccount::new(
        dcr_slab_pk,
        ID,
        false,
        true,
        100_000_000,
        ORDERBOOK_SLAB_SIZE,
    );
    let dcr_vault_acct =
        SvmTestAccount::new_spl_token(dcr_vault_pk, usdc_mint_pk, global_pk, 0, true);

    let (sol_vault_pk, _) = derive_pda(&[SEED_SOL_VAULT], &ID).unwrap();
    let (jitosol_vault_pk, _) = derive_pda(&[SEED_JITOSOL_VAULT], &ID).unwrap();

    let vault_usdc_acct =
        SvmTestAccount::new_spl_token([17u8; 32], usdc_mint_pk, global_pk, 0, true);
    let sol_vault_acct =
        SvmTestAccount::new(sol_vault_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
    let fake_sol_vault_acct =
        SvmTestAccount::new([18u8; 32], SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
    let jitosol_vault_acct =
        SvmTestAccount::new_spl_token(jitosol_vault_pk, [5u8; 32], global_pk, 0, true);
    let user_a_jitosol =
        SvmTestAccount::new_spl_token([21u8; 32], [5u8; 32], trader_a_pk, 10_000_000_000, true);
    let admin_usdc =
        SvmTestAccount::new_spl_token([22u8; 32], usdc_mint_pk, admin_pk, 2_000_000_000_000, true);
    let user_a_usdc =
        SvmTestAccount::new_spl_token([19u8; 32], usdc_mint_pk, trader_a_pk, 100_000_000_000, true);
    let user_b_usdc =
        SvmTestAccount::new_spl_token([20u8; 32], usdc_mint_pk, trader_b_pk, 100_000_000_000, true);

    let margin_a_acct = SvmTestAccount::new(
        margin_a_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let margin_b_acct = SvmTestAccount::new(
        margin_b_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let lp_pos_acct = SvmTestAccount::new(lp_pos_pk, ID, false, true, 10_000_000, LP_POSITION_SIZE);
    let tail_vault_acct =
        SvmTestAccount::new(tail_pk, ID, false, true, 10_000_000, LIQUIDITY_VAULT_SIZE);
    let mlp_vault_acct =
        SvmTestAccount::new(mlp_pk, ID, false, true, 10_000_000, LIQUIDITY_VAULT_SIZE);

    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.tee_enclave_signers = tee_keys;
    }

    let mut ix_buf = [0u8; 512];

    // Council member leaf for Merkle proof verification on `0x23` (`[P0-09]`)
    let council_member_pk = [0xC0u8; 32];
    let council_signer =
        SvmTestAccount::new(council_member_pk, [0u8; 32], true, false, 10_000_000, 0);
    let council_leaf_0 = sha256_bytes(&[b"MERIDIAN_COUNCIL_LEAF_V1", council_member_pk.as_slice()]);
    let council_sibling = [0x55u8; 32];
    let council_root = if council_leaf_0.as_slice() <= council_sibling.as_slice() {
        sha256_bytes(&[council_leaf_0.as_slice(), council_sibling.as_slice()])
    } else {
        sha256_bytes(&[council_sibling.as_slice(), council_leaf_0.as_slice()])
    };

    // 1. [0x00] InitGlobalConfig
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: [5u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: [17u8; 32],
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: council_root,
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

    // 1b. [0x05] InitOrFundLiquidityVault (`JuniorTailVault` + `BackstopMlpVault`, `[P0-6]`)
    for (vk, vb, v_acct, single_cap, grp_cap, util_cap) in [
        (
            VAULT_KIND_JUNIOR_TAIL,
            tail_bump,
            &tail_vault_acct,
            300u16,
            900u16,
            8_000u16,
        ),
        (
            VAULT_KIND_BACKSTOP_MLP,
            mlp_bump,
            &mlp_vault_acct,
            200u16,
            600u16,
            9_500u16,
        ),
    ] {
        let n_v = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitOrFundLiquidityVault,
            &InitOrFundVaultArgs {
                vault_kind: vk,
                bump: vb,
                market_id: 0,
                max_single_market_cap_bps: single_cap,
                max_group_cap_bps: grp_cap,
                max_utilization_bps: util_cap,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 500_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                v_acct.as_account_info(),
                admin_usdc.as_account_info(),
                vault_usdc_acct.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_v],
        )
        .unwrap();
    }

    // 2. [0x01] InitMarketAndSlab (Perp + Parametric Binary + Non-Parametric DCR)
    let spec_hash = [0x99u8; 32];
    for (mkt_id, kind, res_kind, l_init, mkt_acct, slab_acct, m_vault_acct, mb, vb, sb) in [
        (
            0u16,
            INSTRUMENT_LINEAR_PERP,
            RESOLUTION_PERPETUAL,
            0u64,
            &perp_mkt_acct,
            &perp_slab_acct,
            &perp_vault_acct,
            perp_mkt_bump,
            perp_vault_bump,
            perp_slab_bump,
        ),
        (
            1u16,
            INSTRUMENT_BINARY_OUTCOME,
            RESOLUTION_PARAMETRIC_PYTH,
            1_000u64,
            &bin_mkt_acct,
            &bin_slab_acct,
            &bin_vault_acct,
            bin_mkt_bump,
            bin_vault_bump,
            bin_slab_bump,
        ),
        (
            2u16,
            INSTRUMENT_BINARY_OUTCOME,
            RESOLUTION_NON_PARAMETRIC_DCR,
            0u64,
            &dcr_mkt_acct,
            &dcr_slab_acct,
            &dcr_vault_acct,
            dcr_mkt_bump,
            dcr_vault_bump,
            dcr_slab_bump,
        ),
    ] {
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: mkt_id,
                instrument_kind: kind,
                risk_group_id: if res_kind == RESOLUTION_NON_PARAMETRIC_DCR {
                    255
                } else {
                    0
                },
                resolution_kind: res_kind,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: mb,
                vault_bump: vb,
                slab_bump: sb,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: if kind == INSTRUMENT_LINEAR_PERP {
                    200
                } else {
                    5_000
                },
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: if kind == INSTRUMENT_LINEAR_PERP {
                    0
                } else {
                    1_700_086_400
                },
                parametric_strike_micro_usdc: 250_000_000,
                amm_initial_l_lots: l_init,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: spec_hash,
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                m_vault_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
    }

    // 3. [0x42] DepositOrWithdrawMargin (USDC SPL + SOL lamports + JitoSOL + delegate reject on withdraw)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 40_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            user_a_usdc.as_account_info(),
            vault_usdc_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            user_b_usdc.as_account_info(),
            vault_usdc_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        read_token_balance(&vault_usdc_acct.as_account_info()).unwrap(),
        1_080_000_000_000
    );

    // Cross-vault USDC drain attempt (`accounts[4] = perp_vault_acct != global.insurance_vault`, `[P0-5]`) MUST fail!
    let n_cross_drain = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 1_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                user_a_usdc.as_account_info(),
                perp_vault_acct.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n_cross_drain],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // Deposit SOL lamports (reject non-canonical `fake_sol_vault_acct`, accept canonical `sol_vault_acct` `[P0-5]`)
    let n_sol = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_SOL,
            amount: 2_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                trader_a_signer.as_account_info(),
                fake_sol_vault_acct.as_account_info(),
                sys_prog.as_account_info(),
            ],
            &ix_buf[..n_sol],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            trader_a_signer.as_account_info(),
            sol_vault_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_sol],
    )
    .unwrap();
    assert_eq!(
        margin_a_acct.read_pod::<MarginAccount>().sol_lamports,
        2_000_000_000
    );

    // Deposit JitoSOL via canonical `jitosol_vault_acct` (`[SEED_JITOSOL_VAULT]`, `[P0-5]`)
    let n_jito = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_JITOSOL,
            amount: 1_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            user_a_jitosol.as_account_info(),
            jitosol_vault_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_jito],
    )
    .unwrap();
    assert_eq!(
        margin_a_acct.read_pod::<MarginAccount>().jitosol_lamports,
        1_000_000_000
    );

    // Assign session delegate on margin_a, verify delegate CAN trade but CANNOT withdraw (`UnauthorizedCaller`)
    margin_a_acct.write_pod_mut::<MarginAccount>().delegate = delegate_pk;
    let n_wd = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 1_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let del_wd_err = process_instruction(
        &ID,
        &[
            delegate_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            user_a_usdc.as_account_info(),
            vault_usdc_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_wd],
    )
    .unwrap_err();
    assert_eq!(
        del_wd_err,
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    // Partial 3-account withdrawal (`[P0-10]`) MUST fail with `NotEnoughAccountKeys`!
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n_wd],
        )
        .unwrap_err(),
        ProgramError::NotEnoughAccountKeys
    );

    // 4. [0x02] SyncPythLazerAndJito (canonical >=274B SPL Stake Pool layout `[P1-07]` + pubkey check `[P0-10]`)
    let lazer_storage_acct = make_official_lazer_storage_acct(lazer_signer);
    let jito_pool_acct = SvmTestAccount::new([6u8; 32], [0u8; 32], false, false, 1, 300);
    // SPL Stake Pool offsets: `total_lamports` @ 258..266, `pool_token_supply` @ 266..274 -> 11,850 bps
    jito_pool_acct.data_mut()[258..266].copy_from_slice(&11_850_000_000_000u64.to_le_bytes());
    jito_pool_acct.data_mut()[266..274].copy_from_slice(&10_000_000_000_000u64.to_le_bytes());

    let lazer_msg = build_lazer_message(1_700_000_100_000_000, 6, 206_000_000, 10);
    let mut ed_buf = [0u8; 256];
    let ed_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    let sysvar_ix_acct =
        SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 512);
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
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
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            lazer_storage_acct.as_account_info(),
            jito_pool_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // 5. [0x30] PlaceMakerOrder (delegate places maker order on Binary, trader B places opposing)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 1,
            price_bps: 4_000, // Synthetic YES Ask @ 6000 bps
            qty_lots: 100,
            client_id: 101,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            delegate_signer.as_account_info(),
            global_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // 6. [0x12] ReduceOrderQty (100 -> 60)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ReduceOrderQty,
        &ReduceOrderArgs {
            order_slot_idx: 0,
            new_qty_lots: 60,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            delegate_signer.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // 7. [0x40] ExecuteHybridTrade (TIF_PARTIAL_ON_MISSING_MAKER + full cross + pm-AMM)
    let n_partial = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 6_200,
            max_lots: 50,
            tif: TIF_PARTIAL_ON_MISSING_MAKER,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_b_acct.as_account_info(),
        ],
        &ix_buf[..n_partial],
    )
    .unwrap();

    let n_trade = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 6_200,
            max_lots: 60,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n_trade],
    )
    .unwrap();

    // 8. [0x41] BatchUpdateMarket (Cancel -> PostOnly -> Take) + [0x10] CancelOrder + [0x11] CancelUpToTick
    let batch_ix = pack_batch_update(
        &[],
        &[PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 3_500,
            qty_lots: 10,
            client_id: 201,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        }],
        &[],
    );
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &batch_ix,
    )
    .unwrap();

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CancelUpToTick,
        &CancelUpToArgs {
            is_bid: 1,
            limit_tick_bps: 3_000,
            max_cancels: 4,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // Place and explicitly CancelOrder (`0x10`)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 3_200,
            qty_lots: 15,
            client_id: 202,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    let slot_202 = bin_slab_acct
        .read_pod::<OrderbookSlab>()
        .orders
        .iter()
        .position(|s| s.client_order_id == 202)
        .expect("order 202 should be resting") as u16;
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CancelOrder,
        &CancelOrderArgs {
            order_slot_idx: slot_202,
            order_id: 202,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // 9. [0x31] ProvidePmAmmLiquidity
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ProvidePmAmmLiquidity,
        &PmAmmLpArgs {
            is_deposit: 1,
            share_amount: 100,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            bin_mkt_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            lp_pos_acct.as_account_info(),
            global_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(lp_pos_acct.read_pod::<LpPosition>().lp_shares, 100);

    // 10. [0x32] OpenTranchedCollar (real short counterparty fill via pm-AMM)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::OpenTranchedCollar,
        &TranchedCollarArgs {
            lots: 40,
            floor_bps: 4_000,
            limit_price_bps: 6_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            bin_slab_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            tail_vault_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // 11. [0x20] LiquidatePartialSpan (healthy rejection + underwater partial liq)
    {
        let mb = margin_b_acct.write_pod_mut::<MarginAccount>();
        mb.usdc_balance_micro = 300_000_000;
        mb.perp_positions[0].is_active = 1;
        mb.perp_positions[0].market_id = 0;
        mb.perp_positions[0].risk_group_id = 0;
        mb.perp_positions[0].base_lots = 100;
        mb.perp_positions[0].quote_entry_micro_usdc = -20_600_000_000;
        mb.perp_positions[0].cached_mark_price_q64 =
            meridian_core::AlignedI128::from_i128(206_000_000i128 << 64);
        mb.active_perp_mask |= 1;
    }
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &LiquidateArgs {
            target_group: 0,
            max_lots: 100,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            mlp_vault_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // Top up Trader B's margin balance via DepositOrWithdrawMargin (`0x42`) before DCR Challenge
    let n_topup = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 20_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            user_b_usdc.as_account_info(),
            vault_usdc_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_topup],
    )
    .unwrap();

    // 12. [0x21, 0x22, 0x23] 4-Tier DCR Lifecycle
    let ev_hash = [0xABu8; 32];
    let dcr_att = DcrAttestationMessage {
        domain: *DCR_DOMAIN_PREFIX,
        market_pubkey: dcr_mkt_acct.key(),
        resolution_spec_hash: spec_hash,
        evidence_hash: ev_hash,
        attestation_ts_s: 1_700_060_000,
        outcome_bps: 10_000,
    };
    let mut ed_dcr_buf = [0u8; 512];
    let ed_dcr_len = write_ed25519_ix_data(
        &[tee_keys[0], tee_keys[1], tee_keys[2]],
        &[[0xDDu8; 64]; 3],
        &dcr_att.encode(),
        SELF_INSTRUCTION_INDEX,
        &mut ed_dcr_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_dcr_buf[..ed_dcr_len],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SubmitDcrFastTrack,
        &DcrProposeArgs {
            outcome_bps: 10_000,
            ed25519_ix_idx: 0,
            evidence_hash: ev_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            dcr_mkt_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            dcr_vault_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        dcr_mkt_acct.read_pod::<MarketState>().dcr_state,
        DCR_STATE_FAST_TRACK_PENDING
    );

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ChallengeDcrProposal,
        &DcrChallengeArgs {
            counter_outcome_bps: 5_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            dcr_mkt_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            dcr_vault_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        dcr_mkt_acct.read_pod::<MarketState>().dcr_state,
        DCR_STATE_CIRCUIT_BREAKER_FROZEN
    );

    // Finalize via verified `dcr_council_merkle_root` council member (`mode = 2`, Challenger 50/50 Void wins!)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::FinalizeDcrResolution,
        &FinalizeDcrArgs {
            mode: 2,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n] = 1; // depth = 1
    ix_buf[n + 1..n + 33].copy_from_slice(&council_sibling);
    process_instruction(
        &ID,
        &[
            council_signer.as_account_info(),
            global_acct.as_account_info(),
            dcr_mkt_acct.as_account_info(),
            dcr_vault_acct.as_account_info(),
            margin_b_acct.as_account_info(),
        ],
        &ix_buf[..n + 33],
    )
    .unwrap();
    assert_eq!(
        dcr_mkt_acct.read_pod::<MarketState>().dcr_state,
        DCR_STATE_FINALIZED
    );
    assert_eq!(
        dcr_mkt_acct.read_pod::<MarketState>().resolved_outcome_bps,
        5_000
    );

    // 13. [0x03] SettleParametricMarket & [0x43] RedeemResolvedOutcome
    let exp_lazer_msg = build_lazer_message(1_700_090_000_000_000, 6, 260_000_000, 10);
    let ed_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &exp_lazer_msg,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SettleParametricMarket,
        &SettleParametricArgs { ed25519_ix_idx: 0 },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            bin_mkt_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            lazer_storage_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();
    assert_eq!(
        bin_mkt_acct.read_pod::<MarketState>().market_status,
        MARKET_STATUS_RESOLVED
    );

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::RedeemResolvedOutcome,
        &RedeemArgs { market_id: 1 },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            bin_mkt_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            tail_vault_acct.as_account_info(),
        ],
        &ix_buf[..n],
    )
    .unwrap();

    // [P0-1] Assert `base_lots == 0 => quote_entry_micro_usdc == 0` on every Perp slot
    // AND assert InsuranceVault SPL balance solvency!
    let ma_end = margin_a_acct.read_pod::<MarginAccount>();
    let mb_end = margin_b_acct.read_pod::<MarginAccount>();
    for m in [&ma_end, &mb_end] {
        for p in &m.perp_positions {
            if p.base_lots == 0 {
                assert_eq!(
                    p.quote_entry_micro_usdc, 0,
                    "P0-1: base_lots == 0 with non-zero quote_entry!"
                );
            }
        }
    }
    let ins_spl_end = read_token_balance(&vault_usdc_acct.as_account_info()).unwrap() as i128;
    let sum_neg =
        (-ma_end.usdc_balance_micro).max(0) as i128 + (-mb_end.usdc_balance_micro).max(0) as i128;
    let sum_pos = ma_end.usdc_balance_micro.max(0) as i128
        + mb_end.usdc_balance_micro.max(0) as i128
        + (ma_end.locked_order_usdc_micro as i128)
        + (mb_end.locked_order_usdc_micro as i128);
    let mlp_eq = mlp_vault_acct
        .read_pod::<LiquidityVault>()
        .total_equity_micro_usdc as i128;
    let tail_eq = tail_vault_acct
        .read_pod::<LiquidityVault>()
        .total_equity_micro_usdc as i128;
    let fee_and_lp_claims = (perp_mkt_acct
        .read_pod::<MarketState>()
        .protocol_fee_micro_usdc() as i128)
        + (bin_mkt_acct
            .read_pod::<MarketState>()
            .protocol_fee_micro_usdc() as i128)
        + (bin_mkt_acct
            .read_pod::<MarketState>()
            .amm_lp_fee_micro_usdc() as i128)
        + (dcr_mkt_acct
            .read_pod::<MarketState>()
            .protocol_fee_micro_usdc() as i128)
        + (bin_mkt_acct.read_pod::<MarketState>().amm_bled_usdc_micro as i128);
    assert!(
        ins_spl_end + sum_neg >= sum_pos + mlp_eq + tail_eq + fee_and_lp_claims,
        "P0-1 InsuranceVault SPL solvency failed: ins={} + neg={} < pos={} + mlp={} + tail={} + claims={}",
        ins_spl_end,
        sum_neg,
        sum_pos,
        mlp_eq,
        tail_eq,
        fee_and_lp_claims
    );
}

#[test]
fn adversarial_account_aliasing_discriminator_owner_signer_and_ed25519_rejections() {
    let admin_pk = [1u8; 32];
    let attacker_pk = [99u8; 32];
    let tee_keys = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];

    let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 10_000_000, 0);
    let non_signer = SvmTestAccount::new(admin_pk, [0u8; 32], false, true, 10_000_000, 0);
    let attacker = SvmTestAccount::new(attacker_pk, [0u8; 32], true, true, 10_000_000, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let (global_pk, global_bump) = derive_pda(&[meridian_core::SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (mkt7_pk, mkt7_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &7u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (slab7_pk, slab7_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &7u16.to_le_bytes()], &ID).unwrap();
    let (vault7_pk, vault7_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &7u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (margin_a_pk, margin_a_bump) = derive_pda(
        &[meridian_core::SEED_MARGIN, &admin_pk, &0u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (margin_b_pk, margin_b_bump) = derive_pda(
        &[meridian_core::SEED_MARGIN, &admin_pk, &1u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            meridian_core::SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();

    let global_acct =
        SvmTestAccount::new(global_pk, ID, false, true, 10_000_000, GLOBAL_CONFIG_SIZE);
    let mkt_acct = SvmTestAccount::new(mkt7_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let slab_acct =
        SvmTestAccount::new(slab7_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
    let vault_acct = SvmTestAccount::new_spl_token(vault7_pk, [4u8; 32], global_pk, 0, true);
    let margin_a = SvmTestAccount::new(
        margin_a_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let margin_b = SvmTestAccount::new(
        margin_b_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let mlp_acct = SvmTestAccount::new(mlp_pk, ID, false, true, 10_000_000, LIQUIDITY_VAULT_SIZE);

    {
        let g = global_acct.write_pod_mut::<GlobalConfig>();
        g.tee_enclave_signers = tee_keys;
    }

    let mut ix_buf = [0u8; 512];
    let mut init_g_buf = [0u8; 512];
    let n_init_g = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: [4u8; 32],
            jitosol_mint: [5u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: [7u8; 32],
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
        &mut init_g_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &init_g_buf[..n_init_g],
    )
    .unwrap();

    // Init DCR market with 92% YES VWAP consensus and 10,000 OI
    let spec_hash = [0xAA; 32];
    let n_init_m = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: 7,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 255,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            bump: mkt7_bump,
            vault_bump: vault7_bump,
            slab_bump: slab7_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 1_700_086_400,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 10_000_000_000,
            resolution_spec_hash: spec_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            slab_acct.as_account_info(),
            vault_acct.as_account_info(),
        ],
        &ix_buf[..n_init_m],
    )
    .unwrap();

    // 1. Invalid opcode & short payload rejections
    assert_eq!(
        process_instruction(&ID, &[], &[0xFF]).unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidOpcode as u32)
    );
    assert_eq!(
        process_instruction(&ID, &[], &[]).unwrap_err(),
        ProgramError::Custom(MeridianError::PayloadTooShort as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a.as_account_info()
            ],
            &[0x30, 1, 2]
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::PayloadTooShort as u32)
    );

    // 2. Wrong owner / discriminator / writable / signer / size rejections
    let bad_owner = SvmTestAccount::new(
        [40u8; 32],
        attacker_pk,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let bad_disc =
        SvmTestAccount::new([41u8; 32], ID, false, true, 10_000_000, MARGIN_ACCOUNT_SIZE);
    bad_disc.data_mut()[0..8].copy_from_slice(&0xDEAD_BEEF_CAFE_BABEu64.to_le_bytes());
    let bad_size = SvmTestAccount::new([42u8; 32], ID, false, true, 10_000_000, 64);
    let ro_margin = SvmTestAccount::new(
        [43u8; 32],
        ID,
        false,
        false,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    ro_margin.write_pod_mut::<MarginAccount>().owner = admin_pk;

    margin_a.write_pod_mut::<MarginAccount>().owner = admin_pk;
    margin_a.write_pod_mut::<MarginAccount>().bump = margin_a_bump;
    margin_a.write_pod_mut::<MarginAccount>().usdc_balance_micro = 50_000_000_000;
    margin_b.write_pod_mut::<MarginAccount>().owner = admin_pk;
    margin_b.write_pod_mut::<MarginAccount>().subaccount_id = 1;
    margin_b.write_pod_mut::<MarginAccount>().bump = margin_b_bump;
    margin_b.write_pod_mut::<MarginAccount>().usdc_balance_micro = 50_000_000_000;

    let n_pm = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 4_000,
            qty_lots: 10,
            client_id: 1,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                non_signer.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a.as_account_info()
            ],
            &ix_buf[..n_pm]
        )
        .unwrap_err(),
        ProgramError::MissingRequiredSignature
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                bad_owner.as_account_info()
            ],
            &ix_buf[..n_pm]
        )
        .unwrap_err(),
        ProgramError::IncorrectProgramId
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                bad_disc.as_account_info()
            ],
            &ix_buf[..n_pm]
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidDiscriminator as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                bad_size.as_account_info()
            ],
            &ix_buf[..n_pm]
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidAccountSize as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                ro_margin.as_account_info()
            ],
            &ix_buf[..n_pm]
        )
        .unwrap_err(),
        ProgramError::InvalidAccountData
    );

    // 3. Duplicate mutable account aliasing across 0x40 & 0x20 (`DuplicateAccountAlias = 6001`)
    let n_trade = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 5_000,
            max_lots: 10,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a.as_account_info(),
                margin_a.as_account_info()
            ],
            &ix_buf[..n_trade]
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DuplicateAccountAlias as u32)
    );
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a.as_account_info(),
                margin_b.as_account_info(),
                margin_b.as_account_info()
            ],
            &ix_buf[..n_trade]
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DuplicateAccountAlias as u32)
    );

    mlp_acct.write_pod_mut::<LiquidityVault>().vault_kind = VAULT_KIND_BACKSTOP_MLP;
    mlp_acct.write_pod_mut::<LiquidityVault>().bump = mlp_bump;
    let n_liq = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &LiquidateArgs {
            target_group: 0,
            max_lots: 10,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a.as_account_info(),
                margin_a.as_account_info(),
                mlp_acct.as_account_info()
            ],
            &ix_buf[..n_liq]
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::DuplicateAccountAlias as u32)
    );

    // 4. Tampered Ed25519 `instruction_index != 0xFFFF` & CircuitBreakerFrozen anomaly trigger (`Cond_B`)
    {
        let m = mkt_acct.write_pod_mut::<MarketState>();
        m.vwap_price_300s_bps = 9_000; // 90% YES consensus
        m.open_interest_lots = 5_000;
        m.oi_window_start_lots = 5_000;
    }
    let sysvar_ix_acct =
        SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 1024);
    let ev_hash = [0xCC; 32];
    let dcr_att = DcrAttestationMessage {
        domain: *DCR_DOMAIN_PREFIX,
        market_pubkey: mkt_acct.key(),
        resolution_spec_hash: spec_hash,
        evidence_hash: ev_hash,
        attestation_ts_s: 1_700_060_000,
        outcome_bps: 0, // 9000 bps divergence against 90% VWAP -> triggers `Cond_B` when only 3/5 sign!
    };
    let mut ed_buf = [0u8; 512];
    let bad_len = write_ed25519_ix_data(
        &[tee_keys[0], tee_keys[1], tee_keys[2]],
        &[[0xDDu8; 64]; 3],
        &dcr_att.encode(),
        0x0002, // Tampered != 0xFFFF!
        &mut ed_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..bad_len],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();
    let n_dcr = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SubmitDcrFastTrack,
        &DcrProposeArgs {
            outcome_bps: 0,
            ed25519_ix_idx: 0,
            evidence_hash: ev_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                margin_a.as_account_info(),
                vault_acct.as_account_info(),
                sysvar_ix_acct.as_account_info()
            ],
            &ix_buf[..n_dcr]
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
    );

    // Valid 0xFFFF indices with 3/5 TEE quorum against 90% VWAP MUST trigger `CircuitBreakerFrozen`!
    let ok_len = write_ed25519_ix_data(
        &[tee_keys[0], tee_keys[1], tee_keys[2]],
        &[[0xDDu8; 64]; 3],
        &dcr_att.encode(),
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ok_len],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            margin_a.as_account_info(),
            vault_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
        ],
        &ix_buf[..n_dcr],
    )
    .unwrap();
    assert_eq!(
        mkt_acct.read_pod::<MarketState>().dcr_state,
        DCR_STATE_CIRCUIT_BREAKER_FROZEN
    );
    assert_eq!(
        mkt_acct.read_pod::<MarketState>().market_status,
        MARKET_STATUS_FROZEN_DISPUTE
    );

    // 5. Security check: Re-initialization of GlobalConfig by attacker MUST be rejected!
    let reinit_res = process_instruction(
        &ID,
        &[
            attacker.as_account_info(),
            global_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &init_g_buf[..n_init_g],
    );
    // 6. Security check: Unauthorized caller MUST NOT finalize CircuitBreakerFrozen DCR dispute!
    let n_fin = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::FinalizeDcrResolution,
        &FinalizeDcrArgs {
            mode: 2,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let unauth_fin = process_instruction(
        &ID,
        &[
            attacker.as_account_info(),
            global_acct.as_account_info(),
            mkt_acct.as_account_info(),
            vault_acct.as_account_info(),
            margin_b.as_account_info(),
        ],
        &ix_buf[..n_fin],
    );
    assert!(
        reinit_res.is_err() && unauth_fin.is_err(),
        "CRITICAL security gaps: reinit_ok={}, unauth_fin_ok={}",
        reinit_res.is_ok(),
        unauth_fin.is_ok()
    );

    // 7. Security check (`[P0-5]` Host/FFI SPL OwnerMismatch): `attacker` MUST NOT debit `admin_acct`'s SPL USDC token account!
    let victim_usdc = SvmTestAccount::new_spl_token(
        [0x88; 32],
        [3u8; 32], // global.usdc_mint
        *admin_acct.as_account_info().key(),
        5_000_000_000_000,
        true,
    );
    let ins_spl = SvmTestAccount::new_spl_token(
        [6u8; 32], // global.insurance_vault
        [3u8; 32],
        *global_acct.as_account_info().key(),
        0,
        true,
    );
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let (atk_margin_pk, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            attacker.as_account_info().key(),
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let atk_margin = SvmTestAccount::new(
        atk_margin_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let n_steal = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 1_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let steal_res = process_instruction(
        &ID,
        &[
            attacker.as_account_info(),
            global_acct.as_account_info(),
            atk_margin.as_account_info(),
            victim_usdc.as_account_info(),
            ins_spl.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_steal],
    );
    assert!(
        steal_res.is_err(),
        "Host SPL token transfer MUST reject OwnerMismatch when attacker passes victim's token account!"
    );
}

#[cfg(feature = "mollusk-bench")]
#[test]
fn mollusk_bench_sbf_cu_ceiling_and_soft_float_elf_gate() {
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
    for sym in [
        b"__adddf3".as_slice(),
        b"__subdf3",
        b"__muldf3",
        b"__divdf3",
        b"__addsf3",
        b"__mulsf3",
        b"__floatdidf",
        b"__fixdfdi",
    ] {
        assert!(
            !elf_bytes.windows(sym.len()).any(|w| w == sym),
            "forbidden IEEE-754 soft-float intrinsic {:?} in {}",
            core::str::from_utf8(sym),
            so_path.display()
        );
    }

    let to_pk = |raw: [u8; 32]| SbfPubkey::new_from_array(raw);
    let prog_id = to_pk(ID);

    let mut mollusk = Mollusk::default();
    mollusk.add_program_with_loader_and_elf(
        &prog_id,
        &mollusk_svm::program::loader_keys::LOADER_V3,
        &elf_bytes,
    );
    mollusk_svm_programs_token::token::add_program(&mut mollusk);
    mollusk.sysvars.clock.unix_timestamp = 1_700_000_050;
    mollusk.sysvars.clock.slot = 100;

    let admin_raw = [1u8; 32];
    let trader_a_raw = [2u8; 32];
    let trader_b_raw = [3u8; 32];
    let trader_c_raw = [33u8; 32];
    let usdc_mint_raw = [4u8; 32];
    let jitosol_mint_raw = [5u8; 32];
    let jito_pool_raw = [6u8; 32];
    let ins_vault_raw = [17u8; 32];
    let admin_usdc_raw = [18u8; 32];
    let user_a_usdc_raw = [19u8; 32];
    let user_b_usdc_raw = [20u8; 32];
    let user_a_jito_raw = [21u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_keys = [
        [0xA1u8; 32],
        [0xA2u8; 32],
        [0xA3u8; 32],
        [0xA4u8; 32],
        [0xA5u8; 32],
    ];
    let council_member_raw = [0xC0u8; 32];
    let council_leaf_0 =
        sha256_bytes(&[b"MERIDIAN_COUNCIL_LEAF_V1", council_member_raw.as_slice()]);
    let council_sibling = [0x55u8; 32];
    let council_root = if council_leaf_0.as_slice() <= council_sibling.as_slice() {
        sha256_bytes(&[council_leaf_0.as_slice(), council_sibling.as_slice()])
    } else {
        sha256_bytes(&[council_sibling.as_slice(), council_leaf_0.as_slice()])
    };

    let (global_raw, global_bump) = derive_pda(&[meridian_core::SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (perp_mkt_raw, perp_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &0u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (perp_slab_raw, perp_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &0u16.to_le_bytes()], &ID).unwrap();
    let (perp_vault_raw, perp_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &0u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (bin_mkt_raw, bin_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &1u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (bin_slab_raw, bin_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &1u16.to_le_bytes()], &ID).unwrap();
    let (bin_vault_raw, bin_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &1u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (dcr_mkt_raw, dcr_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &2u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (dcr_slab_raw, dcr_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &2u16.to_le_bytes()], &ID).unwrap();
    let (dcr_vault_raw, dcr_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &2u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (margin_a_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_a_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_b_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_b_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_c_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_c_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_c1_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_c_raw,
            &1u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_a2_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_a_raw,
            &2u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_b2_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_b_raw,
            &2u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let attacker_raw = [99u8; 32];
    let user_c_usdc_raw = [22u8; 32];
    let (oob_mkt_raw, oob_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &3u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (oob_slab_raw, oob_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &3u16.to_le_bytes()], &ID).unwrap();
    let (oob_vault_raw, oob_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &3u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (frz_mkt_raw, frz_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &4u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (frz_slab_raw, frz_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &4u16.to_le_bytes()], &ID).unwrap();
    let (frz_vault_raw, frz_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &4u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (fb_mkt_raw, fb_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &5u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (fb_slab_raw, fb_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &5u16.to_le_bytes()], &ID).unwrap();
    let (fb_vault_raw, fb_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &5u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (g26_perp_mkt_raw, g26_perp_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &6u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (g26_perp_slab_raw, g26_perp_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &6u16.to_le_bytes()], &ID).unwrap();
    let (g26_perp_vault_raw, g26_perp_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &6u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (sol_vault_raw, _) = derive_pda(&[SEED_SOL_VAULT], &ID).unwrap();
    let (jitosol_vault_raw, _) = derive_pda(&[SEED_JITOSOL_VAULT], &ID).unwrap();
    let (lp_pos_raw, _) = derive_pda(
        &[meridian_core::SEED_LP_POS, &bin_mkt_raw, &trader_a_raw],
        &ID,
    )
    .unwrap();
    let (tail_raw, tail_bump) = derive_pda(
        &[
            meridian_core::SEED_VAULT_POOL,
            &[VAULT_KIND_JUNIOR_TAIL],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (mlp_raw, mlp_bump) = derive_pda(
        &[
            meridian_core::SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();

    let sys_id = solana_sdk_ids::system_program::id();
    let tok_id = mollusk_svm_programs_token::token::ID;
    let sysvar_owner = solana_sdk_ids::sysvar::id();

    let make_spl_token_acct = |mint: [u8; 32], owner: [u8; 32], amount: u64| -> Account {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&owner);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1; // AccountState::Initialized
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

    for raw in [
        admin_raw,
        trader_a_raw,
        trader_b_raw,
        trader_c_raw,
        council_member_raw,
        attacker_raw,
    ] {
        store.insert(
            to_pk(raw),
            Account {
                lamports: 150_000_000_000,
                data: vec![],
                owner: sys_id,
                executable: false,
                rent_epoch: 0,
            },
        );
    }
    store.insert(
        to_pk(sol_vault_raw),
        Account {
            lamports: 5_000_000,
            data: vec![],
            owner: sys_id,
            executable: false,
            rent_epoch: 0,
        },
    );

    store.insert(
        to_pk(global_raw),
        make_prog_acct(GLOBAL_CONFIG_SIZE, 10_000_000),
    );

    for (m_raw, s_raw, v_raw) in [
        (perp_mkt_raw, perp_slab_raw, perp_vault_raw),
        (bin_mkt_raw, bin_slab_raw, bin_vault_raw),
        (dcr_mkt_raw, dcr_slab_raw, dcr_vault_raw),
        (oob_mkt_raw, oob_slab_raw, oob_vault_raw),
        (frz_mkt_raw, frz_slab_raw, frz_vault_raw),
        (fb_mkt_raw, fb_slab_raw, fb_vault_raw),
        (g26_perp_mkt_raw, g26_perp_slab_raw, g26_perp_vault_raw),
    ] {
        store.insert(to_pk(m_raw), make_prog_acct(MARKET_STATE_SIZE, 15_000_000));
        store.insert(
            to_pk(s_raw),
            make_prog_acct(ORDERBOOK_SLAB_SIZE, 950_000_000),
        );
        store.insert(
            to_pk(v_raw),
            make_spl_token_acct(usdc_mint_raw, global_raw, 0),
        );
    }

    store.insert(
        to_pk(ins_vault_raw),
        make_spl_token_acct(usdc_mint_raw, global_raw, 0),
    );
    store.insert(
        to_pk(jitosol_vault_raw),
        make_spl_token_acct(jitosol_mint_raw, global_raw, 0),
    );
    store.insert(
        to_pk(admin_usdc_raw),
        make_spl_token_acct(usdc_mint_raw, admin_raw, 2_000_000_000_000),
    );
    store.insert(
        to_pk(user_a_usdc_raw),
        make_spl_token_acct(usdc_mint_raw, trader_a_raw, 100_000_000_000),
    );
    store.insert(
        to_pk(user_b_usdc_raw),
        make_spl_token_acct(usdc_mint_raw, trader_b_raw, 100_000_000_000),
    );
    store.insert(
        to_pk(user_a_jito_raw),
        make_spl_token_acct(jitosol_mint_raw, trader_a_raw, 10_000_000_000),
    );
    store.insert(
        to_pk(user_c_usdc_raw),
        make_spl_token_acct(usdc_mint_raw, trader_c_raw, 6_000_000_000),
    );
    store.insert(
        to_pk(margin_a_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(margin_b_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(margin_c_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(margin_c1_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(margin_a2_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(margin_b2_raw),
        make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
    );
    store.insert(
        to_pk(lp_pos_raw),
        make_prog_acct(LP_POSITION_SIZE, 5_000_000),
    );
    store.insert(
        to_pk(tail_raw),
        make_prog_acct(LIQUIDITY_VAULT_SIZE, 10_000_000),
    );
    store.insert(
        to_pk(mlp_raw),
        make_prog_acct(LIQUIDITY_VAULT_SIZE, 10_000_000),
    );

    let mut lazer_storage_data = vec![0u8; 381];
    lazer_storage_data[PYTH_LAZER_STORAGE_SIGNERS_OFFSET - 1] = 1;
    lazer_storage_data[PYTH_LAZER_STORAGE_SIGNERS_OFFSET..PYTH_LAZER_STORAGE_SIGNERS_OFFSET + 32]
        .copy_from_slice(&lazer_signer);
    lazer_storage_data
        [PYTH_LAZER_STORAGE_SIGNERS_OFFSET + 32..PYTH_LAZER_STORAGE_SIGNERS_OFFSET + 40]
        .copy_from_slice(&i64::MAX.to_le_bytes());
    store.insert(
        to_pk(PYTH_LAZER_STORAGE_ID),
        Account {
            lamports: 2_000_000,
            data: lazer_storage_data,
            owner: to_pk(PYTH_LAZER_PROGRAM_ID),
            executable: false,
            rent_epoch: 0,
        },
    );

    let mut jito_pool_data = vec![0u8; 300];
    jito_pool_data[258..266].copy_from_slice(&11_850_000_000_000u64.to_le_bytes());
    jito_pool_data[266..274].copy_from_slice(&10_000_000_000_000u64.to_le_bytes());
    store.insert(
        to_pk(jito_pool_raw),
        Account {
            lamports: 2_000_000,
            data: jito_pool_data,
            owner: sys_id,
            executable: false,
            rent_epoch: 0,
        },
    );

    let put_ix_sysvar = |store: &mut BTreeMap<SbfPubkey, Account>,
                         signers: &[[u8; 32]],
                         sigs: &[[u8; 64]],
                         msg: &[u8]| {
        let mut ed_buf = [0u8; 512];
        let ed_len =
            write_ed25519_ix_data(signers, sigs, msg, SELF_INSTRUCTION_INDEX, &mut ed_buf).unwrap();
        let mut sys_data = vec![0u8; 640];
        let used =
            write_single_sysvar_instructions(&ED25519_PROGRAM_ID, &ed_buf[..ed_len], &mut sys_data)
                .unwrap();
        sys_data.truncate(used);
        store.insert(
            to_pk(SYSVAR_INSTRUCTIONS_ID),
            Account {
                lamports: 1_000_000,
                data: sys_data,
                owner: sysvar_owner,
                executable: false,
                rent_epoch: 0,
            },
        );
    };

    let exec_ok = |mollusk: &Mollusk,
                   store: &mut BTreeMap<SbfPubkey, Account>,
                   label: &str,
                   metas: Vec<([u8; 32], bool, bool)>,
                   ix_bytes: &[u8]|
     -> u64 {
        let uses_ix_sysvar = metas
            .iter()
            .any(|(raw, _, _)| *raw == SYSVAR_INSTRUCTIONS_ID);
        let mut ix_metas = Vec::with_capacity(metas.len());
        let mut keyed_accts = Vec::with_capacity(metas.len() + 2);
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
        if uses_ix_sysvar {
            let noop_src_pk = to_pk([0xF1u8; 32]);
            let noop_dst_pk = to_pk([0xF2u8; 32]);
            let noop_ix = Instruction::new_with_bytes(
                to_pk(SYSTEM_PROGRAM_ID),
                &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                vec![
                    AccountMeta::new(noop_src_pk, true),
                    AccountMeta::new(noop_dst_pk, false),
                ],
            );
            keyed_accts.push((
                noop_src_pk,
                Account {
                    lamports: 1_000_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            ));
            keyed_accts.push((
                noop_dst_pk,
                Account {
                    lamports: 1_000_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            ));
            let res = mollusk.process_transaction_instructions(&[noop_ix, ix], &keyed_accts, None);
            assert!(
                res.program_result.is_ok(),
                "Mollusk SBF execution failed on {label}: {:?}",
                res.program_result
            );
            for (pk, acc) in res.resulting_accounts {
                if pk != noop_src_pk && pk != noop_dst_pk {
                    store.insert(pk, acc);
                }
            }
            res.compute_units_consumed.saturating_sub(150)
        } else {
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
        }
    };

    let exec_err = |mollusk: &Mollusk,
                    store: &BTreeMap<SbfPubkey, Account>,
                    label: &str,
                    metas: Vec<([u8; 32], bool, bool)>,
                    ix_bytes: &[u8]| {
        let uses_ix_sysvar = metas
            .iter()
            .any(|(raw, _, _)| *raw == SYSVAR_INSTRUCTIONS_ID);
        let mut ix_metas = Vec::with_capacity(metas.len());
        let mut keyed_accts = Vec::with_capacity(metas.len() + 2);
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
        let is_err = if uses_ix_sysvar {
            let noop_src_pk = to_pk([0xF1u8; 32]);
            let noop_dst_pk = to_pk([0xF2u8; 32]);
            let noop_ix = Instruction::new_with_bytes(
                to_pk(SYSTEM_PROGRAM_ID),
                &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                vec![
                    AccountMeta::new(noop_src_pk, true),
                    AccountMeta::new(noop_dst_pk, false),
                ],
            );
            keyed_accts.push((
                noop_src_pk,
                Account {
                    lamports: 1_000_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            ));
            keyed_accts.push((
                noop_dst_pk,
                Account {
                    lamports: 1_000_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            ));
            mollusk
                .process_transaction_instructions(&[noop_ix, ix], &keyed_accts, None)
                .program_result
                .is_err()
        } else {
            mollusk
                .process_instruction(&ix, &keyed_accts)
                .program_result
                .is_err()
        };
        assert!(
            is_err,
            "Mollusk SBF execution unexpectedly SUCCEEDED on {label}"
        );
    };

    let exec_err_custom = |mollusk: &Mollusk,
                           store: &BTreeMap<SbfPubkey, Account>,
                           label: &str,
                           metas: Vec<([u8; 32], bool, bool)>,
                           ix_bytes: &[u8],
                           expected_err: MeridianError| {
        let uses_ix_sysvar = metas
            .iter()
            .any(|(raw, _, _)| *raw == SYSVAR_INSTRUCTIONS_ID);
        let mut ix_metas = Vec::with_capacity(metas.len());
        let mut keyed_accts = Vec::with_capacity(metas.len() + 2);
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
        let (is_err, dbg_res) = if uses_ix_sysvar {
            let noop_src_pk = to_pk([0xF1u8; 32]);
            let noop_dst_pk = to_pk([0xF2u8; 32]);
            let noop_ix = Instruction::new_with_bytes(
                to_pk(SYSTEM_PROGRAM_ID),
                &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                vec![
                    AccountMeta::new(noop_src_pk, true),
                    AccountMeta::new(noop_dst_pk, false),
                ],
            );
            keyed_accts.push((
                noop_src_pk,
                Account {
                    lamports: 1_000_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            ));
            keyed_accts.push((
                noop_dst_pk,
                Account {
                    lamports: 1_000_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            ));
            let res = mollusk.process_transaction_instructions(&[noop_ix, ix], &keyed_accts, None);
            (
                res.program_result.is_err(),
                format!("{:?}", res.program_result),
            )
        } else {
            let res = mollusk.process_instruction(&ix, &keyed_accts);
            (
                res.program_result.is_err(),
                format!("{:?}", res.program_result),
            )
        };
        let expected_tag = format!("Custom({})", expected_err as u32);
        assert!(
            is_err && dbg_res.contains(&expected_tag),
            "Mollusk SBF execution expected {expected_tag} (0x{:X}) on {label}, got {dbg_res}",
            expected_err as u32
        );
    };

    let mut ix_buf = [0u8; 512];
    let mut cu_log: Vec<(u8, &'static str, u64)> = Vec::new();

    // 1. [0x00] InitGlobalConfig
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_raw,
            jitosol_mint: jitosol_mint_raw,
            jito_stake_pool: jito_pool_raw,
            insurance_vault: ins_vault_raw,
            pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
            dcr_council_merkle_root: council_root,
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
    for (i, tk) in tee_keys.iter().enumerate() {
        ix_buf[n + i * 32..n + (i + 1) * 32].copy_from_slice(tk);
    }
    let cu_00 = exec_ok(
        &mollusk,
        &mut store,
        "0x00 InitGlobalConfig",
        vec![
            (admin_raw, true, true),
            (global_raw, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n + 160],
    );
    cu_log.push((0x00, "InitGlobalConfig", cu_00));

    // 1b. [0x05] InitOrFundLiquidityVault (`JuniorTailVault` + `BackstopMlpVault`, `[P0-6]`)
    let mut cu_05 = 0u64;
    for (vk, vb, v_raw, single_cap, grp_cap, util_cap) in [
        (
            VAULT_KIND_JUNIOR_TAIL,
            tail_bump,
            tail_raw,
            300u16,
            900u16,
            8_000u16,
        ),
        (
            VAULT_KIND_BACKSTOP_MLP,
            mlp_bump,
            mlp_raw,
            200u16,
            600u16,
            9_500u16,
        ),
    ] {
        let n_v = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitOrFundLiquidityVault,
            &InitOrFundVaultArgs {
                vault_kind: vk,
                bump: vb,
                market_id: 0,
                max_single_market_cap_bps: single_cap,
                max_group_cap_bps: grp_cap,
                max_utilization_bps: util_cap,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 500_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        cu_05 = exec_ok(
            &mollusk,
            &mut store,
            "0x05 InitOrFundLiquidityVault",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (v_raw, false, true),
                (admin_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_v],
        );
    }
    cu_log.push((0x05, "InitOrFundLiquidityVault", cu_05));

    // 2. [0x01] InitMarketAndSlab (O(1) Perp + Parametric Binary pm-AMM w/ SPL seed + DCR)
    let spec_hash = [0x99u8; 32];
    let mut cu_01_perp = 0u64;
    let mut cu_01_bin = 0u64;
    for (mkt_id, kind, res_kind, l_init, m_raw, s_raw, v_raw, mb, vb, sb) in [
        (
            0u16,
            INSTRUMENT_LINEAR_PERP,
            RESOLUTION_PERPETUAL,
            0u64,
            perp_mkt_raw,
            perp_slab_raw,
            perp_vault_raw,
            perp_mkt_bump,
            perp_vault_bump,
            perp_slab_bump,
        ),
        (
            1u16,
            INSTRUMENT_BINARY_OUTCOME,
            RESOLUTION_PARAMETRIC_PYTH,
            1_000u64,
            bin_mkt_raw,
            bin_slab_raw,
            bin_vault_raw,
            bin_mkt_bump,
            bin_vault_bump,
            bin_slab_bump,
        ),
        (
            2u16,
            INSTRUMENT_BINARY_OUTCOME,
            RESOLUTION_NON_PARAMETRIC_DCR,
            0u64,
            dcr_mkt_raw,
            dcr_slab_raw,
            dcr_vault_raw,
            dcr_mkt_bump,
            dcr_vault_bump,
            dcr_slab_bump,
        ),
    ] {
        let mut init_args = InitMarketArgs {
            market_id: mkt_id,
            instrument_kind: kind,
            risk_group_id: if res_kind == RESOLUTION_NON_PARAMETRIC_DCR {
                255
            } else {
                0
            },
            resolution_kind: res_kind,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: mb,
            vault_bump: vb,
            slab_bump: sb,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: -1,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: if kind == INSTRUMENT_LINEAR_PERP {
                200
            } else {
                5_000
            },
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: if kind == INSTRUMENT_LINEAR_PERP {
                0
            } else {
                1_700_086_400
            },
            parametric_strike_micro_usdc: 250_000_000,
            amm_initial_l_lots: l_init,
            init_d_eff_micro_usdc: 50_000_000_000,
            resolution_spec_hash: spec_hash,
        };
        if mkt_id == 0 {
            init_args._pad0 = [0x10, 0x27, 0x00]; // $0.01 = 10_000 micro-USDC sub-cent perp ticks!
        }
        let n = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &init_args,
            &mut ix_buf,
        )
        .unwrap();
        let mut metas = vec![
            (admin_raw, true, true),
            (global_raw, false, true),
            (m_raw, false, true),
            (s_raw, false, true),
            (v_raw, false, true),
        ];
        if l_init > 0 {
            metas.push((admin_usdc_raw, false, true));
            metas.push((ins_vault_raw, false, true));
            metas.push((SPL_TOKEN_PROGRAM_ID, false, false));
        }
        let cu = exec_ok(
            &mollusk,
            &mut store,
            "0x01 InitMarketAndSlab",
            metas,
            &ix_buf[..n],
        );
        if mkt_id == 0 {
            cu_01_perp = cu;
        } else if mkt_id == 1 {
            cu_01_bin = cu;
        }
    }
    cu_log.push((0x01, "InitMarketAndSlab(Perp O(1))", cu_01_perp));
    let _ = cu_01_bin;

    // 3. [0x42] DepositOrWithdrawMargin (SPL USDC + SystemProgram SOL + SPL JitoSOL CPIs on SBF!)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 40_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_42 = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(A)",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (margin_a_raw, false, true),
            (user_a_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n],
    );
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(B)",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, true),
            (margin_b_raw, false, true),
            (user_b_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x42, "DepositOrWithdrawMargin", cu_42));

    // Real SBF `SystemProgram::Transfer` CPI for `ASSET_SOL` deposit & signed PDA withdrawal (`[P0-5]`)!
    let n_sol_dep = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_SOL,
            amount: 2_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(SOL Deposit SBF CPI)",
        vec![
            (trader_a_raw, true, true),
            (global_raw, false, true),
            (margin_a_raw, false, true),
            (trader_a_raw, true, true),
            (sol_vault_raw, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_sol_dep],
    );
    let n_sol_wd = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_SOL,
            amount: 1_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(SOL Withdraw SBF CPI)",
        vec![
            (trader_a_raw, true, true),
            (global_raw, false, true),
            (margin_a_raw, false, true),
            (trader_a_raw, true, true),
            (sol_vault_raw, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_sol_wd],
    );
    assert_eq!(
        store[&to_pk(sol_vault_raw)].lamports,
        1_005_000_000,
        "SBF SystemProgram SOL vault lamports mismatch"
    );

    // Real SBF `token.so` CPI for `ASSET_JITOSOL` deposit & withdrawal (`[P0-5]`)!
    let n_jito_dep = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_JITOSOL,
            amount: 1_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(JitoSOL Deposit SBF CPI)",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (margin_a_raw, false, true),
            (user_a_jito_raw, false, true),
            (jitosol_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_jito_dep],
    );
    let n_jito_wd = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_JITOSOL,
            amount: 500_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(JitoSOL Withdraw SBF CPI)",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (margin_a_raw, false, true),
            (user_a_jito_raw, false, true),
            (jitosol_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_jito_wd],
    );
    let jito_vault_bal = u64::from_le_bytes(
        store[&to_pk(jitosol_vault_raw)].data[64..72]
            .try_into()
            .unwrap(),
    );
    assert_eq!(
        jito_vault_bal, 500_000_000,
        "SBF JitoSOL vault balance mismatch"
    );

    // Verify `ins_vault` holds $1,000,000 (2x 0x05 vaults) + initial pm-AMM seed + $80,000 trader deposits!
    let seed_pairs = {
        let bm: &MarketState = bytemuck::from_bytes(&store[&to_pk(bin_mkt_raw)].data);
        bm.vault_minted_pairs_lots * 1_000_000
    };
    let ins_bal = u64::from_le_bytes(
        store[&to_pk(ins_vault_raw)].data[64..72]
            .try_into()
            .unwrap(),
    );
    assert_eq!(
        ins_bal,
        1_080_000_000_000 + seed_pairs,
        "real SBF token.so CPI InsuranceVault balance mismatch"
    );

    // 4. [0x02] SyncPythLazerAndJito
    mollusk.sysvars.clock.unix_timestamp = 1_700_000_100;
    let lazer_msg = build_lazer_message(1_700_000_100_000_000, 6, 206_000_000, 10);
    put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_msg);
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &SyncLazerArgs {
            feed_count: 1,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_02 = exec_ok(
        &mollusk,
        &mut store,
        "0x02 SyncPythLazerAndJito",
        vec![
            (admin_raw, true, false),
            (global_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x02, "SyncPythLazerAndJito", cu_02));

    // 5. [0x30] PlaceMakerOrder
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 1,
            price_bps: 4_000,
            qty_lots: 100,
            client_id: 101,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_30 = exec_ok(
        &mollusk,
        &mut store,
        "0x30 PlaceMakerOrder",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x30, "PlaceMakerOrder", cu_30));

    // 6. [0x12] ReduceOrderQty
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ReduceOrderQty,
        &ReduceOrderArgs {
            order_slot_idx: 0,
            new_qty_lots: 60,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_12 = exec_ok(
        &mollusk,
        &mut store,
        "0x12 ReduceOrderQty",
        vec![
            (trader_a_raw, true, false),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x12, "ReduceOrderQty", cu_12));

    // 7. [0x40] ExecuteHybridTrade (Taker B sweeps CLOB Maker A + pm-AMM!)
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 6_200,
            max_lots: 80,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_40 = exec_ok(
        &mollusk,
        &mut store,
        "0x40 ExecuteHybridTrade",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, true),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_b_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x40, "ExecuteHybridTrade", cu_40));

    // 8. [0x41] BatchUpdateMarket + [0x11] CancelUpToTick + [0x10] CancelOrder
    let batch_ix = pack_batch_update(
        &[],
        &[PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 3_500,
            qty_lots: 10,
            client_id: 201,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        }],
        &[],
    );
    let cu_41 = exec_ok(
        &mollusk,
        &mut store,
        "0x41 BatchUpdateMarket",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &batch_ix,
    );
    cu_log.push((0x41, "BatchUpdateMarket", cu_41));

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CancelUpToTick,
        &CancelUpToArgs {
            is_bid: 1,
            limit_tick_bps: 3_000,
            max_cancels: 4,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_11 = exec_ok(
        &mollusk,
        &mut store,
        "0x11 CancelUpToTick",
        vec![
            (trader_a_raw, true, false),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x11, "CancelUpToTick", cu_11));

    let n_post202 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 3_200,
            qty_lots: 15,
            client_id: 202,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x30 PlaceMakerOrder(202)",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n_post202],
    );
    let slot_202 = {
        let slab_ref: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(bin_slab_raw)].data);
        slab_ref
            .orders
            .iter()
            .position(|s| s.client_order_id == 202)
            .expect("order 202 resting") as u16
    };
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CancelOrder,
        &CancelOrderArgs {
            order_slot_idx: slot_202,
            order_id: 202,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_10 = exec_ok(
        &mollusk,
        &mut store,
        "0x10 CancelOrder",
        vec![
            (trader_a_raw, true, false),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x10, "CancelOrder", cu_10));

    // 9. [0x31] ProvidePmAmmLiquidity
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ProvidePmAmmLiquidity,
        &PmAmmLpArgs {
            is_deposit: 1,
            share_amount: 100,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_31 = exec_ok(
        &mollusk,
        &mut store,
        "0x31 ProvidePmAmmLiquidity",
        vec![
            (trader_a_raw, true, false),
            (bin_mkt_raw, false, true),
            (margin_a_raw, false, true),
            (lp_pos_raw, false, true),
            (global_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x31, "ProvidePmAmmLiquidity", cu_31));

    // 10. [0x32] OpenTranchedCollar
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::OpenTranchedCollar,
        &TranchedCollarArgs {
            lots: 40,
            floor_bps: 4_000,
            limit_price_bps: 6_500,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_32 = exec_ok(
        &mollusk,
        &mut store,
        "0x32 OpenTranchedCollar",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, true),
            (bin_mkt_raw, false, true),
            (bin_slab_raw, false, true),
            (margin_b_raw, false, true),
            (tail_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x32, "OpenTranchedCollar", cu_32));

    // 11. [0x20] LiquidatePartialSpan
    {
        let mb_acc = store.get_mut(&to_pk(margin_b_raw)).unwrap();
        let mb: &mut MarginAccount = bytemuck::from_bytes_mut(&mut mb_acc.data);
        mb.usdc_balance_micro = 300_000_000;
        mb.perp_positions[0].is_active = 1;
        mb.perp_positions[0].market_id = 0;
        mb.perp_positions[0].risk_group_id = 0;
        mb.perp_positions[0].base_lots = 100;
        mb.perp_positions[0].quote_entry_micro_usdc = -20_600_000_000;
        mb.perp_positions[0].cached_mark_price_q64 =
            meridian_core::AlignedI128::from_i128(206_000_000i128 << 64);
        mb.active_perp_mask |= 1;
    }
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &LiquidateArgs {
            target_group: 0,
            max_lots: 100,
        },
        &mut ix_buf,
    )
    .unwrap();
    let cu_20 = exec_ok(
        &mollusk,
        &mut store,
        "0x20 LiquidatePartialSpan",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
            (margin_b_raw, false, true),
            (margin_a_raw, false, true),
            (mlp_raw, false, true),
            (bin_mkt_raw, false, false),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x20, "LiquidatePartialSpan", cu_20));

    // Top up Trader B before posting 200-lot MM depth (`[R3-P1-4]` Anti-JELLY convex IM) & DCR Challenge
    let n_topup = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 40_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(TopupB)",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, true),
            (margin_b_raw, false, true),
            (user_b_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_topup],
    );

    // Post 200-lot resting MM ask on `perp_slab` (@ $207.00, within 200 bps of current $206 mark)
    // BEFORE the 25h clock jump so `[P1-2]` live slab depth keeps `D_eff(t)` >= $41k across both
    // `1_700_090_010` ($206 fresh sync) and `1_700_090_020` ($175 sync) without crossing $175 bids!
    {
        let depth_tick = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(perp_slab_raw)].data);
            ((207_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(100, 9_900) as u16
        };
        let n_mm_depth = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: depth_tick,
                qty_lots: 200,
                client_id: 700,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x30 Post MM Depth(200 SOL-PERP Ask @ $207)",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, false),
                (perp_mkt_raw, false, true),
                (perp_slab_raw, false, true),
                (margin_b_raw, false, true),
                (bin_mkt_raw, false, false),
            ],
            &ix_buf[..n_mm_depth],
        );
    }

    // 12. [0x21, 0x22, 0x23] 4-Tier DCR Lifecycle
    mollusk.sysvars.clock.unix_timestamp = 1_700_060_000;
    let ev_hash = [0xABu8; 32];
    let dcr_att = DcrAttestationMessage {
        domain: *DCR_DOMAIN_PREFIX,
        market_pubkey: dcr_mkt_raw,
        resolution_spec_hash: spec_hash,
        evidence_hash: ev_hash,
        attestation_ts_s: 1_700_060_000,
        outcome_bps: 10_000,
    };
    put_ix_sysvar(
        &mut store,
        &[tee_keys[0], tee_keys[1], tee_keys[2]],
        &[[0xDDu8; 64]; 3],
        &dcr_att.encode(),
    );
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SubmitDcrFastTrack,
        &DcrProposeArgs {
            outcome_bps: 10_000,
            ed25519_ix_idx: 0,
            evidence_hash: ev_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    // `[R4-P1-1]`: `margin_a` holds SOL + Perp while `perp_mkt` is `59,900s > 300s` stale -> MUST reject `0x1775`!
    exec_err_custom(
        &mollusk,
        &store,
        "[R4-P1-1] 0x21 Margin-bond DCR propose by SOL/Perp holder under stale oracle",
        vec![
            (trader_a_raw, true, true),
            (global_raw, false, false),
            (dcr_mkt_raw, false, true),
            (margin_a_raw, false, true),
            (dcr_vault_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (bin_mkt_raw, false, false),
            (perp_mkt_raw, false, false),
        ],
        &ix_buf[..n],
        MeridianError::OracleStaleOrInvalid,
    );
    // Sync `perp_mkt` + `global.last_sol_sync_ts_s` at `1_700_060_000` ($206.00) so `0x21`/`0x22` succeed
    // (still `30,010s > 300s` stale later at `1_700_090_010` for the `[R3-P1-2]` checks!).
    {
        let lazer_206_dcr = build_lazer_message(1_700_060_000_000_000, 6, 206_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_206_dcr);
        let mut s_buf = [0u8; 16];
        let n_s = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::SyncPythLazerAndJito,
            &SyncLazerArgs {
                feed_count: 1,
                ed25519_ix_idx: 0,
            },
            &mut s_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x02 SyncPythLazer($206 @ 1_700_060_000 before DCR 0x21/0x22)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (perp_mkt_raw, false, true),
                (perp_slab_raw, false, true),
            ],
            &s_buf[..n_s],
        );
    }
    put_ix_sysvar(
        &mut store,
        &[tee_keys[0], tee_keys[1], tee_keys[2]],
        &[[0xDDu8; 64]; 3],
        &dcr_att.encode(),
    );
    let cu_21 = exec_ok(
        &mollusk,
        &mut store,
        "0x21 SubmitDcrFastTrack",
        vec![
            (trader_a_raw, true, true),
            (global_raw, false, true),
            (dcr_mkt_raw, false, true),
            (margin_a_raw, false, true),
            (dcr_vault_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (bin_mkt_raw, false, false),
            (perp_mkt_raw, false, false),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x21, "SubmitDcrFastTrack", cu_21));

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ChallengeDcrProposal,
        &DcrChallengeArgs {
            counter_outcome_bps: 5_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    // `[P1-3]` Cross-custody DCR bond attack: `0x21` locked bond in `MarginAccount`, so attempting
    // `0x22` via SPL token accounts (`user_b_usdc_raw`) MUST revert on SBF!
    exec_err(
        &mollusk,
        &store,
        "[P1-3] Cross-custody DCR 0x22 SPL after Margin 0x21",
        vec![
            (trader_b_raw, true, true),
            (global_raw, false, false),
            (dcr_mkt_raw, false, true),
            (user_b_usdc_raw, false, true),
            (dcr_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n],
    );
    let cu_22 = exec_ok(
        &mollusk,
        &mut store,
        "0x22 ChallengeDcrProposal",
        vec![
            (trader_b_raw, true, true),
            (global_raw, false, true),
            (dcr_mkt_raw, false, true),
            (margin_b_raw, false, true),
            (dcr_vault_raw, false, true),
            (bin_mkt_raw, false, false),
            (perp_mkt_raw, false, false),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x22, "ChallengeDcrProposal", cu_22));

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::FinalizeDcrResolution,
        &FinalizeDcrArgs {
            mode: 2,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n] = 1;
    ix_buf[n + 1..n + 33].copy_from_slice(&council_sibling);
    // `[P1-3]` Cross-custody DCR finalization attack: attempting `0x23` via SPL token accounts
    // when `bond_in_margin == BOND_CUSTODY_MARGIN` MUST revert on SBF!
    exec_err(
        &mollusk,
        &store,
        "[P1-3] Cross-custody DCR 0x23 SPL after Margin 0x21/0x22",
        vec![
            (council_member_raw, true, false),
            (global_raw, false, false),
            (dcr_mkt_raw, false, true),
            (dcr_vault_raw, false, true),
            (user_b_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n + 33],
    );
    let cu_23 = exec_ok(
        &mollusk,
        &mut store,
        "0x23 FinalizeDcrResolution",
        vec![
            (council_member_raw, true, false),
            (global_raw, false, true),
            (dcr_mkt_raw, false, true),
            (dcr_vault_raw, false, true),
            (margin_b_raw, false, true),
        ],
        &ix_buf[..n + 33],
    );
    cu_log.push((0x23, "FinalizeDcrResolution", cu_23));

    // 13. [0x03] SettleParametricMarket (including real SBF Clock sysvar staleness check!) & [0x43] RedeemResolvedOutcome
    let exp_lazer_msg = build_lazer_message(1_700_090_000_000_000, 6, 260_000_000, 10);
    put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &exp_lazer_msg);
    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SettleParametricMarket,
        &SettleParametricArgs { ed25519_ix_idx: 0 },
        &mut ix_buf,
    )
    .unwrap();

    // Negative check on real SBF Clock sysvar: `clock = 1_700_060_000` vs `lazer = 1_700_090_000` (>300s skew) MUST fail 6005!
    exec_err_custom(
        &mollusk,
        &store,
        "SBF Clock sysvar staleness check must reject >300s skew on 0x03",
        vec![
            (admin_raw, true, false),
            (global_raw, false, false),
            (bin_mkt_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
        ],
        &ix_buf[..n],
        MeridianError::OracleStaleOrInvalid,
    );

    mollusk.sysvars.clock.unix_timestamp = 1_700_090_010;
    let cu_03 = exec_ok(
        &mollusk,
        &mut store,
        "0x03 SettleParametricMarket",
        vec![
            (admin_raw, true, false),
            (global_raw, false, false),
            (bin_mkt_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x03, "SettleParametricMarket", cu_03));

    let n = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::RedeemResolvedOutcome,
        &RedeemArgs { market_id: 1 },
        &mut ix_buf,
    )
    .unwrap();
    let cu_43 = exec_ok(
        &mollusk,
        &mut store,
        "0x43 RedeemResolvedOutcome (Permissionless Keeper `[P1-1]`)",
        vec![
            (admin_raw, true, false), // Third-party keeper redeems Trader B's outcome + releases TailVault lock!
            (bin_mkt_raw, false, true),
            (margin_b_raw, false, true),
            (tail_raw, false, true),
        ],
        &ix_buf[..n],
    );
    cu_log.push((0x43, "RedeemResolvedOutcome", cu_43));

    // Verify full `0x01 -> 0x43 -> 0x42` SPL `token.so` withdrawal of redeemed winnings (`[P0-6]`)!
    // `[R3-P1-2]` SBF Stale-Oracle Gate: `clock = 1_700_090_010`, while `perp_mkt` was last synced
    // at `1_700_000_100` (`89,910s > 300s`). Both `0x42` withdraw and `0x20` liquidate MUST reject!
    let user_b_before_wd = u64::from_le_bytes(
        store[&to_pk(user_b_usdc_raw)].data[64..72]
            .try_into()
            .unwrap(),
    );
    let mut wd_b_buf = [0u8; 64];
    let n_wd_b = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 5_000_000_000,
        },
        &mut wd_b_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[R3-P1-2] 0x42 Withdraw MUST reject stale Perp oracle on SBF (>300s)",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, false),
            (margin_b_raw, false, true),
            (user_b_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (perp_mkt_raw, false, false),
        ],
        &wd_b_buf[..n_wd_b],
    );
    let n_liq_stale = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &LiquidateArgs {
            target_group: 0,
            max_lots: 10,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[R3-P1-2] 0x20 Liquidate MUST reject stale Perp/SOL oracle on SBF (>300s)",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
            (margin_a_raw, false, true),
            (margin_b_raw, false, true),
            (mlp_raw, false, true),
        ],
        &ix_buf[..n_liq_stale],
    );
    // Refresh `perp_mkt` + `global.last_sol_sync_ts_s` at `1_700_090_010` ($206.00) so `0x42` & `0x30` pass!
    let lazer_206_fresh = build_lazer_message(1_700_090_010_000_000, 6, 206_000_000, 10);
    put_ix_sysvar(
        &mut store,
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &lazer_206_fresh,
    );
    let n_sync_fresh = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &SyncLazerArgs {
            feed_count: 1,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x02 SyncPythLazer($206 Fresh @ 1_700_090_010)",
        vec![
            (admin_raw, true, false),
            (global_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
        ],
        &ix_buf[..n_sync_fresh],
    );
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 DepositOrWithdrawMargin(Withdraw Redeemed Winnings SBF)",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, true),
            (margin_b_raw, false, true),
            (user_b_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
            (perp_mkt_raw, false, false),
        ],
        &wd_b_buf[..n_wd_b],
    );
    let user_b_after_wd = u64::from_le_bytes(
        store[&to_pk(user_b_usdc_raw)].data[64..72]
            .try_into()
            .unwrap(),
    );
    assert_eq!(user_b_after_wd - user_b_before_wd, 5_000_000_000);

    // =========================================================================
    // GATE 2.5 ADVERSARIAL EXPLOIT REGRESSIONS ON REAL SBF `meridian_program.so`
    // =========================================================================
    // Init Market #3 (`SOL >= $200` out-of-band parametric binary) with SPL seed funding
    let n_oob = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitMarketAndSlab,
        &InitMarketArgs {
            market_id: 3,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: oob_mkt_bump,
            vault_bump: oob_vault_bump,
            slab_bump: oob_slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: -1,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 1_700_200_000,
            parametric_strike_micro_usdc: 200_000_000, // $200 strike!
            amm_initial_l_lots: 2_000,
            init_d_eff_micro_usdc: 50_000_000_000,
            resolution_spec_hash: spec_hash,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x01 InitMarketAndSlab(OOB $200)",
        vec![
            (admin_raw, true, true),
            (global_raw, false, true),
            (oob_mkt_raw, false, true),
            (oob_slab_raw, false, true),
            (oob_vault_raw, false, true),
            (admin_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_oob],
    );

    // Sync SOL to $175.00 (`10%` init band = `[$157.50, $192.50]` -> `$200` strike is OUT-OF-BAND!)
    mollusk.sysvars.clock.unix_timestamp = 1_700_090_020;
    let lazer_175 = build_lazer_message(1_700_090_020_000_000, 6, 175_000_000, 10);
    put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_175);
    let n_sync = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &SyncLazerArgs {
            feed_count: 1,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x02 SyncPythLazer($175)",
        vec![
            (admin_raw, true, false),
            (global_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
        ],
        &ix_buf[..n_sync],
    );

    // [P0-1] SBF `u64 as i64` sign-wrap attempts (`10^17` & `u64::MAX`) MUST revert across 0x30/0x31/0x32/0x40/0x42!
    let huge_lots: u64 = 100_000_000_000_000_000;
    let n_wrap_30 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 5_000,
            qty_lots: huge_lots,
            client_id: 999,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[P0-1] 0x30 10^17 sign-wrap",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (oob_mkt_raw, false, true),
            (oob_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n_wrap_30],
    );
    let n_wrap_31 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ProvidePmAmmLiquidity,
        &PmAmmLpArgs {
            is_deposit: 1,
            share_amount: u64::MAX,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[P0-1] 0x31 u64::MAX sign-wrap",
        vec![
            (trader_a_raw, true, false),
            (oob_mkt_raw, false, true),
            (margin_a_raw, false, true),
            (lp_pos_raw, false, true),
        ],
        &ix_buf[..n_wrap_31],
    );
    let n_wrap_32 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::OpenTranchedCollar,
        &TranchedCollarArgs {
            lots: huge_lots,
            floor_bps: 4_000,
            limit_price_bps: 6_500,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[P0-1] 0x32 10^17 sign-wrap",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (oob_mkt_raw, false, true),
            (oob_slab_raw, false, true),
            (margin_a_raw, false, true),
            (tail_raw, false, true),
        ],
        &ix_buf[..n_wrap_32],
    );
    let n_wrap_40 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 9_000,
            max_lots: huge_lots,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[P0-1] 0x40 10^17 sign-wrap",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (oob_mkt_raw, false, true),
            (oob_slab_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n_wrap_40],
    );
    let n_wrap_42 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: u64::MAX,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[P0-1] 0x42 u64::MAX sign-wrap",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (margin_a_raw, false, true),
            (user_a_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_wrap_42],
    );

    // [P0-2] Out-of-band `$200` strike at `$175` SOL grants `$0` excess margin toward `SOL-PERP`!
    let n_dep_c = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 600_000_000, // $600 USDC (`950` NO shares cost ~$536.36 -> $63.64 cash left)
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 Deposit(TraderC $600)",
        vec![
            (trader_c_raw, true, false),
            (global_raw, false, true),
            (margin_c_raw, false, true),
            (user_c_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dep_c],
    );
    // Trader A posts 950 YES Bid (`price_bps = 4200` -> synthetic NO Ask @ 5800 bps = $551 cost) on Market #3
    let n_post_a_oob = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 4_200,
            qty_lots: 950,
            client_id: 701,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x30 Post YES Bid OOB",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (oob_mkt_raw, false, true),
            (oob_slab_raw, false, true),
            (margin_a_raw, false, true),
            (bin_mkt_raw, false, false),
            (perp_mkt_raw, false, false),
        ],
        &ix_buf[..n_post_a_oob],
    );
    let n_buy_no_c = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 1,
            limit_price_bps: 6_000,
            max_lots: 950,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x40 Buy 950 NO on $200 OOB",
        vec![
            (trader_c_raw, true, false),
            (global_raw, false, true),
            (oob_mkt_raw, false, true),
            (oob_slab_raw, false, true),
            (margin_c_raw, false, true),
            (margin_a_raw, false, true),
        ],
        &ix_buf[..n_buy_no_c],
    );
    // Trader C now has ~$63.64 cash + 950 NO shares ($551 mark, +$399 phantom gain if unpatched).
    // Attempting a 25-lot ($4,375 notional, $437.50 init req) SOL-PERP order would have passed
    // under phantom-gain credit ($63.64 + $399 = $462.64 > $437.50), and MUST fail on SBF (`[P0-2]`)!
    let n_perp_unbacked = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 5_000,
            qty_lots: 25,
            client_id: 702,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[P0-2] Out-of-band $200 strike $0 excess margin on SOL-PERP",
        vec![
            (trader_c_raw, true, false),
            (global_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
            (margin_c_raw, false, true),
            (oob_mkt_raw, false, false),
        ],
        &ix_buf[..n_perp_unbacked],
    );

    // [P0-3] `100 SOL + $0 USDC` trader (`margin_c1_raw`) liquidated on `SOL-PERP` has SOL seized & `$0` BackstopMlpVault drain!
    let n_dep_c1_sol = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_SOL,
            amount: 100_000_000_000, // 100 SOL, $0 USDC!
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n_dep_c1_sol..n_dep_c1_sol + 2].copy_from_slice(&1u16.to_le_bytes()); // subaccount_id = 1
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 Deposit(TraderC1 100 SOL SBF CPI)",
        vec![
            (trader_c_raw, true, true),
            (global_raw, false, true),
            (margin_c1_raw, false, true),
            (trader_c_raw, true, true),
            (sol_vault_raw, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dep_c1_sol + 2],
    );
    let perp_mid_tick = {
        let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(perp_slab_raw)].data);
        ((175_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
            - ps.header.base_global_tick)
            .clamp(100, 9_900) as u16
    };
    let n_bid_perp_c1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: perp_mid_tick, // $175.00 perp tick (`$0` maker fee -> works with $0 USDC + 100 SOL!)
            qty_lots: 100,
            client_id: 703,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x30 TraderC1 Posts 100 SOL-PERP Bid w/ 100 SOL + $0 USDC",
        vec![
            (trader_c_raw, true, false),
            (global_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
            (margin_c1_raw, false, true),
        ],
        &ix_buf[..n_bid_perp_c1],
    );
    let n_sell_perp_a = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 0,
            is_no: 0,
            limit_price_bps: perp_mid_tick - 50,
            max_lots: 100,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x40 TraderA Sells 100 SOL-PERP into TraderC1 (100 SOL + $0 USDC)",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
            (margin_a_raw, false, true),
            (margin_c1_raw, false, true),
            (oob_mkt_raw, false, false),
            (bin_mkt_raw, false, false),
        ],
        &ix_buf[..n_sell_perp_a],
    );
    // Crash SOL from $175 -> $90 (`100 SOL` maint = $8,291.70 < $8,500 Perp loss -> underwater,
    // while `100 SOL` conservative mark = $8,964 > $8,545 total loss+fee -> 100% covered by SOL seizure!)
    mollusk.sysvars.clock.unix_timestamp = 1_700_090_040;
    let lazer_90 = build_lazer_message(1_700_090_040_000_000, 6, 90_000_000, 10);
    put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_90);
    let n_sync_90 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &SyncLazerArgs {
            feed_count: 1,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x02 SyncPythLazer($90 Crash)",
        vec![
            (admin_raw, true, false),
            (global_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
        ],
        &ix_buf[..n_sync_90],
    );
    let mlp_eq_before = {
        let mv: &LiquidityVault = bytemuck::from_bytes(&store[&to_pk(mlp_raw)].data);
        mv.total_equity_micro_usdc
    };
    let liq_sol_before = {
        let ma: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_a_raw)].data);
        ma.sol_lamports
    };
    let n_liq_c1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &LiquidateArgs {
            target_group: 0,
            max_lots: 100,
        },
        &mut ix_buf,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "[P0-3] 0x20 Liquidate 100 SOL + $0 USDC Trader on SBF",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
            (margin_c1_raw, false, true),
            (margin_a_raw, false, true),
            (mlp_raw, false, true),
            (bin_mkt_raw, false, false),
            (oob_mkt_raw, false, false),
        ],
        &ix_buf[..n_liq_c1],
    );
    {
        let mv_after: &LiquidityVault = bytemuck::from_bytes(&store[&to_pk(mlp_raw)].data);
        let mc1_after: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_c1_raw)].data);
        let ma_after: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_a_raw)].data);
        assert!(
            mv_after.total_equity_micro_usdc >= mlp_eq_before,
            "[P0-3] BackstopMlpVault MUST NOT be drained while Trader C1 holds SOL collateral! before={}, after={}",
            mlp_eq_before,
            mv_after.total_equity_micro_usdc
        );
        assert!(
            mc1_after.sol_lamports > 0
                && mc1_after.sol_lamports < 100_000_000_000
                && ma_after.sol_lamports > liq_sol_before,
            "[P0-3] Liquidator MUST seize SOL collateral from Trader C1 to cover negative USDC deficit!"
        );
    }

    // `[P0-5]` Cross-vault `0x42` withdrawal attacks on SBF `mollusk-svm`: passing `MarketUsdcVault`
    // (`dcr_vault_raw`) or `JitoSolVault` (`jitosol_vault_raw`) in `accounts[4]` during `ASSET_USDC`
    // withdrawal MUST deterministically revert!
    let n_xvault_wd = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: 1_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    exec_err(
        &mollusk,
        &store,
        "[P0-5] 0x42 ASSET_USDC withdrawal from MarketUsdcVault",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (margin_a_raw, false, true),
            (user_a_usdc_raw, false, true),
            (dcr_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_xvault_wd],
    );
    exec_err(
        &mollusk,
        &store,
        "[P0-5] 0x42 ASSET_USDC withdrawal from JitoSolVault",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (margin_a_raw, false, true),
            (user_a_usdc_raw, false, true),
            (jitosol_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_xvault_wd],
    );

    // =========================================================================
    // GATE 2.6 ADVERSARIAL REGRESSIONS ON REAL SBF `meridian_program.so`
    // =========================================================================
    // First sync global SOL spot back to $200.00 at 1_700_090_060 via `perp_mkt_raw`
    mollusk.sysvars.clock.unix_timestamp = 1_700_090_060;
    let lazer_200 = build_lazer_message(1_700_090_060_000_000, 6, 200_000_000, 10);
    put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_200);
    let mut sync_ix = [0u8; 16];
    let n_sync_200 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &SyncLazerArgs {
            feed_count: 1,
            ed25519_ix_idx: 0,
        },
        &mut sync_ix,
    )
    .unwrap();
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x02 SyncPythLazer($200 Global Spot Restore)",
        vec![
            (admin_raw, true, false),
            (global_raw, false, true),
            (SYSVAR_INSTRUCTIONS_ID, false, false),
            (PYTH_LAZER_STORAGE_ID, false, false),
            (jito_pool_raw, false, false),
            (perp_mkt_raw, false, true),
            (perp_slab_raw, false, true),
        ],
        &sync_ix[..n_sync_200],
    );

    // Init Market #6 (`g26_perp_mkt_raw`, fresh Perp @ $200 w/ $50k D_eff) + Markets #4 (`frz_mkt_raw`) & #5 (`fb_mkt_raw`)
    {
        let n_g26_p = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 6,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: g26_perp_mkt_bump,
                vault_bump: g26_perp_vault_bump,
                slab_bump: g26_perp_slab_bump,
                _pad0: [0x10, 0x27, 0x00],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 200,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 250_000_000,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: spec_hash,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x01 InitMarketAndSlab(G2.6 Perp)",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (g26_perp_vault_raw, false, true),
            ],
            &ix_buf[..n_g26_p],
        );

        // Post passive 100-lot MM Bid (@ $188) & 100-lot MM Ask (@ $202) on `g26_perp_slab_raw`
        // so JELLY-Proof `D_eff(t)` (`alpha_down = 1.0`) stays >= $18.8k across both $200 and $190 oracle syncs!
        let (tick_188_mm, tick_202_mm) = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            let ts = ps.header.tick_size_micro_usdc.max(1) as i64;
            (
                ((188_000_000i64 / ts) - ps.header.base_global_tick) as u16,
                ((202_000_000i64 / ts) - ps.header.base_global_tick) as u16,
            )
        };
        for (side, tick_mm, cid) in [(1u8, tick_188_mm, 798u64), (0u8, tick_202_mm, 799u64)] {
            let n_mm = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side,
                    is_no: 0,
                    price_bps: tick_mm,
                    qty_lots: 100,
                    client_id: cid,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut store,
                "0x30 Seed G2.6 Perp MM Depth",
                vec![
                    (trader_b_raw, true, false),
                    (global_raw, false, false),
                    (g26_perp_mkt_raw, false, true),
                    (g26_perp_slab_raw, false, true),
                    (margin_b_raw, false, true),
                    (perp_mkt_raw, false, false),
                ],
                &ix_buf[..n_mm],
            );
        }
    }
    for (mkt_id, m_raw, s_raw, v_raw, mb, vb, sb) in [
        (
            4u16,
            frz_mkt_raw,
            frz_slab_raw,
            frz_vault_raw,
            frz_mkt_bump,
            frz_vault_bump,
            frz_slab_bump,
        ),
        (
            5u16,
            fb_mkt_raw,
            fb_slab_raw,
            fb_vault_raw,
            fb_mkt_bump,
            fb_vault_bump,
            fb_slab_bump,
        ),
    ] {
        let n_g26_m = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: mkt_id,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: mb,
                vault_bump: vb,
                slab_bump: sb,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 0,
                base_maker_rebate_bps: 0,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_090_100,
                parametric_strike_micro_usdc: 250_000_000,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: spec_hash,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x01 InitMarketAndSlab(G2.6 Binary)",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (m_raw, false, true),
                (s_raw, false, true),
                (v_raw, false, true),
            ],
            &ix_buf[..n_g26_m],
        );
    }

    // [P1-1] SBF: 3-account unbacked `0x42` deposit MUST revert on real SBF!
    let n_dep_a2_5k = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 5_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n_dep_a2_5k..n_dep_a2_5k + 2].copy_from_slice(&2u16.to_le_bytes());
    exec_err(
        &mollusk,
        &store,
        "[P1-1] 3-account unbacked 0x42 deposit on SBF",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, false),
            (margin_a2_raw, false, true),
        ],
        &ix_buf[..n_dep_a2_5k + 2],
    );
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 Deposit(A2 $5k SBF)",
        vec![
            (trader_a_raw, true, false),
            (global_raw, false, true),
            (margin_a2_raw, false, true),
            (user_a_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dep_a2_5k + 2],
    );
    let n_dep_a2_sol = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_SOL,
            amount: 10_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n_dep_a2_sol..n_dep_a2_sol + 2].copy_from_slice(&2u16.to_le_bytes());
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 Deposit(A2 10 SOL SBF)",
        vec![
            (trader_a_raw, true, true),
            (global_raw, false, true),
            (margin_a2_raw, false, true),
            (trader_a_raw, true, true),
            (sol_vault_raw, false, true),
            (SYSTEM_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dep_a2_sol + 2],
    );
    let n_dep_b2_10k = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 10_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n_dep_b2_10k..n_dep_b2_10k + 2].copy_from_slice(&2u16.to_le_bytes());
    let _ = exec_ok(
        &mollusk,
        &mut store,
        "0x42 Deposit(B2 $10k SBF)",
        vec![
            (trader_b_raw, true, false),
            (global_raw, false, true),
            (margin_b2_raw, false, true),
            (user_b_usdc_raw, false, true),
            (ins_vault_raw, false, true),
            (SPL_TOKEN_PROGRAM_ID, false, false),
        ],
        &ix_buf[..n_dep_b2_10k + 2],
    );

    // 1) [P0-1] SBF: `0x40` Perp realized-PnL close -> `0x42` withdrawal solvency on real `meridian_program.so`!
    {
        let tick_200 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ((200_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(100, 9_900) as u16
        };
        let n_a2_open_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 10,
                client_id: 801,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P0-1] 0x30 A2 Open 10 Perp Bid @ $200",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_a2_open_bid],
        );
        let n_b2_open_sell = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_200 - 10,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P0-1] 0x40 B2 Sells 10 Perp into A2 @ $200",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_b2_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_b2_open_sell],
        );

        // Move SOL to $190.00 -> A2 loses -$100, B2 gains +$100, then close 10 lots @ $190!
        mollusk.sysvars.clock.unix_timestamp = 1_700_090_070;
        let lazer_190 = build_lazer_message(1_700_090_070_000_000, 6, 190_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_190);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x02 SyncPythLazer($190 G2.6)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );

        let tick_190 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ((190_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(100, 9_900) as u16
        };
        let n_b2_close_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_190,
                qty_lots: 10,
                client_id: 802,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P0-1] 0x30 B2 Close 10 Perp Bid @ $190",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_b2_raw, false, true),
            ],
            &ix_buf[..n_b2_close_bid],
        );
        let n_a2_close_sell = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_190 - 10,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P0-1] 0x40 A2 Closes 10 Perp @ $190 (-$100 Realized PnL)",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (margin_b2_raw, false, true),
            ],
            &ix_buf[..n_a2_close_sell],
        );

        {
            let ma2: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_a2_raw)].data);
            let mb2: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_b2_raw)].data);
            assert_eq!(ma2.perp_positions[0].base_lots, 0);
            assert_eq!(ma2.perp_positions[0].quote_entry_micro_usdc, 0);
            assert_eq!(mb2.perp_positions[0].base_lots, 0);
            assert_eq!(mb2.perp_positions[0].quote_entry_micro_usdc, 0);
            assert!(
                ma2.usdc_balance_micro < 4_910_000_000,
                "[P0-1] SBF: A2 realized -$100 Perp loss MUST settle into usdc_balance_micro! got={}",
                ma2.usdc_balance_micro
            );
            assert!(
                mb2.usdc_balance_micro > 10_090_000_000,
                "[P0-1] SBF: B2 realized +$100 Perp profit MUST settle into usdc_balance_micro! got={}",
                mb2.usdc_balance_micro
            );
        }

        // Loser A2 attempting to withdraw original $5,000 USDC MUST revert on SBF!
        let n_wd_a2_5k = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: 5_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err(
            &mollusk,
            &store,
            "[P0-1] Loser A2 cannot withdraw initial $5k after -$100 Perp loss",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (margin_a2_raw, false, true),
                (user_a_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_wd_a2_5k],
        );

        // Winner B2 withdraws $10,050 ($10k principal + $50 realized Perp profit!) via real SBF `token.so` CPI!
        let n_wd_b2_profit = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: 10_050_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P0-1] Winner B2 withdraws $10,050 realized Perp principal+profit via token.so",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, true),
                (margin_b2_raw, false, true),
                (user_b_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_wd_b2_profit],
        );
        // Re-deposit $5,000 to B2 for subsequent binary/conversion steps
        let n_redep_b2 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 5_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x42 Re-deposit(B2 $5k)",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, true),
                (margin_b2_raw, false, true),
                (user_b_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_redep_b2],
        );
    }

    // 2) [P1-4] / [P0-2] SBF: `verify_complete_active_markets` rejection when omitting an active market!
    {
        let n_frz_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 5_000,
                qty_lots: 10,
                client_id: 803,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x30 A2 Posts 10 YES Bid on Market #4",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (frz_mkt_raw, false, true),
                (frz_slab_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_frz_bid],
        );
        let n_frz_take = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 1,
                limit_price_bps: 5_000,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x40 B2 Buys 10 NO via YES/NO Involution on Market #4",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, true),
                (frz_mkt_raw, false, true),
                (frz_slab_raw, false, true),
                (margin_b2_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_frz_take],
        );

        // Sync SOL back to $200.00 at 1_700_090_080
        mollusk.sysvars.clock.unix_timestamp = 1_700_090_080;
        let lazer_200_b = build_lazer_message(1_700_090_080_000_000, 6, 200_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_200_b);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x02 SyncPythLazer($200 Restore G2.6)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );

        let tick_195 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ((195_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(100, 9_900) as u16
        };
        let n_perp_804 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_195,
                qty_lots: 20,
                client_id: 804,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        // Omitting `frz_mkt_raw` MUST revert with `MissingMarketState` on SBF!
        exec_err(
            &mollusk,
            &store,
            "[P1-4] 0x30 omitting active frz_mkt_raw MUST revert on SBF",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_perp_804],
        );
        // Duplicate `MarketState` in trailing accounts CANNOT bypass `verify_complete_active_markets` on SBF!
        exec_err(
            &mollusk,
            &store,
            "[P1-4] 0x30 duplicate perp MarketState without frz_mkt_raw MUST revert on SBF",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (perp_mkt_raw, false, false),
                (perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_perp_804],
        );
        // Supplying `frz_mkt_raw` succeeds!
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P1-4] 0x30 with complete active markets succeeds on SBF",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_perp_804],
        );
    }

    // 3) [P1-6] & [P1-5] SBF: Third-party `0x10` cancel rejection on healthy negative-USDC SOL account
    //    + `0x20` `0 bps`-penalty SOL deficit conversion on real `meridian_program.so`!
    {
        let a2_pos_usdc = {
            let ma2: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_a2_raw)].data);
            assert!(ma2.usdc_balance_micro > 0);
            ma2.usdc_balance_micro as u64
        };
        let n_wd_all_a2 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: a2_pos_usdc,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x42 Withdraw A2 unlocked USDC down to $0 (backed by 10 SOL)",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, true),
                (margin_a2_raw, false, true),
                (user_a_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (g26_perp_mkt_raw, false, false),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_wd_all_a2],
        );

        // Organic round-trip 10-lot Perp taker trade @ $200 -> A2 incurs exact -$2.00 (-2_000_000) taker fee deficit!
        let tick_200_b = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ((200_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(100, 9_900) as u16
        };
        let n_b2_ask_200 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_200_b,
                qty_lots: 10,
                client_id: 805,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x30 B2 Posts 10 Perp Ask @ $200",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_b2_raw, false, true),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_b2_ask_200],
        );
        let n_a2_buy_10 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_200_b + 10,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x40 A2 Buys 10 Perp @ $200 (-$1 fee w/ 10 SOL)",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (margin_b2_raw, false, true),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_a2_buy_10],
        );
        let n_b2_bid_200 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_200_b,
                qty_lots: 10,
                client_id: 806,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x30 B2 Posts 10 Perp Bid @ $200",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_b2_raw, false, true),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_b2_bid_200],
        );
        let n_a2_sell_10 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_200_b - 10,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x40 A2 Closes 10 Perp @ $200 (-$1.40 total fee deficit w/ 10 SOL under #3B OI-reducing 0-bps close)",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (margin_b2_raw, false, true),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_a2_sell_10],
        );
        // Gate 3.8 (#3B zero-sum OI/skew fee): OI-increasing open (10 Perp @ $200) pays 5 + min(5/2,5) = 7 bps (-$1.40);
        // OI-reducing close pays 0 bps -> exact -$1.40 (-1_400_000 micro-USDC) total deficit.
        assert_eq!(
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(margin_a2_raw)].data)
                .usdc_balance_micro,
            -1_400_000
        );

        let slot_804 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ps.orders
                .iter()
                .position(|s| s.client_order_id == 804)
                .expect("order 804 resting") as u16
        };
        let n_att_c10 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::CancelOrder,
            &CancelOrderArgs {
                order_slot_idx: slot_804,
                order_id: 804,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err(
            &mollusk,
            &store,
            "[P1-6] Third-party 0x10 cancel on healthy SOL trader w/ negative USDC MUST revert on SBF",
            vec![
                (attacker_raw, true, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (global_raw, false, false),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_att_c10],
        );

        // `0x20` executes `10 bps`-incentivized SOL deficit conversion (`ceil($1.40 / ($200 * 0.999)) = 7_007_008 lamports`)!
        let n_conv_sbf = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::LiquidatePartialSpan,
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P1-5/G3-P0-4] 0x20 10-bps SOL Deficit Conversion on SBF",
            vec![
                (trader_b_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (margin_b2_raw, false, true),
                (mlp_raw, false, true),
                (frz_mkt_raw, false, false),
            ],
            &ix_buf[..n_conv_sbf],
        );
        {
            let ma2: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_a2_raw)].data);
            let mb2: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(margin_b2_raw)].data);
            assert_eq!(ma2.usdc_balance_micro, 0);
            assert_eq!(
                ma2.sol_lamports,
                10_000_000_000 - 7_007_008,
                "[G3-P0-4] SBF: 10-bps deficit conversion must seize exact 7_007_008 lamports!"
            );
            assert_eq!(mb2.sol_lamports, 7_007_008);
        }
    }

    // 4) [P1-2/G3-P0-5] SBF: `0x03 SettleParametricMarket` exact canonical expiry print + `>7,200s` live fallback on real SBF!
    {
        // [G3-P0-5] Non-canonical split-print (`expiry + 10s`) MUST be rejected during primary window!
        mollusk.sysvars.clock.unix_timestamp = 1_700_090_110;
        let lazer_frz_split = build_lazer_message(1_700_090_110_000_000, 6, 260_000_000, 10);
        put_ix_sysvar(
            &mut store,
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &lazer_frz_split,
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P0-5] 0x02 non-canonical expiry+10s split-print MUST reject OracleStaleOrInvalid",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (frz_mkt_raw, false, true),
                (frz_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
            MeridianError::OracleStaleOrInvalid,
        );
        // Freeze `SOL = $260` (YES) on `frz_mkt_raw` at exact canonical `expiry` (`1_700_090_100`)
        let lazer_frz_260 = build_lazer_message(1_700_090_100_000_000, 6, 260_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_frz_260);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P1-2/G3-P0-5] 0x02 Freeze Canonical Expiry Print ($260) on Market #4",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (frz_mkt_raw, false, true),
                (frz_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );
        assert!(
            bytemuck::from_bytes::<MarketState>(&store[&to_pk(frz_mkt_raw)].data)
                .expiry_print_frozen()
        );

        // Jump +15,000s past expiry (`1_700_105_100`, > 7,200s!) with `SOL = $180` (NO):
        mollusk.sysvars.clock.unix_timestamp = 1_700_105_100;
        let lazer_late_180 = build_lazer_message(1_700_105_100_000_000, 6, 180_000_000, 10);
        put_ix_sysvar(
            &mut store,
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &lazer_late_180,
        );
        let n_settle_g26 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::SettleParametricMarket,
            &SettleParametricArgs { ed25519_ix_idx: 0 },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P1-2] 0x03 Settle Frozen Market #4 at +15,000s on SBF",
            vec![
                (admin_raw, true, false),
                (global_raw, false, false),
                (frz_mkt_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
            ],
            &ix_buf[..n_settle_g26],
        );
        assert_eq!(
            bytemuck::from_bytes::<MarketState>(&store[&to_pk(frz_mkt_raw)].data)
                .resolved_outcome_bps,
            10_000,
            "[P1-2] SBF: Frozen expiry print ($260 -> YES) must govern settlement even at +15,000s!"
        );

        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[P1-2] 0x03 Settle Unfrozen Market #5 via >7,200s Live Fallback on SBF",
            vec![
                (admin_raw, true, false),
                (global_raw, false, false),
                (fb_mkt_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
            ],
            &ix_buf[..n_settle_g26],
        );
        assert_eq!(
            bytemuck::from_bytes::<MarketState>(&store[&to_pk(fb_mkt_raw)].data)
                .resolved_outcome_bps,
            0,
            "[P1-2] SBF: Unfrozen market >7,200s past expiry must settle via live fallback ($180 -> NO)!"
        );

        // Redeem Market #4 outcome slots so redeemed $10 payout is reflected in MarginAccount balances
        let n_red_4 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::RedeemResolvedOutcome,
            &RedeemArgs { market_id: 4 },
            &mut ix_buf,
        )
        .unwrap();
        for m_raw in [margin_a2_raw, margin_b2_raw] {
            let _ = exec_ok(
                &mollusk,
                &mut store,
                "0x43 Redeem Market #4 on SBF",
                vec![
                    (admin_raw, true, false),
                    (frz_mkt_raw, false, true),
                    (m_raw, false, true),
                ],
                &ix_buf[..n_red_4],
            );
        }
    }

    // =========================================================================
    // GATE 2.7 ROUND-3 HARDENING REGRESSIONS ON REAL SBF `meridian_program.so`
    // =========================================================================
    // Proves `[R3-P0-1]` (exact Sybil A $930 + Sybil B $20k off-mark self-match attack blocked
    // across all 3 layers with $0.00 BackstopMlpVault drain), `[R3-P1-1]` (1-lamport SOL dust
    // bypass blocked), and `[R3-P1-3]` (maker active-market completeness enforced on `0x40`)!
    let sybil_a_raw = [0xA7u8; 32];
    let sybil_b_raw = [0xB7u8; 32];
    let sybil_a_usdc_raw = [0xA8u8; 32];
    let sybil_b_usdc_raw = [0xB8u8; 32];
    let (sybil_a_margin_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &sybil_a_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (sybil_b_margin_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &sybil_b_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    {
        store.insert(
            to_pk(sybil_a_raw),
            Account {
                lamports: 10_000_000_000,
                data: vec![],
                owner: to_pk(SYSTEM_PROGRAM_ID),
                executable: false,
                rent_epoch: 0,
            },
        );
        store.insert(
            to_pk(sybil_b_raw),
            Account {
                lamports: 10_000_000_000,
                data: vec![],
                owner: to_pk(SYSTEM_PROGRAM_ID),
                executable: false,
                rent_epoch: 0,
            },
        );
        store.insert(
            to_pk(sybil_a_usdc_raw),
            make_spl_token_acct(usdc_mint_raw, sybil_a_raw, 10_000_000_000),
        );
        store.insert(
            to_pk(sybil_b_usdc_raw),
            make_spl_token_acct(usdc_mint_raw, sybil_b_raw, 50_000_000_000),
        );
        for m_raw in [sybil_a_margin_raw, sybil_b_margin_raw] {
            store.insert(
                to_pk(m_raw),
                Account {
                    lamports: 10_000_000,
                    data: vec![0u8; core::mem::size_of::<MarginAccount>()],
                    owner: prog_id,
                    executable: false,
                    rent_epoch: 0,
                },
            );
        }

        // Sync `g26_perp_mkt_raw` fresh at $185.00 on `1_700_105_110`
        mollusk.sysvars.clock.unix_timestamp = 1_700_105_110;
        let lazer_185_r3 = build_lazer_message(1_700_105_110_000_000, 6, 185_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_185_r3);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3] 0x02 SyncPythLazer($185 @ 1_700_105_110)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );

        // Deposit exact Sybil A ($930 USDC) and Sybil B ($20,000 USDC) via real SPL `token.so` CPI
        let n_dep_sa = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 930_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1] 0x42 Deposit Sybil A ($930 USDC)",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (sybil_a_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_dep_sa],
        );
        let n_dep_sb = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 20_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1] 0x42 Deposit Sybil B ($20,000 USDC)",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (sybil_b_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_dep_sb],
        );

        let (tick_23487, tick_200_r3, tick_185_r3) = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            let tz = ps.header.tick_size_micro_usdc.max(1) as i64;
            (
                ((234_870_000i64 / tz) - ps.header.base_global_tick).clamp(1, 9_998) as u16,
                ((200_000_000i64 / tz) - ps.header.base_global_tick).clamp(1, 9_998) as u16,
                ((185_000_000i64 / tz) - ps.header.base_global_tick).clamp(1, 9_998) as u16,
            )
        };

        // Layer (a): Exact Round-3 exploit quote ($234.87 Bid vs $185 mark = +26.96% > 20% band) REJECTED on SBF!
        let n_oob_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_23487,
                qty_lots: 100,
                client_id: 9_101,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err(
            &mollusk,
            &store,
            "[R3-P0-1 Layer a] Sybil A $234.87 Bid vs $185 mark MUST reject on SBF",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
            ],
            &ix_buf[..n_oob_bid],
        );

        // Layer (b): In-band adverse Bid ($200 vs $185 mark = +$15/lot * 100 = $1,500 adverse > $930) REJECTED!
        let n_adv_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_200_r3,
                qty_lots: 100,
                client_id: 9_102,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err(
            &mollusk,
            &store,
            "[R3-P0-1 Layer b] Sybil A in-band adverse $200 Bid MUST reject on SBF",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
            ],
            &ix_buf[..n_adv_bid],
        );

        // Layer (c): Sybil A posts a valid at-mark 40-lot Bid @ $185 (IM = 40*$185*10% = $740 <= $930),
        // then SOL mark drops to $163 (-11.9%, STILL within ±20% band!), so filling @ $185 would give
        // Sybil A instant -$880 loss ($50 equity < $326 maint req). `0x40` MUST roll back & auto-cancel!
        let n_ok_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_185_r3,
                qty_lots: 40,
                client_id: 9_103,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Layer c] Sybil A posts valid 40-lot Bid @ $185",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
            ],
            &ix_buf[..n_ok_bid],
        );
        let mlp_eq_before_r3 = bytemuck::from_bytes::<LiquidityVault>(&store[&to_pk(mlp_raw)].data)
            .total_equity_micro_usdc;
        mollusk.sysvars.clock.unix_timestamp = 1_700_105_120;
        let lazer_163_r3 = build_lazer_message(1_700_105_120_000_000, 6, 163_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_163_r3);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Layer c] 0x02 SyncPythLazer($163)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );
        // Cancel pre-existing higher resting bids (`804 @ $195` from `margin_a2` & `798 @ $188` from `margin_b`)
        // so Sybil A's `$185` bid is strictly the top of book when Sybil B sells into `g26_perp_slab_raw`!
        for (signer_raw, m_raw, cid) in [
            (trader_a_raw, margin_a2_raw, 804u64),
            (trader_b_raw, margin_b_raw, 798u64),
        ] {
            let slot_idx = {
                let ps: &OrderbookSlab =
                    bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
                ps.orders
                    .iter()
                    .position(|s| {
                        (s.flags & meridian_core::state::ORDER_FLAG_ACTIVE) != 0
                            && s.client_order_id == cid
                    })
                    .map(|i| i as u16)
            };
            if let Some(sidx) = slot_idx {
                let n_c = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::CancelOrder,
                    &CancelOrderArgs {
                        order_slot_idx: sidx,
                        order_id: cid,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut store,
                    "0x10 Cancel pre-existing higher bid before R3-P0-1 Layer c",
                    vec![
                        (signer_raw, true, false),
                        (g26_perp_mkt_raw, false, true),
                        (g26_perp_slab_raw, false, true),
                        (m_raw, false, true),
                    ],
                    &ix_buf[..n_c],
                );
            }
        }
        let n_sb_sell = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_185_r3 - 10,
                max_lots: 40,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Layer c] Sybil B sells into Sybil A -> post-fill solvency guard rolls back & auto-cancels",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (sybil_a_margin_raw, false, true),
            ],
            &ix_buf[..n_sb_sell],
        );
        {
            let msa: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(sybil_a_margin_raw)].data);
            let msb: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(sybil_b_margin_raw)].data);
            let mlp_eq_after_r3 =
                bytemuck::from_bytes::<LiquidityVault>(&store[&to_pk(mlp_raw)].data)
                    .total_equity_micro_usdc;
            assert_eq!(
                msa.perp_positions[0].base_lots, 0,
                "[R3-P0-1] Sybil A must NOT be filled!"
            );
            assert_eq!(
                msa.perp_positions[0].locked_bid_lots, 0,
                "[R3-P0-1] Stale Sybil A bid must be auto-cancelled!"
            );
            assert_eq!(
                msb.perp_positions[0].base_lots, 0,
                "[R3-P0-1] Sybil B must NOT extract phantom PnL!"
            );
            assert_eq!(
                msb.usdc_balance_micro, 20_000_000_000,
                "[R3-P0-1] Sybil B balance unchanged!"
            );
            assert_eq!(
                mlp_eq_after_r3, mlp_eq_before_r3,
                "[R3-P0-1] $0.00 BackstopMlpVault drain!"
            );
        }

        // `[R3-P1-3]` SBF: Maker active-market completeness check on `0x40`!
        // Open a 1-lot active YES position for `sybil_b` on `oob_mkt_raw` (Market #3 pm-AMM) so
        // `sybil_b_margin_raw` has an active outcome slot on Market #3, then verify `0x40` against
        // `sybil_b` on `g26_perp_mkt_raw` omitting `oob_mkt_raw` reverts with `MissingMarketState`!
        let n_sb_oob_buy = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 9_900,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-3] Sybil B buys 5 YES lots on Market #3 (oob_mkt_raw pm-AMM)",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
            ],
            &ix_buf[..n_sb_oob_buy],
        );
        {
            let msb: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(sybil_b_margin_raw)].data);
            assert!(
                msb.active_outcome_mask != 0 && msb.outcome_positions[0].yes_lots > 0,
                "[R3-P1-3] Sybil B must hold active Market #3 YES position!"
            );
        }
        let tick_163_r3 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ((163_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(1, 9_998) as u16
        };
        let n_sb_ask_163 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_163_r3,
                qty_lots: 1,
                client_id: 9_105,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-3] Sybil B posts 1-lot Perp Ask @ $163 (with oob_mkt_raw)",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_sb_ask_163],
        );
        let n_sa_buy_1 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_163_r3 + 5,
                max_lots: 1,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err(
            &mollusk,
            &store,
            "[R3-P1-3] 0x40 omitting maker active oob_mkt_raw MUST reject MissingMarketState on SBF",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
            ],
            &ix_buf[..n_sa_buy_1],
        );

        // ---------------------------------------------------------------------
        // GATE 2.7 ADVERSARIAL BYPASS REGRESSIONS ON REAL SBF:
        // (1) `[R3-P0-1]` Reducing-order off-mark self-match (post reducing Ask -> 0x42 withdraw -> 0x40 take)
        // (2) `[R3-P1-2]` `0x40` maker-opening & `0x41` Cancel+Take stale oracle rejections on SBF
        // (3) `[R3-P1-1]` Organic `0x20` zombie Binary pre-sweep + Tranched Collar unwind CU & solvency check!
        // ---------------------------------------------------------------------
        // Deposit $2,000 more real SPL USDC to Sybil A (total $2,930)
        let n_dep_sa2 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 2_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Red] 0x42 Deposit Sybil A +$2,000 USDC",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (sybil_a_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_dep_sa2],
        );
        // Sybil B posts 50-lot Perp Ask @ $163; Sybil A buys 50 lots (+50 LONG)
        let n_sb_ask_50 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_163_r3,
                qty_lots: 50,
                client_id: 9_110,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Red] Sybil B posts 50-lot Perp Ask @ $163",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_sb_ask_50],
        );
        let n_sa_buy_50 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_163_r3 + 5,
                max_lots: 50,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Red] Sybil A opens +50 LONG @ $163",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_sa_buy_50],
        );
        // Sybil A posts reducing 50-lot Ask @ $131 (-19.6% in ±20% band; $1,600 adverse < $2,926 - $815 IM)
        let tick_131_r3 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ((131_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(1, 9_998) as u16
        };
        let n_sa_red_ask = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_131_r3,
                qty_lots: 50,
                client_id: 9_111,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Red] Sybil A posts reducing 50-lot Ask @ $131 (-19.6% in-band)",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
            ],
            &ix_buf[..n_sa_red_ask],
        );
        // Sybil A withdraws $2,000 USDC via 0x42 leaving ~$926 USDC (> $815 IM, < $1,600 adverse loss!)
        let n_wd_sa2 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: 2_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Red] Sybil A withdraws $2,000 USDC before self-match",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (sybil_a_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_wd_sa2],
        );
        // Sybil B tries to buy Sybil A's reducing $131 Ask -> MUST roll back & auto-cancel in-place on SBF!
        let sa_usdc_pre_red =
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(sybil_a_margin_raw)].data)
                .usdc_balance_micro;
        let n_sb_buy_131 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_131_r3 + 5,
                max_lots: 50,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P0-1 Red] Sybil B buys reducing $131 Ask -> Layer c rolls back & auto-cancels",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_sb_buy_131],
        );
        {
            let msa: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(
                msa.perp_positions[0].base_lots, 50,
                "[R3-P0-1 Red] Reducing bad-debt fill MUST roll back on SBF!"
            );
            assert_eq!(
                msa.perp_positions[0].locked_ask_lots, 0,
                "[R3-P0-1 Red] Off-mark reducing Ask MUST auto-cancel!"
            );
            assert_eq!(
                msa.usdc_balance_micro, sa_usdc_pre_red,
                "[R3-P0-1 Red] Sybil A must incur $0 bad debt!"
            );
        }

        // (2) `[R3-P1-2]` SBF Stale Oracle Rejections on `0x40` (maker opens Perp while taker reduces)
        //     and `0x41` (`Cancel + Take` where cancel drops `post_req < pre_req`)!
        // `margin_a2` holds ~9.99 SOL & 0 Perp; post a 20-lot Bid @ $162 while clock is fresh.
        let tick_162_r3 = tick_163_r3 - 100;
        let n_a2_bid_20 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_162_r3,
                qty_lots: 20,
                client_id: 9_120,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-2] margin_a2 posts 20-lot Perp Bid @ $162 while oracle fresh",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_a2_bid_20],
        );
        let slot_9120 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ps.orders
                .iter()
                .position(|s| {
                    (s.flags & meridian_core::state::ORDER_FLAG_ACTIVE) != 0
                        && s.client_order_id == 9_120
                })
                .expect("order 9120 resting") as u16
        };

        // Advance clock +400s (> 300s staleness window!)
        mollusk.sysvars.clock.unix_timestamp = 1_700_105_520;

        // 2a: `0x40` where Sybil A REDUCES (+50 -> +45) while `margin_a2` OPENS (+5) with stale oracle!
        let n_sa_sell_5 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_162_r3 - 5,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err(
            &mollusk,
            &store,
            "[R3-P1-2] 0x40 taker-reduce/maker-open with stale oracle MUST reject on SBF",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_sa_sell_5],
        );

        // 2b: `0x41` BatchUpdateMarket (`1` cancel of 20-lot Bid + `1` take of 1-lot Ask @ $163 so post_req < pre_req!)
        let mut batch_stale_buf = [0u8; 64];
        let mut bo = 0usize;
        batch_stale_buf[bo] = meridian_core::InstructionOpcode::BatchUpdateMarket as u8;
        bo += 1;
        // BatchUpdateHeader (3B): n_cancels=1, n_posts=0, n_takes=1
        batch_stale_buf[bo..bo + 3].copy_from_slice(&[1u8, 0u8, 1u8]);
        bo += 3;
        // CancelOrderArgs (10B): order_slot_idx (u16 LE) + order_id (u64 LE)
        batch_stale_buf[bo..bo + 2].copy_from_slice(&slot_9120.to_le_bytes());
        batch_stale_buf[bo + 2..bo + 10].copy_from_slice(&9_120u64.to_le_bytes());
        bo += 10;
        // HybridTradeArgs (13B): side=1, is_no=0, limit_price_bps, max_lots=1, tif=IOC
        batch_stale_buf[bo] = 1u8;
        batch_stale_buf[bo + 1] = 0u8;
        batch_stale_buf[bo + 2..bo + 4].copy_from_slice(&(tick_163_r3 + 5).to_le_bytes());
        batch_stale_buf[bo + 4..bo + 12].copy_from_slice(&1u64.to_le_bytes());
        batch_stale_buf[bo + 12] = TIF_IMMEDIATE_OR_CANCEL;
        bo += 13;
        exec_err(
            &mollusk,
            &store,
            "[R3-P1-2] 0x41 Cancel(20)+Take(1) with stale SOL/Perp oracle MUST reject on SBF",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (oob_mkt_raw, false, false),
            ],
            &batch_stale_buf[..bo],
        );

        // Restore clock to fresh `1_700_105_120` and run (3) `[R3-P1-1]` SBF Zombie Binary Pre-Sweep + Collar Unwind!
        mollusk.sysvars.clock.unix_timestamp = 1_700_105_120;
        // Sybil A opens a 10-lot Tranched Collar on `oob_mkt_raw` + posts a 5-lot resting Binary Bid on `oob_slab_raw`
        // while holding +50 SOL-PERP LONG @ $163!
        let n_sa_col = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::OpenTranchedCollar,
            &TranchedCollarArgs {
                lots: 10,
                floor_bps: 3_000,
                limit_price_bps: 9_500,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-1 SBF] Sybil A opens 10-lot Tranched Collar on Market #3",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (tail_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_sa_col],
        );
        let n_sa_bin_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 4_000,
                qty_lots: 5,
                client_id: 9_130,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-1 SBF] Sybil A posts 5-lot resting Binary Bid on Market #3",
            vec![
                (sybil_a_raw, true, false),
                (global_raw, false, false),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_sa_bin_bid],
        );
        // Crash SOL-PERP mark from $163 -> $140 (-$23 * 50 = -$1,150 loss -> Sybil A deeply negative USDC after Perp liq!)
        mollusk.sysvars.clock.unix_timestamp = 1_700_105_130;
        let lazer_140_r3 = build_lazer_message(1_700_105_130_000_000, 6, 140_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_140_r3);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-1 SBF] 0x02 Crash SOL-PERP to $140",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );
        // Liquidate Sybil A's +50 Perp -> Sybil A now has 0 Perp, negative USDC, resting Binary Bid, AND 10-lot Collar!
        let n_liq_sa = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::LiquidatePartialSpan,
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-1 SBF] 0x20 Liquidate Sybil A Perp (+50 -> 0, negative USDC + Binary Bid + Collar)",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (mlp_raw, false, true),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_liq_sa],
        );
        {
            let msa: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(msa.perp_positions[0].base_lots, 0);
            assert!(
                msa.usdc_balance_micro < 0,
                "Sybil A must be negative-USDC zombie after Perp liq!"
            );
            assert_eq!(
                msa.open_order_count, 1,
                "Resting Binary Bid still alive before oob_mkt 0x20!"
            );
            assert_ne!(
                msa.active_outcome_mask, 0,
                "Collar still alive before oob_mkt 0x20!"
            );
        }
        // Single real SBF `0x20` on `oob_mkt_raw` (with `JuniorTailVault`!) MUST pre-sweep resting Binary Bid,
        // unwind 10-lot Tranched Collar, socialize residual deficit onto `BackstopMlpVault`, and stay < 200k CUs!
        let cu_zombie_unwind = exec_ok(
            &mollusk,
            &mut store,
            "[R3-P1-1 SBF] 0x20 Zombie Binary Pre-Sweep + Collar Unwind + Residual Socialize",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (sybil_a_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (mlp_raw, false, true),
                (tail_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_liq_sa],
        );
        assert!(
            cu_zombie_unwind < 200_000,
            "[R3-P1-1 SBF] 0x20 Zombie Pre-Sweep + Collar Unwind CU ({cu_zombie_unwind}) exceeded 200k!"
        );
        {
            let msa: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(
                msa.open_order_count, 0,
                "[R3-P1-1 SBF] Resting Binary Bid must be swept!"
            );
            assert_eq!(msa.locked_order_usdc_micro, 0);
            assert_eq!(
                msa.active_outcome_mask, 0,
                "[R3-P1-1 SBF] Tranched Collar must be unwound!"
            );
            assert_eq!(
                msa.usdc_balance_micro, 0,
                "[R3-P1-1 SBF] Negative USDC cleanly cleared!"
            );
        }
    }

    // =========================================================================
    // GATE 2.8 ROUND-4 SURGICAL SEAL REGRESSIONS ON REAL SBF `meridian_program.so`
    // =========================================================================
    // Proves `[R4-P1-1]` (`0x31`/`0x32`/`0x21`/`0x22` stale rejection vs pure-USDC outage liveness),
    // `[R4-P1-2]` + `[R4-P2-1]` (`0x40`/`0x41` stale Binary 1 bps dump, 9,999 bps merge, & Cancel+GTC
    // rejection vs pure-USDC outage liveness), `[R4-P2-2]` (flat SOL `0x42` outage liveness vs active
    // Perp/debt rejection), `[R4-P2-3]` (third-party `0x10` stale rejection vs owner `0x10` liveness),
    // and `[R4-P2-4]` (`0x20` Step 4b multi-slot Collar intra-loop debt-cleared break)!
    let pure_u1_raw = [0xC1u8; 32];
    let pure_u2_raw = [0xC2u8; 32];
    let flat_sol_raw = [0xC3u8; 32];
    let risk_sol_raw = [0xC4u8; 32];
    let collar_z_raw = [0xC5u8; 32];
    let pure_u1_usdc_raw = [0xD1u8; 32];
    let pure_u2_usdc_raw = [0xD2u8; 32];
    let flat_sol_jito_raw = [0xD3u8; 32];
    let risk_sol_usdc_raw = [0xD4u8; 32];
    let collar_z_usdc_raw = [0xD5u8; 32];
    let (pure_u1_margin_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &pure_u1_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (pure_u2_margin_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &pure_u2_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (flat_sol_margin_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &flat_sol_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (risk_sol_margin_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &risk_sol_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (collar_z_margin_raw, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &collar_z_raw,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (r4_dcr_mkt_raw, r4_dcr_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &7u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (r4_dcr_slab_raw, r4_dcr_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &7u16.to_le_bytes()], &ID).unwrap();
    let (r4_dcr_vault_raw, r4_dcr_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &7u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (lp_pos_u1_raw, _) = derive_pda(
        &[meridian_core::SEED_LP_POS, &oob_mkt_raw, &pure_u1_raw],
        &ID,
    )
    .unwrap();
    let (lp_pos_risk_raw, _) = derive_pda(
        &[meridian_core::SEED_LP_POS, &oob_mkt_raw, &risk_sol_raw],
        &ID,
    )
    .unwrap();
    {
        for u_raw in [
            pure_u1_raw,
            pure_u2_raw,
            flat_sol_raw,
            risk_sol_raw,
            collar_z_raw,
        ] {
            store.insert(
                to_pk(u_raw),
                Account {
                    lamports: 20_000_000_000,
                    data: vec![],
                    owner: to_pk(SYSTEM_PROGRAM_ID),
                    executable: false,
                    rent_epoch: 0,
                },
            );
        }
        store.insert(
            to_pk(pure_u1_usdc_raw),
            make_spl_token_acct(usdc_mint_raw, pure_u1_raw, 50_000_000_000),
        );
        store.insert(
            to_pk(pure_u2_usdc_raw),
            make_spl_token_acct(usdc_mint_raw, pure_u2_raw, 50_000_000_000),
        );
        store.insert(
            to_pk(flat_sol_jito_raw),
            make_spl_token_acct(jitosol_mint_raw, flat_sol_raw, 2_000_000_000),
        );
        store.insert(
            to_pk(risk_sol_usdc_raw),
            make_spl_token_acct(usdc_mint_raw, risk_sol_raw, 50_000_000_000),
        );
        store.insert(
            to_pk(collar_z_usdc_raw),
            make_spl_token_acct(usdc_mint_raw, collar_z_raw, 10_000_000_000),
        );
        for m_raw in [
            pure_u1_margin_raw,
            pure_u2_margin_raw,
            flat_sol_margin_raw,
            risk_sol_margin_raw,
            collar_z_margin_raw,
        ] {
            store.insert(
                to_pk(m_raw),
                Account {
                    lamports: 10_000_000,
                    data: vec![0u8; core::mem::size_of::<MarginAccount>()],
                    owner: prog_id,
                    executable: false,
                    rent_epoch: 0,
                },
            );
        }
        store.insert(
            to_pk(r4_dcr_mkt_raw),
            Account {
                lamports: 10_000_000,
                data: vec![0u8; MARKET_STATE_SIZE],
                owner: prog_id,
                executable: false,
                rent_epoch: 0,
            },
        );
        store.insert(
            to_pk(r4_dcr_slab_raw),
            Account {
                lamports: 100_000_000,
                data: vec![0u8; ORDERBOOK_SLAB_SIZE],
                owner: prog_id,
                executable: false,
                rent_epoch: 0,
            },
        );
        store.insert(
            to_pk(r4_dcr_vault_raw),
            make_spl_token_acct(usdc_mint_raw, global_raw, 0),
        );
        for lp_raw in [lp_pos_u1_raw, lp_pos_risk_raw] {
            store.insert(
                to_pk(lp_raw),
                Account {
                    lamports: 10_000_000,
                    data: vec![0u8; LP_POSITION_SIZE],
                    owner: prog_id,
                    executable: false,
                    rent_epoch: 0,
                },
            );
        }

        // Sync fresh oracle @ `$163.00` (`clock = 1_700_105_140`) & init pure-CLOB DCR Market #7
        // (At `$163`, `margin_a2`'s resting 20-lot Bid @ `$162` is inside the ±200 bps depth band!)
        mollusk.sysvars.clock.unix_timestamp = 1_700_105_140;
        let lazer_163_r4 = build_lazer_message(1_700_105_140_000_000, 6, 163_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_163_r4);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] 0x02 SyncPythLazer($163 @ 1_700_105_140)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );

        let n_init_r4_dcr = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 7,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: r4_dcr_mkt_bump,
                vault_bump: r4_dcr_vault_bump,
                slab_bump: r4_dcr_slab_bump,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 0,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_200_000,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0, // Pure CLOB (0 pm-AMM) so 1 bps dump & 9,999 bps merge hit CLOB directly!
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: spec_hash,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] 0x01 InitMarketAndSlab(Market #7 Pure-CLOB DCR)",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (r4_dcr_vault_raw, false, true),
            ],
            &ix_buf[..n_init_r4_dcr],
        );

        // Fund all Gate 2.8 accounts via real `token.so` & `SystemProgram` CPIs
        for (owner, m_raw, u_usdc, amt) in [
            (
                pure_u1_raw,
                pure_u1_margin_raw,
                pure_u1_usdc_raw,
                20_000_000_000u64,
            ),
            (
                pure_u2_raw,
                pure_u2_margin_raw,
                pure_u2_usdc_raw,
                20_000_000_000u64,
            ),
            (
                risk_sol_raw,
                risk_sol_margin_raw,
                risk_sol_usdc_raw,
                15_000_000_000u64,
            ),
            (
                collar_z_raw,
                collar_z_margin_raw,
                collar_z_usdc_raw,
                2_000_000_000u64,
            ),
        ] {
            let n_dep = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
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
                "[R4] 0x42 Deposit USDC",
                vec![
                    (owner, true, false),
                    (global_raw, false, true),
                    (m_raw, false, true),
                    (u_usdc, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_dep],
            );
        }
        for (owner, m_raw) in [
            (flat_sol_raw, flat_sol_margin_raw),
            (risk_sol_raw, risk_sol_margin_raw),
        ] {
            let n_dep_s = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
                &CollateralArgs {
                    is_deposit: 1,
                    asset_id: ASSET_SOL,
                    amount: 5_000_000_000, // 5 SOL
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut store,
                "[R4] 0x42 Deposit 5 SOL",
                vec![
                    (owner, true, true),
                    (global_raw, false, true),
                    (m_raw, false, true),
                    (owner, true, true),
                    (sol_vault_raw, false, true),
                    (SYSTEM_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_dep_s],
            );
        }
        let n_dep_jito_flat = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_JITOSOL,
                amount: 1_000_000_000, // 1 JitoSOL
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] 0x42 Deposit 1 JitoSOL for flat_sol",
            vec![
                (flat_sol_raw, true, false),
                (global_raw, false, true),
                (flat_sol_margin_raw, false, true),
                (flat_sol_jito_raw, false, true),
                (jitosol_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_dep_jito_flat],
        );

        // Fresh setup on Market #7 (`r4_dcr_mkt_raw`) & Market #6 (`g26_perp_mkt_raw`):
        // 1) `pure_u2` posts 10-lot NO Bid @ 5,000 bps (synthetic YES Ask @ 5,000 bps); `risk_sol` buys 10 YES
        let n_u2_no_5000 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 1,
                price_bps: 5_000,
                qty_lots: 10,
                client_id: 9_400,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] pure_u2 posts 10 NO Bid @ 5,000 bps on Market #7",
            vec![
                (pure_u2_raw, true, false),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (pure_u2_margin_raw, false, true),
            ],
            &ix_buf[..n_u2_no_5000],
        );
        let n_rs_buy_yes = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 5_000,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] risk_sol buys 10 YES @ 5,000 bps on Market #7",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, true),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (pure_u2_margin_raw, false, true),
            ],
            &ix_buf[..n_rs_buy_yes],
        );
        // 2) `pure_u2` posts 20-lot YES Bid @ `1` bps (serves BOTH `1 bps` dump AND `9,999 bps` NO merge!)
        let n_u2_bid_1 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 1,
                qty_lots: 20,
                client_id: 9_402,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] pure_u2 posts 20 YES Bid @ 1 bps on Market #7",
            vec![
                (pure_u2_raw, true, false),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (pure_u2_margin_raw, false, true),
            ],
            &ix_buf[..n_u2_bid_1],
        );
        // 3) `risk_sol` posts 10-lot resting YES Bid @ 4,000 bps (`client_id = 9_401`) on Market #7
        let n_rs_bid_4000 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 4_000,
                qty_lots: 10,
                client_id: 9_401,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] risk_sol posts 10 YES Bid @ 4,000 bps on Market #7",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
            ],
            &ix_buf[..n_rs_bid_4000],
        );
        let slot_9401 = {
            let s: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(r4_dcr_slab_raw)].data);
            s.orders
                .iter()
                .position(|o| {
                    (o.flags & meridian_core::state::ORDER_FLAG_ACTIVE) != 0
                        && o.client_order_id == 9_401
                })
                .expect("order 9401 resting") as u16
        };
        // 4) Give `risk_sol` an active 5-lot Long Perp position on `g26_perp_mkt_raw` @ $163
        //    (Post 50-lot Ask @ `$163`, then advance +3,600s and sync `0x02` @ `$163` so JELLY-Proof
        //     `D_eff(t)` organically recovers after the earlier `$140` crash!)
        let tick_163_r4b = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            let tz = ps.header.tick_size_micro_usdc.max(1) as i64;
            ((163_000_000i64 / tz) - ps.header.base_global_tick).clamp(100, 9_900) as u16
        };
        let n_sb_ask_140 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_163_r4b,
                qty_lots: 50,
                client_id: 9_403,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] sybil_b posts 50-lot Perp Ask @ $163",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_sb_ask_140],
        );
        mollusk.sysvars.clock.unix_timestamp = 1_700_108_740;
        let lazer_163_r4_rec = build_lazer_message(1_700_108_740_000_000, 6, 163_000_000, 10);
        put_ix_sysvar(
            &mut store,
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &lazer_163_r4_rec,
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] 0x02 Organic D_eff(t) recovery @ $163 (+3,600s)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );
        let n_rs_buy_perp = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_163_r4b + 5,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] risk_sol opens +5 SOL-PERP Long @ $163",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_rs_buy_perp],
        );

        // 5) Prepare off-mark reducing quotes on `g26_perp_slab_raw` BEFORE the outage (`$173` Ask, `$172` Bid, `$150` Bid)
        //    so we can attack BOTH Maker-losing (`$172`) AND Taker-losing (`$150`) off-mark closes AND `0x41` multi-take!
        let (slot_9403_r4, tick_173_r4, tick_172_r4, tick_150_r4) = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            let tz = ps.header.tick_size_micro_usdc.max(1) as i64;
            let s9403 = ps
                .orders
                .iter()
                .position(|o| {
                    (o.flags & meridian_core::state::ORDER_FLAG_ACTIVE) != 0
                        && o.client_order_id == 9_403
                })
                .expect("order 9403 resting") as u16;
            let t173 =
                ((173_000_000i64 / tz) - ps.header.base_global_tick).clamp(100, 9_900) as u16;
            let t172 =
                ((172_000_000i64 / tz) - ps.header.base_global_tick).clamp(100, 9_900) as u16;
            let t150 =
                ((150_000_000i64 / tz) - ps.header.base_global_tick).clamp(100, 9_900) as u16;
            (s9403, t173, t172, t150)
        };
        let n_sb_c9403 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::CancelOrder,
            &CancelOrderArgs {
                order_slot_idx: slot_9403_r4,
                order_id: 9_403,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] sybil_b cancels remaining $163 Ask 9_403",
            vec![
                (sybil_b_raw, true, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
            ],
            &ix_buf[..n_sb_c9403],
        );
        for (side, tick, cid) in [
            (0u8, tick_173_r4, 9_404u64),
            (1u8, tick_172_r4, 9_405u64),
            (1u8, tick_150_r4, 9_406u64),
        ] {
            let n_sb_q = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side,
                    is_no: 0,
                    price_bps: tick,
                    qty_lots: 5,
                    client_id: cid,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut store,
                "[R4] sybil_b posts off-mark Perp quote ($173 Ask / $172 Bid / $150 Bid)",
                vec![
                    (sybil_b_raw, true, false),
                    (global_raw, false, false),
                    (g26_perp_mkt_raw, false, true),
                    (g26_perp_slab_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                    (oob_mkt_raw, false, false),
                ],
                &ix_buf[..n_sb_q],
            );
        }
        let slot_9405_r4 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ps.orders
                .iter()
                .position(|o| {
                    (o.flags & meridian_core::state::ORDER_FLAG_ACTIVE) != 0
                        && o.client_order_id == 9_405
                })
                .expect("order 9405 resting") as u16
        };

        // =====================================================================
        // SIMULATE > 300s PYTH LAZER / SOL ORACLE OUTAGE (`+460s` clock jump!)
        // =====================================================================
        mollusk.sysvars.clock.unix_timestamp = 1_700_109_200;

        // (A) `[R4-P1-1]`: `0x31` (`is_deposit = 1`) stale reject for SOL/Perp vs pure-USDC liveness!
        let n_r4_lp = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ProvidePmAmmLiquidity,
            &PmAmmLpArgs {
                is_deposit: 1,
                share_amount: 50,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-1] 0x31 deposit WITHOUT GlobalConfig MUST reject MissingMarketState",
            vec![
                (risk_sol_raw, true, false),
                (oob_mkt_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (lp_pos_risk_raw, false, true),
            ],
            &ix_buf[..n_r4_lp],
            MeridianError::MissingMarketState,
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-1] 0x31 deposit by SOL/Perp holder under stale oracle MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (oob_mkt_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (lp_pos_risk_raw, false, true),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_lp],
            MeridianError::OracleStaleOrInvalid,
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P1-1] 0x31 deposit by pure-USDC user succeeds during >300s SOL outage",
            vec![
                (pure_u1_raw, true, false),
                (oob_mkt_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (lp_pos_u1_raw, false, true),
                (global_raw, false, true),
            ],
            &ix_buf[..n_r4_lp],
        );

        // (B) `[R4-P1-1]`: `0x32` stale reject for SOL/Perp trader & SOL maker vs pure-USDC liveness!
        let n_r4_col = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::OpenTranchedCollar,
            &TranchedCollarArgs {
                lots: 10,
                floor_bps: 3_000,
                limit_price_bps: 9_500,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-1] 0x32 collar by SOL/Perp holder under stale oracle MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (tail_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_col],
            MeridianError::OracleStaleOrInvalid,
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-1] 0x32 collar with SOL-holding maker under stale oracle MUST reject 0x1775",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, false),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (tail_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_col],
            MeridianError::OracleStaleOrInvalid,
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P1-1] 0x32 collar by pure-USDC user succeeds during >300s SOL outage",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (tail_raw, false, true),
            ],
            &ix_buf[..n_r4_col],
        );

        // (C) `[R4-P1-2]` & `[R4-P2-1]`: `0x40` & `0x41` stale Binary 1 bps dump, 9,999 bps merge,
        //     and `Cancel + GTC` resting takes MUST reject `0x1775` while pure-USDC Binary succeeds!
        let n_r4_dump_1bps = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0, // Sell YES @ 1 bps
                is_no: 0,
                limit_price_bps: 1,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-2] 0x40 stale Binary 1 bps dump by SOL/Perp holder MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (pure_u2_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_dump_1bps],
            MeridianError::OracleStaleOrInvalid,
        );

        let n_r4_merge_9999 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1, // Buy NO @ 9,999 bps (merges with held YES against 1 bps YES Bid!)
                is_no: 1,
                limit_price_bps: 9_999,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-2] 0x40 stale Binary 9,999 bps opposite-leg merge by SOL/Perp holder MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (pure_u2_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_merge_9999],
            MeridianError::OracleStaleOrInvalid,
        );

        // `0x41` Binary `Cancel(10-lot Bid 9_401) + Take(GTC 2-lot Bid @ 2_000 bps resting)`
        let batch_bin_cancel_gtc = pack_batch_update(
            &[CancelOrderArgs {
                order_slot_idx: slot_9401,
                order_id: 9_401,
            }],
            &[],
            &[HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 2_000,
                max_lots: 2,
                tif: TIF_GOOD_TIL_CANCELLED,
            }],
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-2/P2-1] 0x41 Binary Cancel+GTC resting take by SOL/Perp holder MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &batch_bin_cancel_gtc,
            MeridianError::OracleStaleOrInvalid,
        );

        // `[R4-P2-1]`: `0x41` Perp `Cancel(20-lot Bid 9_120) + Take(GTC 1-lot Bid @ $160 resting without fill)`
        // drops `post_req < pre_req`, keeps `post_eq == pre_eq` and `!any_perp_risk_inc`, with `n_posts == 0`,
        // YET posts `resting_posted_lots == 1` -> MUST reject `0x1775`!
        let slot_9120_r4 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ps.orders
                .iter()
                .position(|s| {
                    (s.flags & meridian_core::state::ORDER_FLAG_ACTIVE) != 0
                        && s.client_order_id == 9_120
                })
                .expect("order 9120 still resting") as u16
        };
        let tick_160_r4 = tick_163_r4b.saturating_sub(300).max(1);
        let batch_perp_cancel_gtc = pack_batch_update(
            &[CancelOrderArgs {
                order_slot_idx: slot_9120_r4,
                order_id: 9_120,
            }],
            &[],
            &[HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_160_r4,
                max_lots: 1,
                tif: TIF_GOOD_TIL_CANCELLED,
            }],
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P2-1] 0x41 Perp Cancel+GTC resting take under stale oracle MUST reject 0x1775",
            vec![
                (trader_a_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &batch_perp_cancel_gtc,
            MeridianError::OracleStaleOrInvalid,
        );

        // `[R4-P1-2]` Attack 1a (`0x40`): Maker-losing off-mark LinearPerp reducing close (`$172` vs `$163` mark)!
        // Taker (`risk_sol`, +5 -> 0) gains `+$45`, Maker (`sybil_b`, -5 -> 0) loses `-$45` during >300s outage!
        // MUST REJECT `0x1775` (cannot siphon equity out of matched maker under stale oracle!).
        let n_r4_maker_siphon_40 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0, // Sell 5 @ $172 against sybil_b's Bid 9_405
                is_no: 0,
                limit_price_bps: tick_172_r4,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-2] 0x40 Maker-losing off-mark Perp close ($172 vs $163) MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_maker_siphon_40],
            MeridianError::OracleStaleOrInvalid,
        );

        // `[R4-P1-2]` Attack 1b (`0x41`): Same Maker-losing off-mark LinearPerp close via `BatchUpdateMarket`!
        let batch_maker_siphon_41 = pack_batch_update(
            &[],
            &[],
            &[HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_172_r4,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            }],
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-2] 0x41 Maker-losing off-mark Perp close ($172 vs $163) MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
            ],
            &batch_maker_siphon_41,
            MeridianError::OracleStaleOrInvalid,
        );

        // `[R4-P2-1]` Attack 2 (`0x41`): Multi-Take risk-expanding batch (`Sell 3 @ $172`, then `Buy 2 @ $173`)!
        // Net position drops `+5 -> +4` & equity rises `+$7`, YET Take #2 opened new Perp risk & siphoned maker!
        let batch_multi_take_41 = pack_batch_update(
            &[],
            &[],
            &[
                HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: tick_172_r4,
                    max_lots: 3,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_173_r4,
                    max_lots: 2,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            ],
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P2-1] 0x41 Multi-take risk-expanding Perp batch under stale oracle MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
            ],
            &batch_multi_take_41,
            MeridianError::OracleStaleOrInvalid,
        );

        // `[R4-P1-2]` Attack 3 (`0x40` & `0x41`): Taker-losing `-8%` off-mark Perp close (`$150` vs `$163` mark)!
        // First owner-cancel `sybil_b`'s `$172` Bid `9_405` (allowed during outage) so `$150` Bid `9_406` is best bid.
        let n_sb_c9405 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::CancelOrder,
            &CancelOrderArgs {
                order_slot_idx: slot_9405_r4,
                order_id: 9_405,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] sybil_b owner-cancels $172 Bid 9_405 during outage",
            vec![
                (sybil_b_raw, true, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (sybil_b_margin_raw, false, true),
            ],
            &ix_buf[..n_sb_c9405],
        );
        let n_a2_c9120 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::CancelOrder,
            &CancelOrderArgs {
                order_slot_idx: slot_9120_r4,
                order_id: 9_120,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4] trader_a owner-cancels $162 Bid 9_120 during outage so $150 Bid 9_406 is best bid",
            vec![
                (trader_a_raw, true, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (margin_a2_raw, false, true),
            ],
            &ix_buf[..n_a2_c9120],
        );
        let n_r4_taker_siphon_40 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 0, // Sell 5 @ $150 (-8% below $163 mark) against sybil_b's Bid 9_406
                is_no: 0,
                limit_price_bps: tick_150_r4,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-2] 0x40 Taker-losing -8% off-mark Perp close ($150 vs $163) MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_taker_siphon_40],
            MeridianError::OracleStaleOrInvalid,
        );

        // Pure-USDC `0x40` & `0x41` Binary trades MUST SUCCEED during the `> 300s` SOL outage!
        let n_u1_buy_5 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 9_500,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P1-2] Pure-USDC 0x40 Binary trade succeeds during >300s SOL outage",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
            ],
            &ix_buf[..n_u1_buy_5],
        );
        let batch_u1_ok = pack_batch_update(
            &[],
            &[PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 3_000,
                qty_lots: 5,
                client_id: 9_410,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            }],
            &[HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 9_500,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            }],
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P1-2] Pure-USDC 0x41 Binary PostOnly+Take succeeds during >300s SOL outage",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
            ],
            &batch_u1_ok,
        );

        // (D) `[R4-P2-2]`: `0x42` allows flat debt-free SOL withdrawal during `> 300s` outage,
        //     while blocking `0x42` withdrawal when a Perp/position is active (`0x1775`)!
        let n_r4_wd_flat = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_SOL,
                amount: 2_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P2-2] 0x42 Flat debt-free SOL withdrawal succeeds during >300s SOL outage",
            vec![
                (flat_sol_raw, true, true),
                (global_raw, false, true),
                (flat_sol_margin_raw, false, true),
                (flat_sol_raw, true, true),
                (sol_vault_raw, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_r4_wd_flat],
        );
        assert_eq!(
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(flat_sol_margin_raw)].data)
                .sol_lamports,
            3_000_000_000,
            "[R4-P2-2] Flat account must withdraw 2 SOL cleanly during >300s outage!"
        );
        let n_r4_wd_flat_jito = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_JITOSOL,
                amount: 500_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P2-2] 0x42 Flat debt-free JitoSOL withdrawal succeeds during >300s SOL outage",
            vec![
                (flat_sol_raw, true, false),
                (global_raw, false, true),
                (flat_sol_margin_raw, false, true),
                (flat_sol_jito_raw, false, true),
                (jitosol_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_r4_wd_flat_jito],
        );
        assert_eq!(
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(flat_sol_margin_raw)].data)
                .jitosol_lamports,
            500_000_000,
            "[R4-P2-2] Flat account must withdraw 0.5 JitoSOL cleanly during >300s outage!"
        );
        let n_r4_wd_risk = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_SOL,
                amount: 1_000_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P2-2] 0x42 Active-Perp/SOL withdrawal under stale oracle MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, true),
                (global_raw, false, false),
                (risk_sol_margin_raw, false, true),
                (risk_sol_raw, true, true),
                (sol_vault_raw, false, true),
                (SYSTEM_PROGRAM_ID, false, false),
                (r4_dcr_mkt_raw, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_wd_risk],
            MeridianError::OracleStaleOrInvalid,
        );

        // (E) `[R4-P2-3]`: Third-party `0x10` cancel rejects under stale `> 300s` oracle (`0x1775`),
        //     while owner `0x10` cancel STILL SUCCEEDS!
        let n_r4_c10 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::CancelOrder,
            &CancelOrderArgs {
                order_slot_idx: slot_9401,
                order_id: 9_401,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P2-3] Third-party 0x10 cancel under stale oracle MUST reject 0x1775",
            vec![
                (attacker_raw, true, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_c10],
            MeridianError::OracleStaleOrInvalid,
        );
        let n_r4_c11 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::CancelUpToTick,
            &CancelUpToArgs {
                is_bid: 1,
                limit_tick_bps: 4_000,
                max_cancels: 4,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P2-3] Third-party 0x11 cancel-up-to under stale oracle MUST reject 0x1775",
            vec![
                (attacker_raw, true, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_c11],
            MeridianError::OracleStaleOrInvalid,
        );
        let n_r4_c12 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ReduceOrderQty,
            &ReduceOrderArgs {
                order_slot_idx: slot_9401,
                new_qty_lots: 8,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P2-3] Third-party 0x12 reduce-qty under stale oracle MUST reject 0x1775",
            vec![
                (attacker_raw, true, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_c12],
            MeridianError::OracleStaleOrInvalid,
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P2-3] Owner 0x10 cancel succeeds during >300s SOL outage",
            vec![
                (risk_sol_raw, true, false),
                (r4_dcr_mkt_raw, false, true),
                (r4_dcr_slab_raw, false, true),
                (risk_sol_margin_raw, false, true),
            ],
            &ix_buf[..n_r4_c10],
        );

        // (F) `[R4-P1-1]`: `0x21` & `0x22` DCR Margin-bond reject `0x1775` for SOL/Perp holder,
        //     while pure-USDC `0x21` & `0x22` SUCCEED during the `> 300s` SOL outage!
        let ev_r4 = [0xE4u8; 32];
        let dcr_att_r4 = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: r4_dcr_mkt_raw,
            resolution_spec_hash: spec_hash,
            evidence_hash: ev_r4,
            attestation_ts_s: 1_700_109_200,
            outcome_bps: 10_000,
        };
        put_ix_sysvar(
            &mut store,
            &[tee_keys[0], tee_keys[1], tee_keys[2]],
            &[[0xDDu8; 64]; 3],
            &dcr_att_r4.encode(),
        );
        let n_r4_dcr_prop = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::SubmitDcrFastTrack,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: ev_r4,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-1] 0x21 Margin-bond by SOL/Perp holder under stale oracle MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, true),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (r4_dcr_vault_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_dcr_prop],
            MeridianError::OracleStaleOrInvalid,
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P1-1] 0x21 Margin-bond by pure-USDC user succeeds during >300s SOL outage",
            vec![
                (pure_u1_raw, true, true),
                (global_raw, false, true),
                (r4_dcr_mkt_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (r4_dcr_vault_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (oob_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_dcr_prop],
        );
        let n_r4_dcr_chal = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ChallengeDcrProposal,
            &DcrChallengeArgs {
                counter_outcome_bps: 5_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[R4-P1-1] 0x22 Margin-bond by SOL/Perp holder under stale oracle MUST reject 0x1775",
            vec![
                (risk_sol_raw, true, true),
                (global_raw, false, false),
                (r4_dcr_mkt_raw, false, true),
                (risk_sol_margin_raw, false, true),
                (r4_dcr_vault_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_dcr_chal],
            MeridianError::OracleStaleOrInvalid,
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P1-1] 0x22 Margin-bond by pure-USDC user succeeds during >300s SOL outage",
            vec![
                (pure_u2_raw, true, true),
                (global_raw, false, true),
                (r4_dcr_mkt_raw, false, true),
                (pure_u2_margin_raw, false, true),
                (r4_dcr_vault_raw, false, true),
            ],
            &ix_buf[..n_r4_dcr_chal],
        );

        // (G) `[R4-P2-4]`: SBF `0x20` Step 4b multi-slot Collar unwind breaks after Slot 0 clears debt!
        mollusk.sysvars.clock.unix_timestamp = 1_700_109_210;
        let lazer_140_r4b = build_lazer_message(1_700_109_210_000_000, 6, 163_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_140_r4b);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P2-4] 0x02 Refresh oracle @ 1_700_109_210",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );
        for fl_bps in [3_000u16, 3_500u16] {
            let n_cz_col = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::OpenTranchedCollar,
                &TranchedCollarArgs {
                    lots: 20,
                    floor_bps: fl_bps,
                    limit_price_bps: 9_500,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut store,
                "[R4-P2-4] collar_z opens 20-lot Tranched Collar slot",
                vec![
                    (collar_z_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (collar_z_margin_raw, false, true),
                    (tail_raw, false, true),
                ],
                &ix_buf[..n_cz_col],
            );
        }
        let (cz_slot_0, cz_slot_1) = {
            let mcz = bytemuck::from_bytes_mut::<MarginAccount>(
                &mut store.get_mut(&to_pk(collar_z_margin_raw)).unwrap().data,
            );
            assert_eq!(mcz.active_outcome_mask.count_ones(), 2);
            let active_slots: Vec<usize> = mcz
                .outcome_positions
                .iter()
                .enumerate()
                .filter(|(_, o)| o.is_active != 0 && o.yes_lots == 20)
                .map(|(i, _)| i)
                .collect();
            assert_eq!(active_slots.len(), 2);
            // Set small negative USDC debt (-$1.00) strictly cleared by first Collar slot unwind!
            mcz.usdc_balance_micro = -1_000_000;
            (active_slots[0], active_slots[1])
        };
        let n_r4_liq_cz = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::LiquidatePartialSpan,
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100, // Enough to unwind both slots if loop did not break!
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_r4_collar_break = exec_ok(
            &mollusk,
            &mut store,
            "[R4-P2-4 SBF] 0x20 Multi-slot Collar unwind breaks after first slot clears debt",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (collar_z_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (mlp_raw, false, true),
                (tail_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_r4_liq_cz],
        );
        assert!(
            cu_r4_collar_break < 200_000,
            "[R4-P2-4 SBF] Multi-slot Collar break CU ({cu_r4_collar_break}) exceeded 200k!"
        );
        {
            let mcz: &MarginAccount =
                bytemuck::from_bytes(&store[&to_pk(collar_z_margin_raw)].data);
            assert!(
                mcz.usdc_balance_micro >= 0,
                "[R4-P2-4 SBF] First Collar slot unwind must clear negative USDC debt! got {}",
                mcz.usdc_balance_micro
            );
            assert!(
                mcz.outcome_positions[cz_slot_0].yes_lots > 0
                    && mcz.outcome_positions[cz_slot_0].yes_lots < 20,
                "[Obs-2 SBF] First Collar slot must unwind ONLY ceil(|debt|/per_lot_refund) lots! got {}",
                mcz.outcome_positions[cz_slot_0].yes_lots
            );
            assert_eq!(mcz.outcome_positions[cz_slot_0].is_active, 1);
            assert_eq!(
                mcz.outcome_positions[cz_slot_1].yes_lots, 20,
                "[R4-P2-4 SBF] Second Collar slot MUST remain completely untouched after first slot clears debt!"
            );
            assert_eq!(mcz.outcome_positions[cz_slot_1].is_active, 1);
        }

        // =========================================================================
        // GATE 3 (4 KILL-SHOTS + [Obs-1..4]) ON REAL SBF `meridian_program.so`
        // =========================================================================
        // (1) [Obs-3] Reject LinearPerp + RESOLUTION_NON_PARAMETRIC_DCR in 0x01 on SBF!
        let mk_prog_acct = |sz: usize| Account {
            lamports: 100_000_000,
            data: vec![0u8; sz],
            owner: prog_id,
            executable: false,
            rent_epoch: 0,
        };
        let (bad99_mkt_raw, bad99_mkt_b) = derive_pda(
            &[meridian_core::SEED_MARKET_STATE, &99u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (bad99_slab_raw, bad99_slab_b) =
            derive_pda(&[meridian_core::SEED_SLAB, &99u16.to_le_bytes()], &ID).unwrap();
        let (bad99_vault_raw, bad99_vault_b) = derive_pda(
            &[meridian_core::SEED_MARKET_VAULT, &99u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        store.insert(to_pk(bad99_mkt_raw), mk_prog_acct(MARKET_STATE_SIZE));
        store.insert(to_pk(bad99_slab_raw), mk_prog_acct(ORDERBOOK_SLAB_SIZE));
        store.insert(
            to_pk(bad99_vault_raw),
            make_spl_token_acct(usdc_mint_raw, global_raw, 0),
        );
        let n_obs3 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 99,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: bad99_mkt_b,
                vault_bump: bad99_vault_b,
                slab_bump: bad99_slab_b,
                _pad0: [0x10, 0x27, 0x00],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 14_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[Obs-3 SBF] 0x01 LinearPerp + RESOLUTION_NON_PARAMETRIC_DCR MUST reject",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (bad99_mkt_raw, false, true),
                (bad99_slab_raw, false, true),
                (bad99_vault_raw, false, true),
            ],
            &ix_buf[..n_obs3],
            MeridianError::InvalidLeverageParameters,
        );

        // (2) Kill-Shot #2 SBF: 100% JitoSOL/SOL ($0 idle USDC) Binary `pm-AMM` trade + [G3-P0-4] & [G3-P1-5]!
        // First prove [G3-P1-5] on SBF: posting a healthy 100% JitoSOL resting Binary bid
        // (`usdc < 0, locked == -usdc`, realized cash == 0) MUST NOT be seized by `0x20`!
        let n_jito_rest = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 3_000,
                qty_lots: 10,
                client_id: 9_599,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[G3-P1-5 SBF] 0x30 flat_sol posts healthy 100% JitoSOL resting Binary bid",
            vec![
                (flat_sol_raw, true, false),
                (global_raw, false, false),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (flat_sol_margin_raw, false, true),
            ],
            &ix_buf[..n_jito_rest],
        );
        {
            let mfs: &MarginAccount =
                bytemuck::from_bytes(&store[&to_pk(flat_sol_margin_raw)].data);
            assert!(mfs.usdc_balance_micro < 0 && mfs.locked_order_usdc_micro > 0);
            assert_eq!(
                mfs.usdc_balance_micro + mfs.locked_order_usdc_micro as i64,
                0
            );
        }
        let n_liq_jito_rest = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::LiquidatePartialSpan,
            &LiquidateArgs {
                target_group: 0,
                max_lots: 10,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P1-5 SBF] 0x20 MUST NOT seize healthy 100% JitoSOL resting Binary bid",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (flat_sol_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (mlp_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_liq_jito_rest],
            MeridianError::AccountHealthy,
        );
        let jito_rest_slot = {
            let s: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(oob_slab_raw)].data);
            s.orders
                .iter()
                .enumerate()
                .find(|(_, sl)| {
                    (sl.flags & meridian_core::state::ORDER_FLAG_ACTIVE) != 0
                        && sl.client_order_id == 9_599
                })
                .map(|(i, _)| i as u16)
                .expect("flat_sol resting bid slot must exist")
        };
        let n_cancel_jito_rest = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::CancelOrder,
            &CancelOrderArgs {
                order_slot_idx: jito_rest_slot,
                order_id: 9_599,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[G3-P1-5 SBF] 0x10 flat_sol cancels resting Binary bid cleanly",
            vec![
                (flat_sol_raw, true, false),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (flat_sol_margin_raw, false, true),
            ],
            &ix_buf[..n_cancel_jito_rest],
        );

        let n_jito_bin = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 9_500,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        // [G3-P0-4 SBF]: Increasing realized borrowed USDC with read-only `global_raw` MUST revert!
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P0-4 SBF] 0x40 realized USDC borrow with read-only global_raw MUST reject",
            vec![
                (flat_sol_raw, true, false),
                (global_raw, false, false),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (flat_sol_margin_raw, false, true),
            ],
            &ix_buf[..n_jito_bin],
            MeridianError::InsufficientVaultLiquidity,
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #2 SBF] 0x40 Binary pm-AMM trade with $0 idle USDC (100% JitoSOL/SOL)",
            vec![
                (flat_sol_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (flat_sol_margin_raw, false, true),
            ],
            &ix_buf[..n_jito_bin],
        );
        assert!(
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(flat_sol_margin_raw)].data)
                .usdc_balance_micro
                < 0,
            "[Kill-Shot #2 SBF] flat_sol paid Binary pm-AMM trade using JitoSOL/SOL backing!"
        );
        assert!(
            bytemuck::from_bytes::<GlobalConfig>(&store[&to_pk(global_raw)].data)
                .total_borrowed_usdc_micro()
                > 0,
            "[G3-P0-4 SBF] GlobalConfig must track realized borrowed USDC!"
        );

        // (3) Kill-Shot #3A SBF: HumidiFi-style 0-CU Intrusive OraclePegged Ask on `g26_perp_mkt_raw`
        // First ensure `pure_u1` posts an OraclePegged Ask (+5 ticks above mark), then `0x02` moves
        // SOL from $140 -> $142, and `pure_u2` fills at $142.05 with 0 maker cancel/replace txs!
        let n_peg_ask = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 0,
                qty_lots: 2,
                client_id: 9_501,
                flags: meridian_core::state::ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 5,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #3A SBF] 0x30 Place 0-CU OraclePegged Ask (+5 ticks)",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
            ],
            &ix_buf[..n_peg_ask],
        );
        assert_eq!(
            bytemuck::from_bytes::<OrderbookSlab>(&store[&to_pk(g26_perp_slab_raw)].data)
                .header
                .oracle_peg_count(),
            1
        );
        mollusk.sysvars.clock.unix_timestamp = 1_700_109_220;
        let lazer_142 = build_lazer_message(1_700_109_220_000_000, 6, 142_000_000, 10);
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_142);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #3A SBF] 0x02 Move SOL $140 -> $142 (0-CU OraclePegged reprice!)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );
        let tick_14210 = {
            let ps: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(g26_perp_slab_raw)].data);
            ((142_100_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64))
                - ps.header.base_global_tick)
                .clamp(1, 9_998) as u16
        };
        let n_take_peg = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_14210,
                max_lots: 2,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #3A SBF] 0x40 Fill repriced OraclePegged Ask @ $142.05",
            vec![
                (pure_u2_raw, true, false),
                (global_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (g26_perp_slab_raw, false, true),
                (pure_u2_margin_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
            ],
            &ix_buf[..n_take_peg],
        );
        assert_eq!(
            bytemuck::from_bytes::<OrderbookSlab>(&store[&to_pk(g26_perp_slab_raw)].data)
                .header
                .oracle_peg_count(),
            0
        );

        // (4) Kill-Shot #1 + #3B SBF: Contingent Perp (`0x01` ext) + DFBA (`0x41` multi-signer) + `0x44 SettleContingentPerp`!
        let (c8_mkt_raw, c8_mkt_b) = derive_pda(
            &[meridian_core::SEED_MARKET_STATE, &8u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (c8_slab_raw, c8_slab_b) =
            derive_pda(&[meridian_core::SEED_SLAB, &8u16.to_le_bytes()], &ID).unwrap();
        let (c8_vault_raw, c8_vault_b) = derive_pda(
            &[meridian_core::SEED_MARKET_VAULT, &8u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        store.insert(to_pk(c8_mkt_raw), mk_prog_acct(MARKET_STATE_SIZE));
        store.insert(to_pk(c8_slab_raw), mk_prog_acct(ORDERBOOK_SLAB_SIZE));
        store.insert(
            to_pk(c8_vault_raw),
            make_spl_token_acct(usdc_mint_raw, global_raw, 0),
        );

        // Link Market #8 (`SOL-PERP | IF Market #7 (r4_dcr) == YES`, target = Market #6 `g26_perp`)
        let mut init_c8_buf = [0u8; 128];
        let n_base_c8 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 8,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: 0,
                bump: c8_mkt_b,
                vault_bump: c8_vault_b,
                slab_bump: c8_slab_b,
                _pad0: [0x10, 0x27, 0x00],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 142,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
            &mut init_c8_buf,
        )
        .unwrap();
        // Append 5-byte ContingentPerpInitExt: event_market_id=7 (r4_dcr), trigger=YES(1), target_perp=6 (g26_perp)
        init_c8_buf[n_base_c8..n_base_c8 + 2].copy_from_slice(&7u16.to_le_bytes());
        init_c8_buf[n_base_c8 + 2] = meridian_core::payloads::CONTINGENT_TRIGGER_YES;
        init_c8_buf[n_base_c8 + 3..n_base_c8 + 5].copy_from_slice(&6u16.to_le_bytes());
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #1 SBF] 0x01 Init Contingent Perp #8 (SOL-PERP | IF Mkt#7 == YES)",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
                (c8_vault_raw, false, true),
            ],
            &init_c8_buf[..n_base_c8 + 5],
        );
        // Post 20-lot OraclePegged MM bid (-10 ticks) on `c8_slab` so `0x02` measures real live `D_eff(t)`!
        let n_c8_peg = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 0,
                qty_lots: 20,
                client_id: 9_508,
                flags: meridian_core::state::ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_POST_ONLY,
                peg_or_ttl: -10,
            },
            &mut ix_buf,
        )
        .unwrap();
        // [G3-P0-2 SBF]: While `r4_dcr_mkt_raw` is still `MARKET_STATUS_DISPUTED` from Round-4,
        // `0x30` on Contingent Perp #8 MUST reject with `MarketNotActive`!
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P0-2 SBF] 0x30 on Contingent Perp while event is DISPUTED MUST reject MarketNotActive",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, false),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
            ],
            &ix_buf[..n_c8_peg],
            MeridianError::MarketNotActive,
        );
        // Activate `r4_dcr_mkt_raw` (`MARKET_STATUS_ACTIVE`) so pre-resolution Contingent Perp trading succeeds!
        {
            let m7 = bytemuck::from_bytes_mut::<MarketState>(
                &mut store.get_mut(&to_pk(r4_dcr_mkt_raw)).unwrap().data,
            );
            m7.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
        }
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #1+#3A SBF] 0x30 Post 20-lot OraclePegged Bid on Contingent Perp #8",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, false),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
            ],
            &ix_buf[..n_c8_peg],
        );
        put_ix_sysvar(&mut store, &[lazer_signer], &[[0xCCu8; 64]], &lazer_142);
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #1 SBF] 0x02 Sync Lazer ($142) on Contingent Perp #8",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
            ],
            &sync_ix[..n_sync_200],
        );

        // DFBA (0x41) multi-signer uniform clearing between pure_u1 (Buy 4) and pure_u2 (Sell 4) on Contingent Perp #8!
        let (c8_hi, c8_lo) = {
            let cs: &OrderbookSlab = bytemuck::from_bytes(&store[&to_pk(c8_slab_raw)].data);
            let tz = cs.header.tick_size_micro_usdc.max(1) as i64;
            (
                ((143_000_000i64 / tz) - cs.header.base_global_tick).clamp(1, 9_998) as u16,
                ((141_000_000i64 / tz) - cs.header.base_global_tick).clamp(1, 9_998) as u16,
            )
        };
        let dfba_c8_ix = pack_batch_update(
            &[],
            &[],
            &[
                HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: c8_hi,
                    max_lots: 4,
                    tif: TIF_IMMEDIATE_OR_CANCEL, // slot 0 (pure_u1)
                },
                HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: c8_lo,
                    max_lots: 4,
                    tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL, // slot 1 (pure_u2)
                },
            ],
        );
        // Without pure_u2 co-signing -> MUST reject UnauthorizedCaller!
        exec_err_custom(
            &mollusk,
            &store,
            "[Kill-Shot #3B SBF] 0x41 DFBA without co-signer MUST reject UnauthorizedCaller",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, false),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (pure_u2_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
            ],
            &dfba_c8_ix,
            MeridianError::UnauthorizedCaller,
        );
        // With pure_u2 co-signing -> uniform DFBA match clears 4 lots cleanly!
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "[Kill-Shot #3B SBF] 0x41 DFBA co-signed uniform match (4 lots @ $142)",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, true),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (pure_u2_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
                (pure_u2_raw, true, false),
            ],
            &dfba_c8_ix,
        );

        // Mark r4_dcr (Market #7) RESOLVED YES (10_000 bps) -> [G3-P0-2] MUST block post-resolution 0x30/0x40/0x41!
        {
            let m7 = bytemuck::from_bytes_mut::<MarketState>(
                &mut store.get_mut(&to_pk(r4_dcr_mkt_raw)).unwrap().data,
            );
            m7.resolved_outcome_bps = 10_000;
            m7.market_status = meridian_core::state::MARKET_STATUS_RESOLVED;
        }
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P0-2 SBF] 0x30 on Contingent Perp after event resolved MUST reject MarketNotActive",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, false),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
            ],
            &ix_buf[..n_c8_peg],
            MeridianError::MarketNotActive,
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P0-2 SBF] 0x41 DFBA on Contingent Perp after event resolved MUST reject MarketNotActive",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, false),
                (c8_mkt_raw, false, true),
                (c8_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (pure_u2_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
                (oob_mkt_raw, false, false),
                (r4_dcr_mkt_raw, false, false),
                (pure_u2_raw, true, false),
            ],
            &dfba_c8_ix,
            MeridianError::MarketNotActive,
        );
        // Activate Contingent Perp #8 via 0x44 on SBF!
        let n_settle_44 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::SettleContingentPerp,
            &meridian_core::payloads::SettleContingentPerpArgs {
                contingent_market_id: 8,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_44 = exec_ok(
            &mollusk,
            &mut store,
            "0x44 SettleContingentPerp",
            vec![
                (admin_raw, true, false),
                (c8_mkt_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (pure_u1_margin_raw, false, true),
                (g26_perp_mkt_raw, false, true),
                (c8_slab_raw, false, true),
            ],
            &ix_buf[..n_settle_44],
        );
        let _ = exec_ok(
            &mollusk,
            &mut store,
            "0x44 SettleContingentPerp (counterparty)",
            vec![
                (admin_raw, true, false),
                (c8_mkt_raw, false, true),
                (r4_dcr_mkt_raw, false, false),
                (pure_u2_margin_raw, false, true),
                (g26_perp_mkt_raw, false, true),
            ],
            &ix_buf[..n_settle_44],
        );
        assert_eq!(
            bytemuck::from_bytes::<OrderbookSlab>(&store[&to_pk(c8_slab_raw)].data)
                .header
                .oracle_peg_count(),
            0,
            "[Kill-Shot #1 SBF] 0x44 must auto-cancel resting OraclePegged bid on contingent slab!"
        );
        cu_log.push((0x44, "SettleContingentPerp", cu_44));

        // (5) Kill-Shot #4 SBF: Permissionless `0x24 LiquidateCollarStop` on `collar_z`'s cz_slot_1!
        // First prove [G3-P1-10] on SBF: single-slot mark drop without VWAP confirmation rejects!
        {
            let om = bytemuck::from_bytes_mut::<MarketState>(
                &mut store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
            );
            om.mark_price_q64 = meridian_core::AlignedI128::from_i128((3_600i128 << 64) / 10_000);
            om.vwap_den_300s = 100;
            om.vwap_price_300s_bps = 5_000;
        }
        let n_stop_24 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::LiquidateCollarStop,
            &meridian_core::payloads::LiquidateCollarStopArgs {
                outcome_slot_idx: cz_slot_1 as u8,
                _pad: 0,
                max_lots: 20,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P1-10 SBF] 0x24 flash drop without VWAP confirmation MUST reject AccountHealthy",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (collar_z_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (tail_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_stop_24],
            MeridianError::AccountHealthy,
        );
        {
            let om = bytemuck::from_bytes_mut::<MarketState>(
                &mut store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
            );
            om.vwap_price_300s_bps = 3_600;
        }
        let cu_24 = exec_ok(
            &mollusk,
            &mut store,
            "0x24 LiquidateCollarStop",
            vec![
                (sybil_b_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (collar_z_margin_raw, false, true),
                (sybil_b_margin_raw, false, true),
                (tail_raw, false, true),
                (g26_perp_mkt_raw, false, false),
            ],
            &ix_buf[..n_stop_24],
        );
        assert_eq!(
            bytemuck::from_bytes::<MarginAccount>(&store[&to_pk(collar_z_margin_raw)].data)
                .outcome_positions[cz_slot_1]
                .yes_lots,
            0,
            "[Kill-Shot #4 SBF] 0x24 LiquidateCollarStop must unwind breached collar slot!"
        );
        cu_log.push((0x24, "LiquidateCollarStop", cu_24));

        // (6) [G3-P1-2 SBF]: Co-signed `0x41` `taker_slot >= 1` (`flat_sol`, holds SOL + neg USDC)
        // executing a pure `pm-AMM` fill (`clob_filled_lots == 0`) while SOL oracle is stale MUST reject!
        mollusk.sysvars.clock.unix_timestamp += 400;
        let stale_cosign_pmamm_ix = pack_batch_update(
            &[],
            &[],
            &[HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 9_500,
                max_lots: 1,
                tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL, // taker_slot = 1 (flat_sol_margin_raw)
            }],
        );
        exec_err_custom(
            &mollusk,
            &store,
            "[G3-P1-2 SBF] 0x41 co-signed taker_slot>=1 pure pm-AMM fill with stale SOL MUST reject",
            vec![
                (pure_u1_raw, true, false),
                (global_raw, false, true),
                (oob_mkt_raw, false, true),
                (oob_slab_raw, false, true),
                (pure_u1_margin_raw, false, true),
                (flat_sol_margin_raw, false, true),
                (g26_perp_mkt_raw, false, false),
                (flat_sol_raw, true, false),
            ],
            &stale_cosign_pmamm_ix,
            MeridianError::OracleStaleOrInvalid,
        );
        mollusk.sysvars.clock.unix_timestamp -= 400;

        // (7) [G3-P1-3 SBF] Binary `OraclePegged` 64-capped-head worst-case CU benchmark on real SBF:
        // Saturate `oob_slab_raw` with 64 escrow-capped Buy-YES OraclePegged heads (cap=3_650 @ +50 offset)
        // followed by 1 unshadowed Buy-YES OraclePegged order (cap=7_000 @ +10 offset when mark=6_800),
        // then sweep via `0x40` on real SBF and assert exact fill at 6_810 bps + CU < 120_000!
        {
            let mut peg_store = store.clone();
            let oob_id =
                bytemuck::from_bytes::<MarketState>(&peg_store[&to_pk(oob_mkt_raw)].data).market_id;
            {
                let om = bytemuck::from_bytes_mut::<MarketState>(
                    &mut peg_store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
                );
                om.mark_price_q64 =
                    meridian_core::AlignedI128::from_i128((3_600i128 << 64) / 10_000);
                om.amm_l_eff_q64 = meridian_core::AlignedI128::from_i128(0); // isolate pure CLOB+Pegged sweep
                let slab = bytemuck::from_bytes_mut::<OrderbookSlab>(
                    &mut peg_store.get_mut(&to_pk(oob_slab_raw)).unwrap().data,
                );
                meridian_core::slab::initialize_slab_in_place_with_tick_size(
                    slab,
                    oob_mkt_raw,
                    oob_id,
                    meridian_core::state::INSTRUMENT_BINARY_OUTCOME,
                    0,
                    slab.header.bump,
                    100,
                );
                let mm = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut peg_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let mm_bump = mm.bump;
                *mm = bytemuck::Zeroable::zeroed();
                mm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                mm.owner = pure_u1_raw;
                mm.bump = mm_bump;
                mm.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                mm.usdc_balance_micro = 50_000_000_000;
                let taker_m = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut peg_store.get_mut(&to_pk(pure_u2_margin_raw)).unwrap().data,
                );
                let tk_bump = taker_m.bump;
                *taker_m = bytemuck::Zeroable::zeroed();
                taker_m.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                taker_m.owner = pure_u2_raw;
                taker_m.bump = tk_bump;
                taker_m.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u2_margin_raw[0..8].try_into().unwrap(),
                ));
                taker_m.usdc_balance_micro = 50_000_000_000;
                let om_ref = bytemuck::from_bytes::<MarketState>(&store[&to_pk(oob_mkt_raw)].data);
                let t_slot = taker_m.find_or_alloc_outcome_slot(om_ref).unwrap();
                taker_m.outcome_positions[t_slot].yes_lots = 100;
                taker_m.sync_active_masks();
            }
            // Place 64 capped Buy-YES OraclePegged orders at mark=3_600 (+50 bps -> cap=3_650)
            for k in 0u64..64 {
                let n_peg = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 1,
                        is_no: 0,
                        price_bps: 0,
                        qty_lots: 1,
                        client_id: 90_000 + k,
                        flags: meridian_core::state::ORDER_FLAG_ORACLE_PEGGED
                            | ORDER_FLAG_POST_ONLY,
                        peg_or_ttl: 50,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut peg_store,
                    "0x30 64-capped-head OraclePegged seed",
                    vec![
                        (pure_u1_raw, true, false),
                        (global_raw, false, false),
                        (oob_mkt_raw, false, true),
                        (oob_slab_raw, false, true),
                        (pure_u1_margin_raw, false, true),
                    ],
                    &ix_buf[..n_peg],
                );
            }
            // Raise mark to 6_800 and place 1 unshadowed Buy-YES OraclePegged at +10 bps (cap=6_810, behind the 64 +50 heads!)
            {
                let om = bytemuck::from_bytes_mut::<MarketState>(
                    &mut peg_store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
                );
                om.mark_price_q64 =
                    meridian_core::AlignedI128::from_i128((6_800i128 << 64) / 10_000);
            }
            let n_unsh = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 0,
                    qty_lots: 5,
                    client_id: 99_999,
                    flags: meridian_core::state::ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 10,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut peg_store,
                "0x30 unshadowed OraclePegged bid behind 64 capped heads",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_unsh],
            );
            let n_swp = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 6_000, // Only fills if best_pegged_quote scans past all 64 capped 3_650 heads!
                    max_lots: 5,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let cu_64peg = exec_ok(
                &mollusk,
                &mut peg_store,
                "[G3-P1-3 SBF] 0x40 sweep past 64 capped Binary OraclePegged heads",
                vec![
                    (pure_u2_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u2_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_swp],
            );
            let taker_after =
                bytemuck::from_bytes::<MarginAccount>(&peg_store[&to_pk(pure_u2_margin_raw)].data);
            let t_yes_after = taker_after
                .outcome_positions
                .iter()
                .find(|o| o.is_active != 0 && o.market_id == oob_id)
                .map_or(0, |o| o.yes_lots);
            assert_eq!(
                t_yes_after, 95,
                "[G3-P1-3 SBF] 0x40 must scan past 64 capped heads and fill 5 lots at 6810 bps!"
            );
            assert!(
                cu_64peg < 120_000,
                "[G3-P1-3 SBF] 64-capped-head sweep CU ({cu_64peg}) must stay well below 200k budget!"
            );
            println!(
                "  [G3-P1-3 SBF] 64-capped-head Binary OraclePegged 0x40 sweep: {} CUs (PASS)",
                cu_64peg
            );
        }

        // (8) [G3-P0-1 SBF] Underwater unresolved Event-Contingent Perp `0x20` liquidation
        //     with `$0` collateral + `0x44` VOID with optional `GlobalConfig` reconciliation!
        {
            let mut cp_store = store.clone();
            let mlp_eq_pre =
                bytemuck::from_bytes::<LiquidityVault>(&cp_store[&to_pk(mlp_raw)].data)
                    .total_equity_micro_usdc;
            let c8_id =
                bytemuck::from_bytes::<MarketState>(&cp_store[&to_pk(c8_mkt_raw)].data).market_id;
            {
                let ev = bytemuck::from_bytes_mut::<MarketState>(
                    &mut cp_store.get_mut(&to_pk(r4_dcr_mkt_raw)).unwrap().data,
                );
                ev.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                let cm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut cp_store.get_mut(&to_pk(c8_mkt_raw)).unwrap().data,
                );
                cm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                cm.mark_price_q64 = meridian_core::AlignedI128::from_i128(150_000_000i128 << 64);
                cm.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;
                let ee = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut cp_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let ee_bump = ee.bump;
                *ee = bytemuck::Zeroable::zeroed();
                ee.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                ee.owner = sybil_a_raw;
                ee.bump = ee_bump;
                ee.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                let ps = ee.find_or_alloc_perp_slot(c8_id, 0).unwrap();
                ee.perp_positions[ps].base_lots = 10;
                ee.perp_positions[ps].quote_entry_micro_usdc = -2_000_000_000;
                ee.sync_active_masks();
                let liq = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut cp_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let liq_bump = liq.bump;
                *liq = bytemuck::Zeroable::zeroed();
                liq.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                liq.owner = pure_u1_raw;
                liq.bump = liq_bump;
                liq.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                liq.usdc_balance_micro = 50_000_000_000;
            }
            let n_liq_cp = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::LiquidatePartialSpan,
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 10,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut cp_store,
                "[G3-P0-1 SBF] 0x20 underwater unresolved Contingent Perp ($0 coll)",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, true),
                    (c8_mkt_raw, false, true),
                    (c8_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (mlp_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_liq_cp],
            );
            let mlp_eq_post =
                bytemuck::from_bytes::<LiquidityVault>(&cp_store[&to_pk(mlp_raw)].data)
                    .total_equity_micro_usdc;
            assert_eq!(
                mlp_eq_post, mlp_eq_pre,
                "[G3-P0-1 SBF] 0x20 on underwater unresolved Contingent Perp MUST NOT touch BackstopMlpVault!"
            );
            let ee_post =
                bytemuck::from_bytes::<MarginAccount>(&cp_store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(ee_post.usdc_balance_micro, 0);
            assert_eq!(ee_post.perp_positions[0].base_lots, 0);
            assert_eq!(ee_post.perp_positions[0].quote_entry_micro_usdc, 0);
            assert_eq!(ee_post.perp_positions[0].realized_pnl_micro, -500_000_000);
            assert!(ee_post.is_contingent_perp_slot(0));
            assert_eq!(ee_post.perp_positions[0].is_active, 1);

            {
                let ev = bytemuck::from_bytes_mut::<MarketState>(
                    &mut cp_store.get_mut(&to_pk(r4_dcr_mkt_raw)).unwrap().data,
                );
                ev.market_status = meridian_core::state::MARKET_STATUS_RESOLVED;
                ev.resolved_outcome_bps = 0;
            }
            let n_void_44 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SettleContingentPerp,
                &meridian_core::payloads::SettleContingentPerpArgs {
                    contingent_market_id: c8_id,
                },
                &mut ix_buf,
            )
            .unwrap();
            // `[G3.5-P1-1]` SBF: `0x44` MUST reject omitted, read-only, OR wrong-discriminator 512B LiquidityVault
            // whenever `post_debt_cents != pre_debt_cents`!
            exec_err(
                &mollusk,
                &cp_store,
                "[G3.5-P1-1 SBF] 0x44 VOID omitting GlobalConfig on debt change MUST reject",
                vec![
                    (pure_u1_raw, true, false),
                    (c8_mkt_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                    (sybil_a_margin_raw, false, true),
                ],
                &ix_buf[..n_void_44],
            );
            exec_err(
                &mollusk,
                &cp_store,
                "[G3.5-P1-1 SBF] 0x44 VOID with read-only GlobalConfig on debt change MUST reject",
                vec![
                    (pure_u1_raw, true, false),
                    (c8_mkt_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                    (sybil_a_margin_raw, false, true),
                    (global_raw, false, false),
                ],
                &ix_buf[..n_void_44],
            );
            exec_err(
                &mollusk,
                &cp_store,
                "[G3.5-P1-1 SBF] 0x44 VOID passing 512B LiquidityVault instead of GlobalConfig MUST reject",
                vec![
                    (pure_u1_raw, true, false),
                    (c8_mkt_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                    (sybil_a_margin_raw, false, true),
                    (mlp_raw, false, true),
                ],
                &ix_buf[..n_void_44],
            );
            let pre_b44 = bytemuck::from_bytes::<GlobalConfig>(&cp_store[&to_pk(global_raw)].data)
                .total_borrowed_usdc_cents();
            {
                let g_mut = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut cp_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g_mut.set_total_borrowed_usdc_cents(pre_b44.saturating_add(50_000));
            }
            let _ = exec_ok(
                &mollusk,
                &mut cp_store,
                "[G3.5-P1-1 SBF] 0x44 VOID with writable GlobalConfig reconciles debt",
                vec![
                    (pure_u1_raw, true, false),
                    (c8_mkt_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                    (sybil_a_margin_raw, false, true),
                    (global_raw, false, true),
                ],
                &ix_buf[..n_void_44],
            );
            let ee_void =
                bytemuck::from_bytes::<MarginAccount>(&cp_store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(ee_void.usdc_balance_micro, 0);
            assert_eq!(ee_void.active_perp_mask, 0);
            assert_eq!(ee_void.realized_borrowed_usdc_micro(), 0);
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&cp_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                pre_b44,
                "[G3.5-P1-1 SBF] 0x44 VOID must decrement GlobalConfig total_borrowed_usdc_cents by exact 50_000 cents!"
            );
        }

        // (9) GATE 3.6 SURGICAL SEAL SBF REGRESSIONS (`[G3.5-P1-2..P1-5]`, `[G3.5-P2-3]`, `[G3.5-P2-4]`)
        {
            // (9a) `[G3.5-P1-2]` & `[G3.5-P2-4]`: `0x42` USDC repayment with read-only GlobalConfig
            //      MUST reject when `cur_borrowed > 0`, AND `0x05` Backstop MLP deposit with read-only
            //      GlobalConfig MUST reject! Both succeed with writable GlobalConfig!
            let mut p12_store = store.clone();
            {
                let m = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p12_store.get_mut(&to_pk(pure_u2_margin_raw)).unwrap().data,
                );
                let mb = m.bump;
                *m = bytemuck::Zeroable::zeroed();
                m.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                m.owner = pure_u2_raw;
                m.bump = mb;
                m.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u2_margin_raw[0..8].try_into().unwrap(),
                ));
                m.jitosol_lamports = 10_000_000_000;
                m.usdc_balance_micro = -5_000_000; // -$5.00 borrowed (500 cents)
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p12_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(100_000);
                g.set_total_borrowed_usdc_cents(500);
                // Ensure pure_u2 SPL USDC token account has plenty of tokens
                let ata = &mut p12_store.get_mut(&to_pk(pure_u2_usdc_raw)).unwrap().data;
                ata[64..72].copy_from_slice(&100_000_000u64.to_le_bytes());
            }
            let n_repay_42 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
                &CollateralArgs {
                    is_deposit: 1,
                    asset_id: ASSET_USDC,
                    amount: 5_000_000,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err(
                &mollusk,
                &p12_store,
                "[G3.5-P1-2 SBF] 0x42 debt-decrement repayment with read-only GlobalConfig MUST reject",
                vec![
                    (pure_u2_raw, true, false),
                    (global_raw, false, false),
                    (pure_u2_margin_raw, false, true),
                    (pure_u2_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_repay_42],
            );
            let _ = exec_ok(
                &mollusk,
                &mut p12_store,
                "[G3.5-P1-2 SBF] 0x42 debt-decrement repayment with writable GlobalConfig reconciles debt",
                vec![
                    (pure_u2_raw, true, false),
                    (global_raw, false, true),
                    (pure_u2_margin_raw, false, true),
                    (pure_u2_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_repay_42],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&p12_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                0,
                "[G3.5-P1-2 SBF] 0x42 USDC repayment must decrement total_borrowed_usdc_cents to 0!"
            );

            // `0x05` Backstop MLP deposit with read-only GlobalConfig MUST reject, writable succeeds!
            let mlp_bump_cur =
                bytemuck::from_bytes::<LiquidityVault>(&p12_store[&to_pk(mlp_raw)].data).bump;
            let n_fund_05 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitOrFundLiquidityVault,
                &meridian_core::payloads::InitOrFundVaultArgs {
                    vault_kind: meridian_core::state::VAULT_KIND_BACKSTOP_MLP,
                    bump: mlp_bump_cur,
                    market_id: 0,
                    max_single_market_cap_bps: 200,
                    max_group_cap_bps: 600,
                    max_utilization_bps: 8_000,
                    cooldown_seconds: 0,
                    deposit_amount_micro_usdc: 10_000_000,
                },
                &mut ix_buf,
            )
            .unwrap();
            let float_pre_05 =
                bytemuck::from_bytes::<GlobalConfig>(&p12_store[&to_pk(global_raw)].data)
                    .protocol_usdc_float_cents();
            exec_err(
                &mollusk,
                &p12_store,
                "[G3.5-P2-4 SBF] 0x05 Backstop MLP deposit with read-only GlobalConfig MUST reject",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, false),
                    (mlp_raw, false, true),
                    (admin_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_fund_05],
            );
            let _ = exec_ok(
                &mollusk,
                &mut p12_store,
                "[G3.5-P2-4 SBF] 0x05 Backstop MLP deposit with writable GlobalConfig increments float",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (mlp_raw, false, true),
                    (admin_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_fund_05],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&p12_store[&to_pk(global_raw)].data)
                    .protocol_usdc_float_cents(),
                float_pre_05 + 1_000,
                "[G3.5-P2-4 SBF] 0x05 Backstop MLP $10 deposit must increment protocol_usdc_float_cents by 1000!"
            );

            // (9b) `[G3.5-P1-3]`: `0x43` winning `100% JitoSOL` Binary redemption MUST reject
            //      omitted/read-only/wrong-discriminator GlobalConfig, disambiguate 512B
            //      `GlobalConfig` vs 512B `LiquidityVault` strictly by 8-byte discriminator,
            //      and decrement `total_borrowed_usdc_cents`!
            let mut p13_store = store.clone();
            let bin_id_43 =
                bytemuck::from_bytes::<MarketState>(&p13_store[&to_pk(oob_mkt_raw)].data).market_id;
            {
                let bm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p13_store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
                );
                bm.market_status = meridian_core::state::MARKET_STATUS_RESOLVED;
                bm.resolved_outcome_bps = 10_000; // YES wins!
                bm.vault_minted_pairs_lots = bm.vault_minted_pairs_lots.max(100);
                let bm_copy = *bm;
                let tr = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p13_store.get_mut(&to_pk(sybil_b_margin_raw)).unwrap().data,
                );
                let tb = tr.bump;
                *tr = bytemuck::Zeroable::zeroed();
                tr.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                tr.owner = sybil_b_raw;
                tr.bump = tb;
                tr.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_b_margin_raw[0..8].try_into().unwrap(),
                ));
                tr.jitosol_lamports = 10_000_000_000;
                tr.usdc_balance_micro = -40_000_000; // -$40 borrowed (4_000 cents)
                let os = tr.find_or_alloc_outcome_slot(&bm_copy).unwrap();
                tr.outcome_positions[os].yes_lots = 50; // $50 winning payout -> +$10 net (0 borrowed!)
                tr.sync_active_masks();
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p13_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(100_000);
                g.set_total_borrowed_usdc_cents(4_000);
            }
            let n_red_43 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::RedeemResolvedOutcome,
                &meridian_core::payloads::RedeemArgs {
                    market_id: bin_id_43,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err(
                &mollusk,
                &p13_store,
                "[G3.5-P1-3 SBF] 0x43 debt-decrement redemption omitting GlobalConfig MUST reject",
                vec![
                    (sybil_b_raw, true, false),
                    (oob_mkt_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                ],
                &ix_buf[..n_red_43],
            );
            exec_err(
                &mollusk,
                &p13_store,
                "[G3.5-P1-3 SBF] 0x43 debt-decrement redemption with read-only GlobalConfig MUST reject",
                vec![
                    (sybil_b_raw, true, false),
                    (oob_mkt_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                    (global_raw, false, false),
                ],
                &ix_buf[..n_red_43],
            );
            exec_err(
                &mollusk,
                &p13_store,
                "[G3.5-P1-3 SBF] 0x43 passing 512B LiquidityVault ONLY (no GlobalConfig) MUST reject",
                vec![
                    (sybil_b_raw, true, false),
                    (oob_mkt_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                    (tail_raw, false, true),
                ],
                &ix_buf[..n_red_43],
            );
            let _ = exec_ok(
                &mollusk,
                &mut p13_store,
                "[G3.5-P1-3 SBF] 0x43 with 512B LiquidityVault + writable 512B GlobalConfig reconciles debt",
                vec![
                    (sybil_b_raw, true, false),
                    (oob_mkt_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                    (tail_raw, false, true),
                    (global_raw, false, true),
                ],
                &ix_buf[..n_red_43],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&p13_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                0,
                "[G3.5-P1-3 SBF] 0x43 winning JitoSOL redemption must decrement total_borrowed_usdc_cents from 4000 -> 0!"
            );
            assert_eq!(
                bytemuck::from_bytes::<MarginAccount>(&p13_store[&to_pk(sybil_b_margin_raw)].data)
                    .usdc_balance_micro,
                10_000_000
            );

            // (9c) `[G3.5-P1-4]`: SBF `100% JitoSOL` top-of-book Binary cash-bid (`Buy YES` &
            //      `Buy NO` via Synthetic-NO) auto-cancelled in-place on `0x40` AND `0x32` when
            //      borrow-cap headroom is `$0`, letting honest USDC sweep & Collar open succeed!
            let mut p14_store = store.clone();
            {
                let bm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p14_store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
                );
                bm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                bm.amm_l0_q64 = meridian_core::AlignedI128::from_i128(0);
                bm.amm_l_eff_q64 = meridian_core::AlignedI128::from_i128(0);
                bm.vault_minted_pairs_lots = 200;
                bm.open_interest_lots = 200;
                bm.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;
                let bm_copy = *bm;
                // Clear slab cleanly (preserve header metadata & discriminator)
                let sl = bytemuck::from_bytes_mut::<OrderbookSlab>(
                    &mut p14_store.get_mut(&to_pk(oob_slab_raw)).unwrap().data,
                );
                let hdr_m_key = sl.header.market_key;
                let hdr_m_id = sl.header.market_id;
                let hdr_kind = sl.header.instrument_kind;
                let hdr_tick = sl.header.tick_size_micro_usdc;
                let hdr_bump = sl.header.bump;
                *sl = bytemuck::Zeroable::zeroed();
                sl.header.discriminator = meridian_core::DISC_ORDERBOOK_SLAB;
                sl.header.market_key = hdr_m_key;
                sl.header.market_id = hdr_m_id;
                sl.header.instrument_kind = hdr_kind;
                sl.header.tick_size_micro_usdc = hdr_tick;
                sl.header.bump = hdr_bump;
                sl.header.free_list_head = meridian_core::state::SENTINEL_SLOT;
                sl.header.bump_alloc_watermark = 0;
                sl.header.best_bid_hint_tick = meridian_core::state::SENTINEL_SLOT;
                sl.header.best_ask_hint_tick = meridian_core::state::SENTINEL_SLOT;
                sl.header.oracle_peg_head_bid = meridian_core::state::SENTINEL_SLOT;
                sl.header.oracle_peg_head_ask = meridian_core::state::SENTINEL_SLOT;

                // Attacker (`sybil_a`): 100% JitoSOL, $0 USDC
                let atk = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p14_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let ab = atk.bump;
                *atk = bytemuck::Zeroable::zeroed();
                atk.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                atk.owner = sybil_a_raw;
                atk.bump = ab;
                atk.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                atk.jitosol_lamports = 100_000_000_000;

                // Honest MM (`pure_u1`): $50,000 USDC
                let mm = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p14_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let mb = mm.bump;
                *mm = bytemuck::Zeroable::zeroed();
                mm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                mm.owner = pure_u1_raw;
                mm.bump = mb;
                mm.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                mm.usdc_balance_micro = 50_000_000_000;

                // Honest Taker (`pure_u2`): $50,000 USDC + 100 YES shares
                let tk = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p14_store.get_mut(&to_pk(pure_u2_margin_raw)).unwrap().data,
                );
                let tb = tk.bump;
                *tk = bytemuck::Zeroable::zeroed();
                tk.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                tk.owner = pure_u2_raw;
                tk.bump = tb;
                tk.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u2_margin_raw[0..8].try_into().unwrap(),
                ));
                tk.usdc_balance_micro = 50_000_000_000;
                let os = tk.find_or_alloc_outcome_slot(&bm_copy).unwrap();
                tk.outcome_positions[os].yes_lots = 100;
                tk.sync_active_masks();

                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p14_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(10_000); // $100 float -> $80 cap
                g.set_total_borrowed_usdc_cents(8_000); // $0 headroom!
            }
            // Attacker posts top-of-book Buy YES @ 6000 bps (50 lots)
            let n_atk_by = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 6_000,
                    qty_lots: 50,
                    client_id: 3601,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p14_store,
                "[G3.5-P1-4 SBF] Attacker posts 100% JitoSOL top-of-book Buy YES @ 6000",
                vec![
                    (sybil_a_raw, true, false),
                    (global_raw, false, false),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                ],
                &ix_buf[..n_atk_by],
            );
            // Honest MM posts behind @ 5500 bps (50 lots)
            let n_mm_by = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 5_500,
                    qty_lots: 50,
                    client_id: 3602,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p14_store,
                "[G3.5-P1-4 SBF] Honest MM posts USDC Buy YES @ 5500 behind attacker",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_mm_by],
            );
            // Honest taker sweeps Sell 50 YES @ 5500 -> auto-cancels attacker & fills honest MM!
            let n_swp_p14 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 5_500,
                    max_lots: 50,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p14_store,
                "[G3.5-P1-4 SBF] 0x40 auto-cancels JitoSOL top-of-book Buy YES & fills honest USDC bid",
                vec![
                    (pure_u2_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u2_margin_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_swp_p14],
            );
            let atk_post_40 =
                bytemuck::from_bytes::<MarginAccount>(&p14_store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(atk_post_40.usdc_balance_micro, 0);
            assert_eq!(atk_post_40.locked_order_usdc_micro, 0);
            assert_eq!(
                bytemuck::from_bytes::<MarginAccount>(&p14_store[&to_pk(pure_u2_margin_raw)].data)
                    .outcome_positions[0]
                    .yes_lots,
                50,
                "[G3.5-P1-4 SBF] Honest taker must have sold all 50 YES to honest MM!"
            );

            // Now test `0x32` Collar open blocked by attacker's top-of-book Buy NO (Synthetic-NO) JitoSOL bid!
            let n_atk_bn = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 4_000, // YES Ask @ 6000 bps
                    qty_lots: 50,
                    client_id: 3603,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p14_store,
                "[G3.5-P1-4 SBF] Attacker posts 100% JitoSOL top-of-book Buy NO @ 4000 (YES Ask 6000)",
                vec![
                    (sybil_a_raw, true, false),
                    (global_raw, false, false),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                ],
                &ix_buf[..n_atk_bn],
            );
            let n_mm_bn = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 3_500, // YES Ask @ 6500 bps
                    qty_lots: 50,
                    client_id: 3604,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p14_store,
                "[G3.5-P1-4 SBF] Honest MM posts USDC Buy NO @ 3500 (YES Ask 6500) behind attacker",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_mm_bn],
            );
            let n_col_p14 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::OpenTranchedCollar,
                &meridian_core::payloads::TranchedCollarArgs {
                    lots: 50,
                    limit_price_bps: 7_000,
                    floor_bps: 3_000,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p14_store,
                "[G3.5-P1-4 SBF] 0x32 auto-cancels JitoSOL Buy NO & opens 50-lot Collar against honest MM",
                vec![
                    (pure_u2_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u2_margin_raw, false, true),
                    (tail_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_col_p14],
            );
            let atk_post_32 =
                bytemuck::from_bytes::<MarginAccount>(&p14_store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(atk_post_32.usdc_balance_micro, 0);
            assert_eq!(atk_post_32.locked_order_usdc_micro, 0);

            // (9d) `[G3.5-P1-5]`: SBF `+100 -> +1` partial-close Contingent Perp loss rejected
            //      immediately by `80%` borrow cap in `0x40`, AND in-cap partial close + `0x44 ACTIVATED`
            //      producing ZERO borrow jump & ZERO InsuranceVault float overrun!
            let mut p15_store = store.clone();
            let c8_id_15 =
                bytemuck::from_bytes::<MarketState>(&p15_store[&to_pk(c8_mkt_raw)].data).market_id;
            let (tick_200_15, tick_180_15, tick_199_15) = {
                let ev = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p15_store.get_mut(&to_pk(r4_dcr_mkt_raw)).unwrap().data,
                );
                ev.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                ev.expiry_ts_s = mollusk.sysvars.clock.unix_timestamp + 86_400;
                let cm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p15_store.get_mut(&to_pk(c8_mkt_raw)).unwrap().data,
                );
                cm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                cm.mark_price_q64 = meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                cm.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;
                cm.d_eff_micro_usdc = 100_000_000_000;
                cm.open_interest_lots = 0;
                let hdr_tick = cm.tick_size_micro_usdc.max(10_000);
                let hdr_bgt = (200_000_000i64 / hdr_tick as i64) - 5_000;

                let sl = bytemuck::from_bytes_mut::<OrderbookSlab>(
                    &mut p15_store.get_mut(&to_pk(c8_slab_raw)).unwrap().data,
                );
                let hdr_m_key = sl.header.market_key;
                let hdr_m_id = sl.header.market_id;
                let hdr_kind = sl.header.instrument_kind;
                let hdr_bump = sl.header.bump;
                *sl = bytemuck::Zeroable::zeroed();
                sl.header.discriminator = meridian_core::DISC_ORDERBOOK_SLAB;
                sl.header.market_key = hdr_m_key;
                sl.header.market_id = hdr_m_id;
                sl.header.instrument_kind = hdr_kind;
                sl.header.tick_size_micro_usdc = hdr_tick;
                sl.header.base_global_tick = hdr_bgt;
                sl.header.bump = hdr_bump;
                sl.header.free_list_head = meridian_core::state::SENTINEL_SLOT;
                sl.header.bump_alloc_watermark = 0;
                sl.header.best_bid_hint_tick = meridian_core::state::SENTINEL_SLOT;
                sl.header.best_ask_hint_tick = meridian_core::state::SENTINEL_SLOT;
                sl.header.oracle_peg_head_bid = meridian_core::state::SENTINEL_SLOT;
                sl.header.oracle_peg_head_ask = meridian_core::state::SENTINEL_SLOT;

                let tr = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p15_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let tb = tr.bump;
                *tr = bytemuck::Zeroable::zeroed();
                tr.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                tr.owner = sybil_a_raw;
                tr.bump = tb;
                tr.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                tr.jitosol_lamports = 200_000_000_000; // 100% JitoSOL, $0 USDC

                let mm = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p15_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let mb = mm.bump;
                *mm = bytemuck::Zeroable::zeroed();
                mm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                mm.owner = pure_u1_raw;
                mm.bump = mb;
                mm.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                mm.usdc_balance_micro = 100_000_000_000;

                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p15_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(10_000); // $100 float -> $80 cap
                g.set_total_borrowed_usdc_cents(0);

                (
                    ((200_000_000i64 / hdr_tick as i64) - hdr_bgt) as u16,
                    ((180_000_000i64 / hdr_tick as i64) - hdr_bgt) as u16,
                    ((199_000_000i64 / hdr_tick as i64) - hdr_bgt) as u16,
                )
            };
            // Open +100 lots @ $200
            let n_cp_a200 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: tick_200_15,
                    qty_lots: 100,
                    client_id: 3611,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p15_store,
                "[G3.5-P1-5 SBF] MM posts 100 Contingent Perp Ask @ $200",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (c8_mkt_raw, false, true),
                    (c8_slab_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_cp_a200],
            );
            let n_cp_b100 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_200_15,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p15_store,
                "[G3.5-P1-5 SBF] 100% JitoSOL trader opens +100 Contingent Perp @ $200",
                vec![
                    (sybil_a_raw, true, false),
                    (global_raw, false, true),
                    (c8_mkt_raw, false, true),
                    (c8_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_cp_b100],
            );
            // MM posts 99-lot Bid @ $180 -> +100 -> +1 partial close (-$1,980 > $80 cap) MUST REJECT on SBF!
            let n_cp_b180 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: tick_180_15,
                    qty_lots: 99,
                    client_id: 3612,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p15_store,
                "[G3.5-P1-5 SBF] MM posts 99 Contingent Perp Bid @ $180",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (c8_mkt_raw, false, true),
                    (c8_slab_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_cp_b180],
            );
            let n_cp_s99_180 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: tick_180_15,
                    max_lots: 99,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err(
                &mollusk,
                &p15_store,
                "[G3.5-P1-5 SBF] +100 -> +1 partial-close -$1,980 loss MUST reject immediately in 0x40!",
                vec![
                    (sybil_a_raw, true, false),
                    (global_raw, false, true),
                    (c8_mkt_raw, false, true),
                    (c8_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_cp_s99_180],
            );

            // Now raise float to $200 ($160 cap), post 99-lot Bid @ $199 (-$99 escrowed loss <= $160 cap),
            // execute +100 -> +1 partial close, then resolve YES and run 0x44 ACTIVATED -> ZERO borrow jump!
            {
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p15_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(20_000); // $200 float -> $160 cap
            }
            let n_cp_b199 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: tick_199_15,
                    qty_lots: 99,
                    client_id: 3613,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p15_store,
                "[G3.5-P1-5 SBF] MM posts 99 Contingent Perp Bid @ $199",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (c8_mkt_raw, false, true),
                    (c8_slab_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_cp_b199],
            );
            let n_cp_s99_199 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: tick_199_15,
                    max_lots: 99,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p15_store,
                "[G3.5-P1-5 SBF] +100 -> +1 in-cap partial close @ $199 tracks escrowed -$99 immediately",
                vec![
                    (sybil_a_raw, true, false),
                    (global_raw, false, true),
                    (c8_mkt_raw, false, true),
                    (c8_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_cp_s99_199],
            );
            let tr_pre_act =
                bytemuck::from_bytes::<MarginAccount>(&p15_store[&to_pk(sybil_a_margin_raw)].data);
            assert_eq!(tr_pre_act.perp_positions[0].base_lots, 1);
            assert_eq!(
                tr_pre_act.perp_positions[0].quote_entry_micro_usdc,
                -200_000_000
            );
            assert_eq!(tr_pre_act.perp_positions[0].realized_pnl_micro, -99_000_000);
            assert!(tr_pre_act.is_contingent_perp_slot(0));
            let bor_pre_act =
                bytemuck::from_bytes::<GlobalConfig>(&p15_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents();
            assert!(
                bor_pre_act >= 9_900,
                "[G3.5-P1-5 SBF] GlobalConfig total_borrowed_usdc_cents ({bor_pre_act}) must ALREADY include -$99 escrowed loss before 0x44!"
            );
            // Resolve YES & execute `0x44 ACTIVATED` -> ZERO borrow jump & ZERO InsuranceVault float overrun!
            {
                let ev = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p15_store.get_mut(&to_pk(r4_dcr_mkt_raw)).unwrap().data,
                );
                ev.market_status = meridian_core::state::MARKET_STATUS_RESOLVED;
                ev.resolved_outcome_bps = 10_000;
            }
            let n_act_44 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SettleContingentPerp,
                &meridian_core::payloads::SettleContingentPerpArgs {
                    contingent_market_id: c8_id_15,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p15_store,
                "[G3.5-P1-5 SBF] 0x44 ACTIVATED settles +100 -> +1 with ZERO borrow jump & ZERO float overrun",
                vec![
                    (sybil_a_raw, true, false),
                    (c8_mkt_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                    (sybil_a_margin_raw, false, true),
                    (g26_perp_mkt_raw, false, true),
                    (global_raw, false, true),
                ],
                &ix_buf[..n_act_44],
            );
            let bor_post_act =
                bytemuck::from_bytes::<GlobalConfig>(&p15_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents();
            assert_eq!(
                bor_post_act, bor_pre_act,
                "[G3.5-P1-5 SBF] 0x44 ACTIVATED must cause ZERO borrow jump ({bor_pre_act} -> {bor_post_act})!"
            );
            let tr_post_act =
                bytemuck::from_bytes::<MarginAccount>(&p15_store[&to_pk(sybil_a_margin_raw)].data);
            assert!(!tr_post_act.is_contingent_perp_slot(0));
            assert!(tr_post_act.usdc_balance_micro <= -99_000_000);

            // (9e) `[G3.5-P2-3]`: SBF `0x31` `ProvidePmAmmLiquidity` withdrawal debt-decrement reconciliation
            //      (LP with negative USDC claiming pm-AMM fees/decayed USDC must reject read-only GlobalConfig
            //      and decrement `total_borrowed_usdc_cents` when writable!)
            let mut p23_store = store.clone();
            let (p23_lp_raw, _) = derive_pda(
                &[meridian_core::SEED_LP_POS, &bin_mkt_raw, &sybil_a_raw],
                &ID,
            )
            .unwrap();
            p23_store.insert(
                to_pk(p23_lp_raw),
                make_prog_acct(LP_POSITION_SIZE, 5_000_000),
            );
            {
                let bm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p23_store.get_mut(&to_pk(bin_mkt_raw)).unwrap().data,
                );
                bm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                bm.expiry_ts_s = mollusk.sysvars.clock.unix_timestamp + 86_400;
                bm.amm_last_decay_ts_s = mollusk.sysvars.clock.unix_timestamp;
                bm.amm_l0_q64 = meridian_core::AlignedI128::from_i128(10_000i128 << 64);
                bm.amm_l_eff_q64 = meridian_core::AlignedI128::from_i128(10_000i128 << 64);
                bm.amm_yes_reserve_q64 = meridian_core::AlignedI128::from_i128(5_000i128 << 64);
                bm.amm_no_reserve_q64 = meridian_core::AlignedI128::from_i128(5_000i128 << 64);
                bm.amm_total_lp_shares = 10_000;
                bm.amm_bled_usdc_micro = 1_000_000_000; // $1,000 decayed USDC available
                bm.acc_usdc_per_share_q64 = meridian_core::AlignedI128::from_i128(1i128 << 64); // 1 USDC/share
                bm.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;
                let lp_pos = bytemuck::from_bytes_mut::<LpPosition>(
                    &mut p23_store.get_mut(&to_pk(p23_lp_raw)).unwrap().data,
                );
                *lp_pos = bytemuck::Zeroable::zeroed();
                lp_pos.discriminator = meridian_core::DISC_LP_POSITION;
                lp_pos.owner = sybil_a_raw;
                lp_pos.vault_or_market = bin_mkt_raw;
                lp_pos.lp_shares = 100;
                let lp = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p23_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let lb = lp.bump;
                *lp = bytemuck::Zeroable::zeroed();
                lp.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                lp.owner = sybil_a_raw;
                lp.bump = lb;
                lp.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                lp.jitosol_lamports = 100_000_000_000;
                lp.usdc_balance_micro = -50_000_000; // -$50 borrowed (5_000 cents)
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p23_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(100_000);
                g.set_total_borrowed_usdc_cents(5_000);
            }
            let n_lp_31 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ProvidePmAmmLiquidity,
                &meridian_core::payloads::PmAmmLpArgs {
                    is_deposit: 0, // Withdraw 100 shares -> claims $100 USDC -> debt 5_000 -> 0!
                    share_amount: 100,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err(
                &mollusk,
                &p23_store,
                "[G3.5-P2-3 SBF] 0x31 ProvidePmAmmLiquidity debt-decrement with read-only GlobalConfig MUST reject",
                vec![
                    (sybil_a_raw, true, false),
                    (bin_mkt_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (p23_lp_raw, false, true),
                    (global_raw, false, false),
                ],
                &ix_buf[..n_lp_31],
            );
            let _ = exec_ok(
                &mollusk,
                &mut p23_store,
                "[G3.5-P2-3 SBF] 0x31 ProvidePmAmmLiquidity debt-decrement with writable GlobalConfig reconciles debt",
                vec![
                    (sybil_a_raw, true, false),
                    (bin_mkt_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (p23_lp_raw, false, true),
                    (global_raw, false, true),
                ],
                &ix_buf[..n_lp_31],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&p23_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                0,
                "[G3.5-P2-3 SBF] 0x31 LP withdrawal repayment must decrement GlobalConfig total_borrowed_usdc_cents from 5000 -> 0!"
            );
            println!("  [GATE 3.6 SBF] All 5 P1 + 4 P2 Mollusk SBF regressions PASSED!");
        }

        // (10) GATE 3.7 FINAL PRE-GATE-4 SURGICAL SEAL SBF REGRESSIONS (`[G3.6-P1-1]`, `[G3.6-P2-1]`)
        {
            // (10a) `[G3.6-P1-1]` SBF: 100% JitoSOL Binary cash-bid (`$150`) with ample BackstopMlpVault
            //       borrow headroom (`$1,000` float / `$800` cap) after JitoSOL crashes `$200 -> $60`
            //       (`$54` maint < `$150`): `0x40` MUST auto-cancel the crashed maker in-place (`0` bad debt!)
            //       and fill the honest USDC maker behind it!
            let mut p11_store = store.clone();
            {
                let bm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p11_store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
                );
                bm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                bm.amm_l0_q64 = meridian_core::AlignedI128::from_i128(0);
                bm.amm_l_eff_q64 = meridian_core::AlignedI128::from_i128(0);
                bm.vault_minted_pairs_lots = 0;
                bm.open_interest_lots = 0;
                bm.resting_bid_collateral_micro = 0;
                bm.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;

                let sl = bytemuck::from_bytes_mut::<OrderbookSlab>(
                    &mut p11_store.get_mut(&to_pk(oob_slab_raw)).unwrap().data,
                );
                let hdr_m_key = sl.header.market_key;
                let hdr_m_id = sl.header.market_id;
                let hdr_kind = sl.header.instrument_kind;
                let hdr_tick = sl.header.tick_size_micro_usdc;
                let hdr_bump = sl.header.bump;
                *sl = bytemuck::Zeroable::zeroed();
                sl.header.discriminator = meridian_core::DISC_ORDERBOOK_SLAB;
                sl.header.market_key = hdr_m_key;
                sl.header.market_id = hdr_m_id;
                sl.header.instrument_kind = hdr_kind;
                sl.header.tick_size_micro_usdc = hdr_tick;
                sl.header.bump = hdr_bump;
                sl.header.free_list_head = meridian_core::state::SENTINEL_SLOT;
                sl.header.bump_alloc_watermark = 0;
                sl.header.best_bid_hint_tick = meridian_core::state::SENTINEL_SLOT;
                sl.header.best_ask_hint_tick = meridian_core::state::SENTINEL_SLOT;
                sl.header.oracle_peg_head_bid = meridian_core::state::SENTINEL_SLOT;
                sl.header.oracle_peg_head_ask = meridian_core::state::SENTINEL_SLOT;

                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p11_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.group_spot_price_q64[0] =
                    meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                g.jitosol_exchange_rate_q64 =
                    meridian_core::AlignedI128::from_i128(meridian_math::ONE_Q64);
                g.last_oracle_sync_ts_s = mollusk.sysvars.clock.unix_timestamp;
                g.set_protocol_usdc_float_cents(100_000); // $1,000 float -> $800 borrow cap headroom!
                g.set_total_borrowed_usdc_cents(0);

                // Crashed 100% JitoSOL Maker (`sybil_a`): 1.0 JitoSOL ($200 -> $160 init, $180 maint)
                let jm = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p11_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let jb = jm.bump;
                *jm = bytemuck::Zeroable::zeroed();
                jm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                jm.owner = sybil_a_raw;
                jm.bump = jb;
                jm.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                jm.jitosol_lamports = 1_000_000_000;

                // Honest USDC Maker (`pure_u1`): $10,000 USDC
                let hm = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p11_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let hb = hm.bump;
                *hm = bytemuck::Zeroable::zeroed();
                hm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                hm.owner = pure_u1_raw;
                hm.bump = hb;
                hm.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                hm.usdc_balance_micro = 10_000_000_000;

                // Honest USDC Taker (`pure_u2`): $10,000 USDC
                let tk = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p11_store.get_mut(&to_pk(pure_u2_margin_raw)).unwrap().data,
                );
                let tb = tk.bump;
                *tk = bytemuck::Zeroable::zeroed();
                tk.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                tk.owner = pure_u2_raw;
                tk.bump = tb;
                tk.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u2_margin_raw[0..8].try_into().unwrap(),
                ));
                tk.usdc_balance_micro = 10_000_000_000;
            }
            // 100% JitoSOL Maker rests $150 Buy NO (300 lots @ 5000 bps -> Syn Ask YES 5000 bps)
            let n_jm_bn = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 5_000,
                    qty_lots: 300,
                    client_id: 3701,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p11_store,
                "[G3.6-P1-1 SBF] 100% JitoSOL maker rests $150 Binary Buy NO cash-bid",
                vec![
                    (sybil_a_raw, true, false),
                    (global_raw, false, false),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                ],
                &ix_buf[..n_jm_bn],
            );
            // Honest USDC Maker rests 300 lots Buy NO @ 4800 bps (Syn Ask YES 5200 bps)
            let n_hm_bn = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 4_800,
                    qty_lots: 300,
                    client_id: 3702,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p11_store,
                "[G3.6-P1-1 SBF] Honest USDC maker rests Buy NO behind JitoSOL maker",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_hm_bn],
            );
            // Crash JitoSOL/SOL spot $200 -> $60 ($54 maint collateral < $150 bid!)
            {
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p11_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.group_spot_price_q64[0] =
                    meridian_core::AlignedI128::from_i128(60_000_000i128 << 64);
            }
            // Taker sweeps 0x40 Buy 300 YES (limit 5300 bps) -> auto-cancels crashed JitoSOL maker & fills honest MM!
            let n_swp_p11 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 5_300,
                    max_lots: 300,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut p11_store,
                "[G3.6-P1-1 SBF] 0x40 auto-cancels crashed JitoSOL Binary cash-bid (0 bad debt) & fills honest MM",
                vec![
                    (pure_u2_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (pure_u2_margin_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                ],
                &ix_buf[..n_swp_p11],
            );
            let jm_post =
                bytemuck::from_bytes::<MarginAccount>(&p11_store[&to_pk(sybil_a_margin_raw)].data);
            let hm_post =
                bytemuck::from_bytes::<MarginAccount>(&p11_store[&to_pk(pure_u1_margin_raw)].data);
            let tk_post =
                bytemuck::from_bytes::<MarginAccount>(&p11_store[&to_pk(pure_u2_margin_raw)].data);
            assert_eq!(
                jm_post.open_order_count, 0,
                "[G3.6-P1-1 SBF] Crashed JitoSOL maker order must auto-cancel!"
            );
            assert_eq!(jm_post.locked_order_usdc_micro, 0);
            assert_eq!(
                jm_post.usdc_balance_micro, 0,
                "[G3.6-P1-1 SBF] ZERO unbacked bad debt minted!"
            );
            assert_eq!(jm_post.outcome_positions[0].no_lots, 0);
            assert_eq!(hm_post.outcome_positions[0].no_lots, 300);
            assert_eq!(tk_post.outcome_positions[0].yes_lots, 300);
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&p11_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                0
            );

            // (10b) `[G3.6-P2-1]` SBF: Read-only GlobalConfig rejected (`InsufficientVaultLiquidity`)
            //       on debt-increasing `0x20` EVEN WHEN `cur_float == 0 && cur_borrowed == 0`,
            //       AND writable GlobalConfig accurately increments `total_borrowed_usdc_cents`!
            let mut p21_store = store.clone();
            let g26_id_21 =
                bytemuck::from_bytes::<MarketState>(&p21_store[&to_pk(g26_perp_mkt_raw)].data)
                    .market_id;
            {
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut p21_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.group_spot_price_q64[0] =
                    meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                g.last_oracle_sync_ts_s = mollusk.sysvars.clock.unix_timestamp;
                g.set_protocol_usdc_float_cents(0);
                g.set_total_borrowed_usdc_cents(0);

                let pm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut p21_store.get_mut(&to_pk(g26_perp_mkt_raw)).unwrap().data,
                );
                pm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                pm.mark_price_q64 = meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                pm.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;
                pm.d_eff_micro_usdc = 50_000_000_000;
                pm.open_interest_lots = 100;
                let pm_cum_fund_long = pm.cum_funding_long_q64;

                // Underwater liquidatee (`sybil_a`): $200 USDC + 0 SOL + 100 Long @ $200
                // Mark = $192 (-$800 uPnL -> equity = -$600 < $960 maint req).
                // Partial liq of 40 lots realizes -$320 -> usdc: +$200 -> -$120 (debt 0 -> 12_000 cents),
                // while 60 Long remain open so MLP vault is untouched (float_add_cents == 0, float_sub_micro == 0),
                // isolating the pure `any_debt_inc` check with `cur_float == 0 && cur_borrowed == 0`!
                let v = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p21_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let vb = v.bump;
                *v = bytemuck::Zeroable::zeroed();
                v.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                v.owner = sybil_a_raw;
                v.bump = vb;
                v.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                v.usdc_balance_micro = 200_000_000;
                v.sol_lamports = 0;
                v.perp_positions[0].is_active = 1;
                v.perp_positions[0].market_id = g26_id_21;
                v.perp_positions[0].risk_group_id = 0;
                v.perp_positions[0].base_lots = 100;
                v.perp_positions[0].quote_entry_micro_usdc = -20_000_000_000;
                v.perp_positions[0].last_cum_funding_q64 = pm_cum_fund_long;
                v.perp_positions[0].cached_mark_price_q64 =
                    meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                v.perp_positions[0].oi_mult_init_bps = 10_000;
                v.perp_positions[0].oi_mult_maint_bps = 10_000;
                v.sync_active_masks();

                // Liquidator (`pure_u1`): $20,000 USDC
                let lq = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut p21_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let lb = lq.bump;
                *lq = bytemuck::Zeroable::zeroed();
                lq.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                lq.owner = pure_u1_raw;
                lq.bump = lb;
                lq.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                lq.usdc_balance_micro = 20_000_000_000;
            }
            let n_liq_21 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::LiquidatePartialSpan,
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 40,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err_custom(
                &mollusk,
                &p21_store,
                "[G3.6-P2-1 SBF] 0x20 debt-increasing liq with read-only GlobalConfig (float=0, borrowed=0) MUST reject",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, false),
                    (g26_perp_mkt_raw, false, true),
                    (g26_perp_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (mlp_raw, false, true),
                ],
                &ix_buf[..n_liq_21],
                MeridianError::InsufficientVaultLiquidity,
            );
            let _ = exec_ok(
                &mollusk,
                &mut p21_store,
                "[G3.6-P2-1 SBF] 0x20 debt-increasing liq with writable GlobalConfig (float=0, borrowed=0) tracks exact debt",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, true),
                    (g26_perp_mkt_raw, false, true),
                    (g26_perp_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (mlp_raw, false, true),
                ],
                &ix_buf[..n_liq_21],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&p21_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                12_000,
                "[G3.6-P2-1 SBF] 0x20 must track exact $120.00 debt increase in GlobalConfig even when cur_float == 0!"
            );

            // (10c) `[G3.6-P2-1]` SBF: Read-only GlobalConfig rejected (`InvalidAccountData`)
            //       on `0x21`, `0x22`, and `0x23` whenever MarginAccount realized debt mutates
            //       (including via escrowed negative Contingent Perp realized PnL + hard USDC bond)!
            let mut dcr_ro_store = store.clone();
            let dcr_spec_ro =
                bytemuck::from_bytes::<MarketState>(&dcr_ro_store[&to_pk(r4_dcr_mkt_raw)].data)
                    .resolution_spec_hash;
            let c8_id_ro =
                bytemuck::from_bytes::<MarketState>(&dcr_ro_store[&to_pk(c8_mkt_raw)].data)
                    .market_id;
            let (r4_dcr_vault_raw, _) = derive_pda(
                &[
                    meridian_core::SEED_MARKET_VAULT,
                    &bytemuck::from_bytes::<MarketState>(
                        &dcr_ro_store[&to_pk(r4_dcr_mkt_raw)].data,
                    )
                    .market_id
                    .to_le_bytes(),
                ],
                &ID,
            )
            .unwrap();
            {
                let dm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut dcr_ro_store.get_mut(&to_pk(r4_dcr_mkt_raw)).unwrap().data,
                );
                dm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                dm.dcr_state = meridian_core::state::DCR_STATE_UNRESOLVED;
                dm.dcr_proposer = [0u8; 32];
                dm.dcr_challenger = [0u8; 32];
                dm.open_interest_lots = 0; // $5,000 proposer bond, $10,000 challenger bond
                dm.oi_window_start_lots = 0;
                dm.vwap_price_300s_bps = 9_500; // within 500 bps of 10_000 -> Fast-Track Pending (no circuit breaker)
                dm.proposer_bond_micro_usdc = 0;
                dm.challenger_bond_micro_usdc = 0;
                dm.bond_in_margin = 0;
                dm.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;

                let c8m = bytemuck::from_bytes_mut::<MarketState>(
                    &mut dcr_ro_store.get_mut(&to_pk(c8_mkt_raw)).unwrap().data,
                );
                c8m.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                c8m.mark_price_q64 = meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                c8m.last_lazer_ts_us = (mollusk.sysvars.clock.unix_timestamp as u64) * 1_000_000;

                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut dcr_ro_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.group_spot_price_q64[0] =
                    meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                g.last_oracle_sync_ts_s = mollusk.sysvars.clock.unix_timestamp;
                g.set_protocol_usdc_float_cents(3_000_000); // $30,000 float -> $24,000 cap
                g.set_total_borrowed_usdc_cents(200_000); // $2,000 initial debt ($1,000 proposer + $1,000 challenger)

                // Proposer (`sybil_a`): +$5,000 USDC (covers $5,000 bond), 200 JitoSOL ($32k init), -$6,000 escrowed CPerp loss
                //   pre-debt = 100_000 cents ($1,000); post-0x21 debt = 600_000 cents ($6,000) -> +500_000 cents!
                // Challenger (`sybil_b`): +$10,000 USDC (covers $10,000 bond), 200 JitoSOL ($32k init), -$11,000 escrowed CPerp loss
                //   pre-debt = 100_000 cents ($1,000); post-0x22 debt = 1_100_000 cents ($11,000) -> +1_000_000 cents!
                for (owner_raw, m_raw, usdc_micro, cperp_loss_micro) in [
                    (
                        sybil_a_raw,
                        sybil_a_margin_raw,
                        5_000_000_000i64,
                        -6_000_000_000i64,
                    ),
                    (
                        sybil_b_raw,
                        sybil_b_margin_raw,
                        10_000_000_000i64,
                        -11_000_000_000i64,
                    ),
                ] {
                    let m = bytemuck::from_bytes_mut::<MarginAccount>(
                        &mut dcr_ro_store.get_mut(&to_pk(m_raw)).unwrap().data,
                    );
                    let mb = m.bump;
                    *m = bytemuck::Zeroable::zeroed();
                    m.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                    m.owner = owner_raw;
                    m.bump = mb;
                    m.set_margin_key_prefix(u64::from_le_bytes(m_raw[0..8].try_into().unwrap()));
                    m.usdc_balance_micro = usdc_micro;
                    m.jitosol_lamports = 200_000_000_000;
                    m.perp_positions[0].is_active = 1;
                    m.perp_positions[0].market_id = c8_id_ro;
                    m.perp_positions[0].risk_group_id = 0;
                    m.perp_positions[0].realized_pnl_micro = cperp_loss_micro;
                    m.set_contingent_perp_slot(0, true);
                    m.sync_active_masks();
                }
            }
            let exec_err_invalid_data = |store_ref: &BTreeMap<SbfPubkey, Account>,
                                         label: &str,
                                         metas: Vec<([u8; 32], bool, bool)>,
                                         ix_bytes: &[u8]| {
                let uses_ix_sysvar = metas
                    .iter()
                    .any(|(raw, _, _)| *raw == SYSVAR_INSTRUCTIONS_ID);
                let mut ix_metas = Vec::with_capacity(metas.len());
                let mut keyed_accts = Vec::with_capacity(metas.len() + 2);
                for (raw, is_s, is_w) in metas {
                    let pk = to_pk(raw);
                    ix_metas.push(if is_w {
                        AccountMeta::new(pk, is_s)
                    } else {
                        AccountMeta::new_readonly(pk, is_s)
                    });
                    keyed_accts.push((pk, store_ref.get(&pk).unwrap().clone()));
                }
                let ix = Instruction::new_with_bytes(prog_id, ix_bytes, ix_metas);
                let (is_err, dbg_res) = if uses_ix_sysvar {
                    let noop_src_pk = to_pk([0xF1u8; 32]);
                    let noop_dst_pk = to_pk([0xF2u8; 32]);
                    let noop_ix = Instruction::new_with_bytes(
                        to_pk(SYSTEM_PROGRAM_ID),
                        &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                        vec![
                            AccountMeta::new(noop_src_pk, true),
                            AccountMeta::new(noop_dst_pk, false),
                        ],
                    );
                    keyed_accts.push((
                        noop_src_pk,
                        Account {
                            lamports: 1_000_000_000,
                            data: vec![],
                            owner: sys_id,
                            executable: false,
                            rent_epoch: 0,
                        },
                    ));
                    keyed_accts.push((
                        noop_dst_pk,
                        Account {
                            lamports: 1_000_000_000,
                            data: vec![],
                            owner: sys_id,
                            executable: false,
                            rent_epoch: 0,
                        },
                    ));
                    let res = mollusk.process_transaction_instructions(
                        &[noop_ix, ix],
                        &keyed_accts,
                        None,
                    );
                    (
                        res.program_result.is_err(),
                        format!("{:?}", res.program_result),
                    )
                } else {
                    let res = mollusk.process_instruction(&ix, &keyed_accts);
                    (
                        res.program_result.is_err(),
                        format!("{:?}", res.program_result),
                    )
                };
                assert!(
                    is_err && dbg_res.contains("InvalidAccountData"),
                    "Mollusk SBF execution expected InvalidAccountData on {label}, got {dbg_res}"
                );
            };
            let ev_hash_ro = [0x37u8; 32];
            let dcr_att_ro = DcrAttestationMessage {
                domain: *DCR_DOMAIN_PREFIX,
                market_pubkey: r4_dcr_mkt_raw,
                resolution_spec_hash: dcr_spec_ro,
                evidence_hash: ev_hash_ro,
                attestation_ts_s: mollusk.sysvars.clock.unix_timestamp,
                outcome_bps: 10_000,
            };
            put_ix_sysvar(
                &mut dcr_ro_store,
                &[tee_keys[0], tee_keys[1], tee_keys[2]],
                &[[0xDDu8; 64]; 3],
                &dcr_att_ro.encode(),
            );
            let n_21_ro = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SubmitDcrFastTrack,
                &DcrProposeArgs {
                    outcome_bps: 10_000,
                    ed25519_ix_idx: 0,
                    evidence_hash: ev_hash_ro,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err_invalid_data(
                &dcr_ro_store,
                "[G3.6-P2-1 SBF] 0x21 debt-increasing margin bond with read-only GlobalConfig MUST reject",
                vec![
                    (sybil_a_raw, true, true),
                    (global_raw, false, false),
                    (r4_dcr_mkt_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (r4_dcr_vault_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (c8_mkt_raw, false, false),
                ],
                &ix_buf[..n_21_ro],
            );
            let _ = exec_ok(
                &mollusk,
                &mut dcr_ro_store,
                "[G3.6-P2-1 SBF] 0x21 margin bond with writable GlobalConfig succeeds",
                vec![
                    (sybil_a_raw, true, true),
                    (global_raw, false, true),
                    (r4_dcr_mkt_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (r4_dcr_vault_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (c8_mkt_raw, false, false),
                ],
                &ix_buf[..n_21_ro],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&dcr_ro_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                700_000,
                "[G3.6-P2-1 SBF] 0x21 must reconcile proposer debt increase (200_000 -> 700_000 cents)!"
            );

            let n_22_ro = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ChallengeDcrProposal,
                &DcrChallengeArgs {
                    counter_outcome_bps: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err_invalid_data(
                &dcr_ro_store,
                "[G3.6-P2-1 SBF] 0x22 debt-increasing challenger margin bond with read-only GlobalConfig MUST reject",
                vec![
                    (sybil_b_raw, true, true),
                    (global_raw, false, false),
                    (r4_dcr_mkt_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                    (r4_dcr_vault_raw, false, true),
                    (c8_mkt_raw, false, false),
                ],
                &ix_buf[..n_22_ro],
            );
            let _ = exec_ok(
                &mollusk,
                &mut dcr_ro_store,
                "[G3.6-P2-1 SBF] 0x22 challenger margin bond with writable GlobalConfig succeeds",
                vec![
                    (sybil_b_raw, true, true),
                    (global_raw, false, true),
                    (r4_dcr_mkt_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                    (r4_dcr_vault_raw, false, true),
                    (c8_mkt_raw, false, false),
                ],
                &ix_buf[..n_22_ro],
            );
            let bor_pre_23 =
                bytemuck::from_bytes::<GlobalConfig>(&dcr_ro_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents();
            assert_eq!(
                bor_pre_23,
                1_700_000,
                "[G3.6-P2-1 SBF] 0x22 must reconcile challenger debt increase (700_000 -> 1_700_000 cents)!"
            );

            let dcr_void_store_snap = dcr_ro_store.clone();
            let n_23_ro = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::FinalizeDcrResolution,
                &FinalizeDcrArgs {
                    mode: 1, // Uphold proposer (`sybil_a`) -> +$10,000 payout repays proposer's $6,000 debt!
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            ix_buf[n_23_ro] = 1;
            ix_buf[n_23_ro + 1..n_23_ro + 33].copy_from_slice(&council_sibling);
            exec_err_invalid_data(
                &dcr_ro_store,
                "[G3.6-P2-1 SBF] 0x23 debt-decrementing finalization with read-only GlobalConfig MUST reject",
                vec![
                    (council_member_raw, true, false),
                    (global_raw, false, false),
                    (r4_dcr_mkt_raw, false, true),
                    (r4_dcr_vault_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                ],
                &ix_buf[..n_23_ro + 33],
            );
            let _ = exec_ok(
                &mollusk,
                &mut dcr_ro_store,
                "[G3.6-P2-1 SBF] 0x23 finalization with writable GlobalConfig reconciles debt",
                vec![
                    (council_member_raw, true, false),
                    (global_raw, false, true),
                    (r4_dcr_mkt_raw, false, true),
                    (r4_dcr_vault_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                ],
                &ix_buf[..n_23_ro + 33],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&dcr_ro_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                1_100_000,
                "[G3.6-P2-1 SBF] 0x23 must decrement GlobalConfig total_borrowed_usdc_cents (1_700_000 -> 1_100_000) when upholding indebted proposer!"
            );

            // (10d) `[G3.7 SBF]` Cross-Opcode Debt Telescoping: `0x21 -> 0x22 -> 0x23 -> 0x44`
            //       Verify BOTH Activation (`mode=1`, YES) and Voiding (`mode=2`, NO) preserve exact
            //       `total_borrowed_usdc_cents` telescoping with ZERO drift and ZERO bank-run debt jump!
            let n_44_tel = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SettleContingentPerp,
                &meridian_core::payloads::SettleContingentPerpArgs {
                    contingent_market_id: c8_id_ro,
                },
                &mut ix_buf,
            )
            .unwrap();
            // Ensure target perp #6 (`g26_perp_mkt_raw`) is ACTIVE for activation branch
            {
                let tp = bytemuck::from_bytes_mut::<MarketState>(
                    &mut dcr_ro_store.get_mut(&to_pk(g26_perp_mkt_raw)).unwrap().data,
                );
                tp.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
            }
            for m_raw in [sybil_a_margin_raw, sybil_b_margin_raw] {
                let _ = exec_ok(
                    &mollusk,
                    &mut dcr_ro_store,
                    "[G3.7 SBF] 0x44 ACTIVATED post-0x23 releases escrowed loss with zero debt jump",
                    vec![
                        (council_member_raw, true, false),
                        (c8_mkt_raw, false, true),
                        (r4_dcr_mkt_raw, false, false),
                        (m_raw, false, true),
                        (g26_perp_mkt_raw, false, true),
                        (global_raw, false, true),
                    ],
                    &ix_buf[..n_44_tel],
                );
            }
            assert_eq!(
                bytemuck::from_bytes::<MarginAccount>(&dcr_ro_store[&to_pk(sybil_a_margin_raw)].data)
                    .usdc_balance_micro,
                4_000_000_000,
                "[G3.7 SBF] Proposer (+$10k bond+reward - $6k activated cperp loss) must hold +$4,000 USDC!"
            );
            assert_eq!(
                bytemuck::from_bytes::<MarginAccount>(
                    &dcr_ro_store[&to_pk(sybil_b_margin_raw)].data
                )
                .usdc_balance_micro,
                -11_000_000_000,
                "[G3.7 SBF] Challenger ($0 - $11k activated cperp loss) must hold -$11,000 USDC!"
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&dcr_ro_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                1_100_000,
                "[G3.7 SBF] 0x44 ACTIVATION must keep total_borrowed_usdc_cents EXACTLY 1_100_000 (0 bank-run jump)!"
            );

            // Voiding branch (`mode=2`, NO -> challenger upheld, then 0x44 VOIDS both cperp slots -> debt telescopes to 0!)
            let mut dcr_void_store = dcr_void_store_snap;
            let n_23_void = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::FinalizeDcrResolution,
                &FinalizeDcrArgs {
                    mode: 2, // Uphold challenger (`sybil_b`) -> +$12,500 payout repays challenger's $11,000 debt!
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            ix_buf[n_23_void] = 1;
            ix_buf[n_23_void + 1..n_23_void + 33].copy_from_slice(&council_sibling);
            let _ = exec_ok(
                &mollusk,
                &mut dcr_void_store,
                "[G3.7 SBF] 0x23 mode=2 upholds challenger (NO) and reconciles debt (1_700_000 -> 600_000)",
                vec![
                    (council_member_raw, true, false),
                    (global_raw, false, true),
                    (r4_dcr_mkt_raw, false, true),
                    (r4_dcr_vault_raw, false, true),
                    (sybil_b_margin_raw, false, true),
                ],
                &ix_buf[..n_23_void + 33],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&dcr_void_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                600_000,
                "[G3.7 SBF] 0x23 mode=2 must decrement challenger's $11,000 debt (1_700_000 -> 600_000)!"
            );
            let n_44_void = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SettleContingentPerp,
                &meridian_core::payloads::SettleContingentPerpArgs {
                    contingent_market_id: c8_id_ro,
                },
                &mut ix_buf,
            )
            .unwrap();
            exec_err_invalid_data(
                &dcr_void_store,
                "[G3.7 SBF] 0x44 VOID decrementing proposer debt with read-only GlobalConfig MUST reject",
                vec![
                    (council_member_raw, true, false),
                    (c8_mkt_raw, false, true),
                    (r4_dcr_mkt_raw, false, false),
                    (sybil_a_margin_raw, false, true),
                    (global_raw, false, false),
                ],
                &ix_buf[..n_44_void],
            );
            for m_raw in [sybil_a_margin_raw, sybil_b_margin_raw] {
                let _ = exec_ok(
                    &mollusk,
                    &mut dcr_void_store,
                    "[G3.7 SBF] 0x44 VOID post-0x23 clears escrowed loss and telescopes debt to 0",
                    vec![
                        (council_member_raw, true, false),
                        (c8_mkt_raw, false, true),
                        (r4_dcr_mkt_raw, false, false),
                        (m_raw, false, true),
                        (global_raw, false, true),
                    ],
                    &ix_buf[..n_44_void],
                );
            }
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&dcr_void_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                0,
                "[G3.7 SBF] 0x44 VOID must telescope GlobalConfig total_borrowed_usdc_cents cleanly back to 0!"
            );

            // (10e) `[G3.7-P1-1 SBF]` Real SBF `0x20` Liquidator `effective_usdc_for_spot_backing`
            //       + Per-Account Borrow-Cap (`enforce_cap = true` for liquidator, `false` for liquidatee)!
            let mut g37b_store = store.clone();
            let oob_id_37b =
                bytemuck::from_bytes::<MarketState>(&g37b_store[&to_pk(oob_mkt_raw)].data)
                    .market_id;
            let c8_id_37b =
                bytemuck::from_bytes::<MarketState>(&g37b_store[&to_pk(c8_mkt_raw)].data).market_id;
            let g26_id_37b =
                bytemuck::from_bytes::<MarketState>(&g37b_store[&to_pk(g26_perp_mkt_raw)].data)
                    .market_id;
            let now_37b = mollusk.sysvars.clock.unix_timestamp;
            {
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut g37b_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.group_spot_price_q64[0] =
                    meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                g.last_oracle_sync_ts_s = now_37b;
                g.set_protocol_usdc_float_cents(10_000_000); // $100k float for subcase 1
                g.set_total_borrowed_usdc_cents(0);

                // Breached Tranched Collar on `oob_mkt_raw` (`300 YES @ 30%`, floor `25%`, buffer `5%`)
                let bm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut g37b_store.get_mut(&to_pk(oob_mkt_raw)).unwrap().data,
                );
                bm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                bm.expiry_ts_s = now_37b + 86_400;
                bm.mark_price_q64 =
                    meridian_core::AlignedI128::from_i128((3_000i128 << 64) / 10_000);
                bm.vwap_price_300s_bps = 3_000;
                bm.last_lazer_ts_us = (now_37b as u64) * 1_000_000;
                bm.add_collar_minted_lots(300);
                bm.add_tail_vault_backed_micro_usdc(75_000_000);

                let cp = bytemuck::from_bytes_mut::<MarketState>(
                    &mut g37b_store.get_mut(&to_pk(c8_mkt_raw)).unwrap().data,
                );
                cp.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                cp.last_lazer_ts_us = (now_37b as u64) * 1_000_000;
                cp.mark_price_q64 = meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);

                let pm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut g37b_store.get_mut(&to_pk(g26_perp_mkt_raw)).unwrap().data,
                );
                pm.market_status = meridian_core::state::MARKET_STATUS_ACTIVE;
                pm.last_lazer_ts_us = (now_37b as u64) * 1_000_000;
                pm.mark_price_q64 = meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                pm.d_eff_micro_usdc = 50_000_000_000;
                pm.open_interest_lots = 100;
                let pm_cf = pm.cum_funding_long_q64;

                let tv = bytemuck::from_bytes_mut::<LiquidityVault>(
                    &mut g37b_store.get_mut(&to_pk(tail_raw)).unwrap().data,
                );
                tv.total_equity_micro_usdc = 500_000_000_000;
                tv.locked_exposure_micro_usdc = 75_000_000;

                // Collar liquidatee (`sybil_a_margin_raw`)
                let ee = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut g37b_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let eb = ee.bump;
                *ee = bytemuck::Zeroable::zeroed();
                ee.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                ee.owner = sybil_a_raw;
                ee.bump = eb;
                ee.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                ee.outcome_positions[0].is_active = 1;
                ee.outcome_positions[0].market_id = oob_id_37b;
                ee.outcome_positions[0].risk_group_id = 0;
                ee.outcome_positions[0].leverage_mode =
                    meridian_core::state::LEVERAGE_MODE_TRANCHED_COLLAR;
                ee.outcome_positions[0].yes_lots = 300;
                ee.outcome_positions[0].collar_floor_bps = 2_500;
                ee.outcome_positions[0].collar_liq_buffer_bps = 500;
                ee.outcome_positions[0].tranche_tail_debt_micro = 75_000_000;
                ee.outcome_positions[0].tranche_trader_collateral_micro = 15_000_000;
                ee.sync_active_masks();

                // Subcase 1 liquidator (`pure_u1_margin_raw`): 0 SOL / 0 JitoSOL, +$100 USDC,
                // -$80 escrowed Contingent Perp loss, +$500 regular Perp uPnL -> Step 1b drops eff_usdc to -$69.25 < 0!
                let lq = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut g37b_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let lb = lq.bump;
                *lq = bytemuck::Zeroable::zeroed();
                lq.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                lq.owner = pure_u1_raw;
                lq.bump = lb;
                lq.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                lq.usdc_balance_micro = 100_000_000;
                lq.perp_positions[0].is_active = 1;
                lq.perp_positions[0].market_id = g26_id_37b;
                lq.perp_positions[0].risk_group_id = 0;
                lq.perp_positions[0].base_lots = 10;
                lq.perp_positions[0].quote_entry_micro_usdc = -1_500_000_000;
                lq.perp_positions[0].last_cum_funding_q64 = pm_cf;
                lq.perp_positions[0].cached_mark_price_q64 =
                    meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                lq.perp_positions[0].oi_mult_init_bps = 10_000;
                lq.perp_positions[0].oi_mult_maint_bps = 10_000;
                lq.perp_positions[1].is_active = 1;
                lq.perp_positions[1].market_id = c8_id_37b;
                lq.perp_positions[1].risk_group_id = 0;
                lq.perp_positions[1].realized_pnl_micro = -80_000_000;
                lq.set_contingent_perp_slot(1, true);
                lq.sync_active_masks();
            }
            let n_liq_37b = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::LiquidatePartialSpan,
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 300,
                },
                &mut ix_buf,
            )
            .unwrap();
            // (10e-1) 0 SOL / 0 JitoSOL liquidator breaching effective_usdc MUST reject on SBF!
            exec_err_custom(
                &mollusk,
                &g37b_store,
                "[G3.7-P1-1 SBF] 0x20 Step 1b rejects 0 SOL/JitoSOL liquidator dropping effective_usdc < 0",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (mlp_raw, false, true),
                    (tail_raw, false, true),
                    (c8_mkt_raw, false, false),
                    (g26_perp_mkt_raw, false, false),
                    (r4_dcr_mkt_raw, false, false),
                ],
                &ix_buf[..n_liq_37b],
                MeridianError::InsufficientMargin,
            );

            // (10e-2) 100% JitoSOL liquidator with `protocol_usdc_float == 0` MUST reject (`enforce_cap = true`)!
            {
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut g37b_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(0);
                g.set_total_borrowed_usdc_cents(0);

                let lq = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut g37b_store.get_mut(&to_pk(pure_u1_margin_raw)).unwrap().data,
                );
                let lb = lq.bump;
                *lq = bytemuck::Zeroable::zeroed();
                lq.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                lq.owner = pure_u1_raw;
                lq.bump = lb;
                lq.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u1_margin_raw[0..8].try_into().unwrap(),
                ));
                lq.jitosol_lamports = 10_000_000_000; // 10 JitoSOL ($2,000), $0 USDC
                lq.sync_active_masks();
            }
            exec_err_custom(
                &mollusk,
                &g37b_store,
                "[G3.7-P1-1 SBF] 0x20 Step 1b rejects 100% JitoSOL liquidator exceeding 80% float cap",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (mlp_raw, false, true),
                    (tail_raw, false, true),
                ],
                &ix_buf[..n_liq_37b],
                MeridianError::InsufficientVaultLiquidity,
            );

            // (10e-3) Fund `protocol_usdc_float = $500` (80% cap = $400 > $89.25) -> SAME 100% JitoSOL liquidator SUCCEEDS!
            {
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut g37b_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.set_protocol_usdc_float_cents(50_000);
            }
            let _ = exec_ok(
                &mollusk,
                &mut g37b_store,
                "[G3.7-P1-1 SBF] 0x20 Step 1b allows 100% JitoSOL liquidator within 80% float cap & tracks borrow",
                vec![
                    (pure_u1_raw, true, false),
                    (global_raw, false, true),
                    (oob_mkt_raw, false, true),
                    (oob_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u1_margin_raw, false, true),
                    (mlp_raw, false, true),
                    (tail_raw, false, true),
                ],
                &ix_buf[..n_liq_37b],
            );
            let post_jito_liq_debt =
                bytemuck::from_bytes::<MarginAccount>(&g37b_store[&to_pk(pure_u1_margin_raw)].data)
                    .realized_borrowed_usdc_cents();
            assert_eq!(post_jito_liq_debt, 8_923);
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&g37b_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                post_jito_liq_debt,
                "[G3.7-P1-1 SBF] 0x20 Step 1b must track exact liquidator borrow (8_923 cents) in GlobalConfig!"
            );

            // (10e-4) Reset `protocol_usdc_float == 0` -> underwater Perp `liquidatee` debt increase (`enforce_cap = false`)
            //         with USDC-funded `liquidator` STILL succeeds on real SBF!
            {
                let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                    &mut g37b_store.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g.group_spot_price_q64[0] =
                    meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                g.set_protocol_usdc_float_cents(0);
                g.set_total_borrowed_usdc_cents(0);

                let pm = bytemuck::from_bytes_mut::<MarketState>(
                    &mut g37b_store.get_mut(&to_pk(g26_perp_mkt_raw)).unwrap().data,
                );
                pm.mark_price_q64 = meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                let pm_cf = pm.cum_funding_long_q64;

                let ee = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut g37b_store.get_mut(&to_pk(sybil_a_margin_raw)).unwrap().data,
                );
                let eb = ee.bump;
                *ee = bytemuck::Zeroable::zeroed();
                ee.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                ee.owner = sybil_a_raw;
                ee.bump = eb;
                ee.set_margin_key_prefix(u64::from_le_bytes(
                    sybil_a_margin_raw[0..8].try_into().unwrap(),
                ));
                ee.usdc_balance_micro = 200_000_000;
                ee.perp_positions[0].is_active = 1;
                ee.perp_positions[0].market_id = g26_id_37b;
                ee.perp_positions[0].risk_group_id = 0;
                ee.perp_positions[0].base_lots = 100;
                ee.perp_positions[0].quote_entry_micro_usdc = -20_000_000_000;
                ee.perp_positions[0].last_cum_funding_q64 = pm_cf;
                ee.perp_positions[0].cached_mark_price_q64 =
                    meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                ee.perp_positions[0].oi_mult_init_bps = 10_000;
                ee.perp_positions[0].oi_mult_maint_bps = 10_000;
                ee.sync_active_masks();

                let lq = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut g37b_store.get_mut(&to_pk(pure_u2_margin_raw)).unwrap().data,
                );
                let lb = lq.bump;
                *lq = bytemuck::Zeroable::zeroed();
                lq.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                lq.owner = pure_u2_raw;
                lq.bump = lb;
                lq.set_margin_key_prefix(u64::from_le_bytes(
                    pure_u2_margin_raw[0..8].try_into().unwrap(),
                ));
                lq.usdc_balance_micro = 20_000_000_000;
                lq.sync_active_masks();
            }
            let n_liq_ee = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::LiquidatePartialSpan,
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 40,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g37b_store,
                "[G3.7-P1-1 SBF] 0x20 liquidatee debt increase with float=0 (enforce_cap=false) STILL succeeds",
                vec![
                    (pure_u2_raw, true, false),
                    (global_raw, false, true),
                    (g26_perp_mkt_raw, false, true),
                    (g26_perp_slab_raw, false, true),
                    (sybil_a_margin_raw, false, true),
                    (pure_u2_margin_raw, false, true),
                    (mlp_raw, false, true),
                ],
                &ix_buf[..n_liq_ee],
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&g37b_store[&to_pk(global_raw)].data)
                    .total_borrowed_usdc_cents(),
                12_000,
                "[G3.7-P1-1 SBF] Liquidatee forced debt increase must bypass cap and record exact 12_000 cents!"
            );

            // (10e-5) `[G3.7b-P1-1]` SBF: `0x20` `swept_pre_orders > 0` early-return (`target_group = 1`
            //         -> `InvalidLeverageParameters`) MUST NOT settle `liquidator`'s pending negative
            //         Perp funding or drift `GlobalConfig.total_borrowed_usdc_cents`!
            {
                let mut p11_sweep_store = g37b_store.clone();
                let pm_cf_before = bytemuck::from_bytes::<MarketState>(
                    &p11_sweep_store[&to_pk(g26_perp_mkt_raw)].data,
                )
                .cum_funding_long_q64;
                let liq_stale_cf = meridian_core::AlignedI128::from_i128(
                    pm_cf_before.to_i128() - (500_000_000i128 << 64),
                );
                {
                    let g = bytemuck::from_bytes_mut::<GlobalConfig>(
                        &mut p11_sweep_store.get_mut(&to_pk(global_raw)).unwrap().data,
                    );
                    g.set_protocol_usdc_float_cents(0);
                    g.set_total_borrowed_usdc_cents(1_000);

                    // Reset `g26_perp_slab_raw` cleanly so `sybil_a` can place a real 1-lot resting Perp bid
                    let sl = bytemuck::from_bytes_mut::<OrderbookSlab>(
                        &mut p11_sweep_store
                            .get_mut(&to_pk(g26_perp_slab_raw))
                            .unwrap()
                            .data,
                    );
                    let hdr_mk = sl.header.market_key;
                    let hdr_id = sl.header.market_id;
                    let hdr_kind = sl.header.instrument_kind;
                    let hdr_tick = sl.header.tick_size_micro_usdc;
                    let hdr_bump = sl.header.bump;
                    *sl = bytemuck::Zeroable::zeroed();
                    sl.header.discriminator = meridian_core::DISC_ORDERBOOK_SLAB;
                    sl.header.market_key = hdr_mk;
                    sl.header.market_id = hdr_id;
                    sl.header.instrument_kind = hdr_kind;
                    sl.header.tick_size_micro_usdc = hdr_tick;
                    sl.header.bump = hdr_bump;
                    sl.header.base_global_tick =
                        (192_000_000i64 / (hdr_tick as i64).max(1)) - 5_000;
                    sl.header.ring_word_offset = 0;
                    sl.header.free_list_head = meridian_core::state::SENTINEL_SLOT;
                    sl.header.bump_alloc_watermark = 0;
                    sl.header.best_bid_hint_tick = meridian_core::state::SENTINEL_SLOT;
                    sl.header.best_ask_hint_tick = meridian_core::state::SENTINEL_SLOT;
                    sl.header.oracle_peg_head_bid = meridian_core::state::SENTINEL_SLOT;
                    sl.header.oracle_peg_head_ask = meridian_core::state::SENTINEL_SLOT;

                    // Give `sybil_a` healthy USDC temporarily so `0x30` rests a real 1-lot Perp bid
                    let ee = bytemuck::from_bytes_mut::<MarginAccount>(
                        &mut p11_sweep_store
                            .get_mut(&to_pk(sybil_a_margin_raw))
                            .unwrap()
                            .data,
                    );
                    let eb = ee.bump;
                    *ee = bytemuck::Zeroable::zeroed();
                    ee.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                    ee.owner = sybil_a_raw;
                    ee.bump = eb;
                    ee.set_margin_key_prefix(u64::from_le_bytes(
                        sybil_a_margin_raw[0..8].try_into().unwrap(),
                    ));
                    ee.usdc_balance_micro = 5_000_000_000;
                    ee.sync_active_masks();
                }
                let n_rest_37c = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 1,
                        is_no: 0,
                        price_bps: 5_000,
                        qty_lots: 1,
                        client_id: 3799,
                        flags: ORDER_FLAG_POST_ONLY,
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut p11_sweep_store,
                    "[G3.7b-P1-1 SBF] sybil_a rests 1-lot Perp bid on g26 slab",
                    vec![
                        (sybil_a_raw, true, false),
                        (global_raw, false, false),
                        (g26_perp_mkt_raw, false, true),
                        (g26_perp_slab_raw, false, true),
                        (sybil_a_margin_raw, false, true),
                    ],
                    &ix_buf[..n_rest_37c],
                );
                // Now make `sybil_a` underwater (`usdc = -$10`, 10 Long @ $200, 0 pending funding)
                // and give `pure_u2` (`liquidator`) `0 USDC / 0 SOL / 0 JitoSOL` + `-$5,000` pending funding owed!
                {
                    let ee = bytemuck::from_bytes_mut::<MarginAccount>(
                        &mut p11_sweep_store
                            .get_mut(&to_pk(sybil_a_margin_raw))
                            .unwrap()
                            .data,
                    );
                    ee.usdc_balance_micro = -10_000_000;
                    ee.perp_positions[0].base_lots = 10;
                    ee.perp_positions[0].quote_entry_micro_usdc = -2_000_000_000;
                    ee.perp_positions[0].last_cum_funding_q64 = pm_cf_before;
                    ee.perp_positions[0].cached_mark_price_q64 =
                        meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                    ee.perp_positions[0].oi_mult_init_bps = 10_000;
                    ee.perp_positions[0].oi_mult_maint_bps = 10_000;
                    ee.sync_active_masks();
                    assert_eq!(ee.open_order_count, 1);

                    let lq = bytemuck::from_bytes_mut::<MarginAccount>(
                        &mut p11_sweep_store
                            .get_mut(&to_pk(pure_u2_margin_raw))
                            .unwrap()
                            .data,
                    );
                    let lb = lq.bump;
                    *lq = bytemuck::Zeroable::zeroed();
                    lq.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                    lq.owner = pure_u2_raw;
                    lq.bump = lb;
                    lq.set_margin_key_prefix(u64::from_le_bytes(
                        pure_u2_margin_raw[0..8].try_into().unwrap(),
                    ));
                    lq.usdc_balance_micro = 0;
                    lq.sol_lamports = 0;
                    lq.jitosol_lamports = 0;
                    lq.perp_positions[0].is_active = 1;
                    lq.perp_positions[0].market_id = g26_id_37b;
                    lq.perp_positions[0].risk_group_id = 0;
                    lq.perp_positions[0].base_lots = 10;
                    lq.perp_positions[0].quote_entry_micro_usdc = -1_920_000_000;
                    lq.perp_positions[0].last_cum_funding_q64 = liq_stale_cf;
                    lq.perp_positions[0].cached_mark_price_q64 =
                        meridian_core::AlignedI128::from_i128(192_000_000i128 << 64);
                    lq.perp_positions[0].oi_mult_init_bps = 10_000;
                    lq.perp_positions[0].oi_mult_maint_bps = 10_000;
                    lq.sync_active_masks();
                }
                let n_liq_37c = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::LiquidatePartialSpan,
                    &LiquidateArgs {
                        target_group: 1, // Empty group -> triggers `InvalidLeverageParameters` after `swept_pre_orders == 1`!
                        max_lots: 10,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut p11_sweep_store,
                    "[G3.7b-P1-1 SBF] 0x20 swept_pre_orders > 0 early-return MUST NOT settle liquidator funding",
                    vec![
                        (pure_u2_raw, true, false),
                        (global_raw, false, false), // Read-only GlobalConfig — proves zero debt mutation!
                        (g26_perp_mkt_raw, false, true),
                        (g26_perp_slab_raw, false, true),
                        (sybil_a_margin_raw, false, true),
                        (pure_u2_margin_raw, false, true),
                        (mlp_raw, false, true),
                    ],
                    &ix_buf[..n_liq_37c],
                );
                let ee_after = bytemuck::from_bytes::<MarginAccount>(
                    &p11_sweep_store[&to_pk(sybil_a_margin_raw)].data,
                );
                let lq_after = bytemuck::from_bytes::<MarginAccount>(
                    &p11_sweep_store[&to_pk(pure_u2_margin_raw)].data,
                );
                assert_eq!(
                    ee_after.open_order_count, 0,
                    "[G3.7b-P1-1 SBF] Pre-liquidation sweep must cancel sybil_a's resting order!"
                );
                assert_eq!(
                    lq_after.usdc_balance_micro, 0,
                    "[G3.7b-P1-1 SBF] Liquidator pending funding MUST NOT be settled on swept_pre_orders early return!"
                );
                assert_eq!(
                    lq_after.perp_positions[0].last_cum_funding_q64, liq_stale_cf,
                    "[G3.7b-P1-1 SBF] Liquidator last_cum_funding_q64 must remain untouched!"
                );
                assert_eq!(
                    bytemuck::from_bytes::<GlobalConfig>(&p11_sweep_store[&to_pk(global_raw)].data)
                        .total_borrowed_usdc_cents(),
                    1_000,
                    "[G3.7b-P1-1 SBF] GlobalConfig total_borrowed_usdc_cents must have ZERO drift!"
                );
            }
            println!("  [GATE 3.7c SBF] All P1 + P2 + Per-Account 0x20 Cap + Pre-Sweep Funding + Cross-Opcode Telescoping Mollusk SBF regressions PASSED!");
        }
    }

    // [P0-1] SBF `base_lots == 0 => quote_entry_micro_usdc == 0` + real `token.so` InsuranceVault solvency!
    {
        let mut sum_neg: i128 = 0;
        let mut sum_pos: i128 = 0;
        for m_raw in [
            margin_a_raw,
            margin_b_raw,
            margin_c_raw,
            margin_c1_raw,
            margin_a2_raw,
            margin_b2_raw,
            sybil_a_margin_raw,
            sybil_b_margin_raw,
            pure_u1_margin_raw,
            pure_u2_margin_raw,
            flat_sol_margin_raw,
            risk_sol_margin_raw,
            collar_z_margin_raw,
        ] {
            let m: &MarginAccount = bytemuck::from_bytes(&store[&to_pk(m_raw)].data);
            for p in &m.perp_positions {
                if p.base_lots == 0 {
                    assert_eq!(
                        p.quote_entry_micro_usdc, 0,
                        "SBF [P0-1]: base_lots == 0 with non-zero quote_entry!"
                    );
                }
            }
            if m.usdc_balance_micro < 0 {
                sum_neg += (-m.usdc_balance_micro) as i128;
            } else {
                sum_pos += m.usdc_balance_micro as i128;
            }
            sum_pos += m.locked_order_usdc_micro as i128;
        }
        let ins_spl_sbf = u64::from_le_bytes(
            store[&to_pk(ins_vault_raw)].data[64..72]
                .try_into()
                .unwrap(),
        ) as i128;
        let mlp_eq = bytemuck::from_bytes::<LiquidityVault>(&store[&to_pk(mlp_raw)].data)
            .total_equity_micro_usdc as i128;
        let tail_eq = bytemuck::from_bytes::<LiquidityVault>(&store[&to_pk(tail_raw)].data)
            .total_equity_micro_usdc as i128;
        let mut fee_and_lp_claims: i128 = 0;
        for mk_raw in [
            perp_mkt_raw,
            bin_mkt_raw,
            dcr_mkt_raw,
            oob_mkt_raw,
            frz_mkt_raw,
            fb_mkt_raw,
            g26_perp_mkt_raw,
            r4_dcr_mkt_raw,
        ] {
            let mk: &MarketState = bytemuck::from_bytes(&store[&to_pk(mk_raw)].data);
            fee_and_lp_claims += mk.protocol_fee_micro_usdc() as i128;
            fee_and_lp_claims += mk.cashback_pool_micro_usdc() as i128;
            fee_and_lp_claims += mk.amm_lp_fee_micro_usdc() as i128;
            fee_and_lp_claims += mk.amm_bled_usdc_micro as i128;
        }
        assert!(
            ins_spl_sbf >= sum_pos,
            "SBF [G3-P0-4] Physical InsuranceVault SPL USDC ({}) MUST cover ALL withdrawable positive user claims ({})!",
            ins_spl_sbf,
            sum_pos
        );
        assert!(
            ins_spl_sbf + sum_neg >= sum_pos + mlp_eq + tail_eq + fee_and_lp_claims,
            "SBF [P0-1] InsuranceVault SPL solvency failed: ins={} + neg={} < pos={} + mlp={} + tail={} + claims={}",
            ins_spl_sbf,
            sum_neg,
            sum_pos,
            mlp_eq,
            tail_eq,
            fee_and_lp_claims
        );
    }

    // =========================================================================
    // GATE 3.8a CHOICE-1 SUPER-WEAPONS REAL MOLLUSK SBF SUITE + 0x45 BENCHMARK
    // =========================================================================
    {
        use meridian_core::payloads::{
            ContingentPerpInitExt, ConvertNegRiskSimplexArgs, MarketEquationInitExt,
            SimplexMarketInitExt, CONTINGENT_TRIGGER_YES,
        };
        use meridian_core::state::{ORDER_FLAG_RPI, OR_FLAG_ASYM_FEE_ENABLED, OR_FLAG_ENABLED};
        use meridian_math::{EQ_OP_PROB_WEIGHTED, EQ_OP_PRODUCT, EQ_OP_RATIO, EQ_OP_SPREAD};

        let mut g38_store = store.clone();
        let g38_now_ts = mollusk.sysvars.clock.unix_timestamp;
        let g38_slot = mollusk.sysvars.clock.slot;

        // Add TEE enclave signer `tee_keys[0]` as a system account so it can co-sign `0x41` TEE VRF batches
        g38_store.insert(
            to_pk(tee_keys[0]),
            Account {
                lamports: 10_000_000,
                data: vec![],
                owner: sys_id,
                executable: false,
                rent_epoch: 0,
            },
        );
        // Fresh well-funded margin accounts (`g38_t1`, `g38_t2`) on `g38_store`
        let g38_t1_raw = [0x81u8; 32];
        let g38_t2_raw = [0x82u8; 32];
        let (g38_m1_raw, g38_m1_bump) = derive_pda(
            &[meridian_core::SEED_MARGIN, &g38_t1_raw, &0u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (g38_m2_raw, g38_m2_bump) = derive_pda(
            &[meridian_core::SEED_MARGIN, &g38_t2_raw, &0u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let g38_t1_usdc_raw = [0x83u8; 32];
        g38_store.insert(
            to_pk(g38_t1_raw),
            Account {
                lamports: 10_000_000,
                data: vec![],
                owner: sys_id,
                executable: false,
                rent_epoch: 0,
            },
        );
        g38_store.insert(
            to_pk(g38_t2_raw),
            Account {
                lamports: 10_000_000,
                data: vec![],
                owner: sys_id,
                executable: false,
                rent_epoch: 0,
            },
        );
        g38_store.insert(
            to_pk(g38_t1_usdc_raw),
            make_spl_token_acct(usdc_mint_raw, g38_t1_raw, 500_000_000_000),
        );
        g38_store.insert(
            to_pk(g38_m1_raw),
            make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
        );
        g38_store.insert(
            to_pk(g38_m2_raw),
            make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
        );
        for (m_raw, owner_raw, b, usdc) in [
            (g38_m1_raw, g38_t1_raw, g38_m1_bump, 200_000_000_000i64),
            (g38_m2_raw, g38_t2_raw, g38_m2_bump, 200_000_000_000i64),
        ] {
            let m: &mut MarginAccount =
                bytemuck::from_bytes_mut(&mut g38_store.get_mut(&to_pk(m_raw)).unwrap().data);
            m.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
            m.owner = owner_raw;
            m.bump = b;
            m.set_margin_key_prefix(u64::from_le_bytes(m_raw[0..8].try_into().unwrap()));
            m.usdc_balance_micro = usdc;
        }
        // Top up InsuranceVault SPL balance to cover our two new test margin accounts
        {
            let ins_acc = g38_store.get_mut(&to_pk(ins_vault_raw)).unwrap();
            let cur = u64::from_le_bytes(ins_acc.data[64..72].try_into().unwrap());
            ins_acc.data[64..72].copy_from_slice(&(cur + 400_000_000_000).to_le_bytes());
        }

        let alloc_mkt_accts = |st: &mut BTreeMap<SbfPubkey, Account>, id: u16| {
            let (m_raw, mb) =
                derive_pda(&[meridian_core::SEED_MARKET_STATE, &id.to_le_bytes()], &ID).unwrap();
            let (s_raw, sb) =
                derive_pda(&[meridian_core::SEED_SLAB, &id.to_le_bytes()], &ID).unwrap();
            let (v_raw, vb) =
                derive_pda(&[meridian_core::SEED_MARKET_VAULT, &id.to_le_bytes()], &ID).unwrap();
            st.insert(to_pk(m_raw), make_prog_acct(MARKET_STATE_SIZE, 15_000_000));
            st.insert(
                to_pk(s_raw),
                make_prog_acct(ORDERBOOK_SLAB_SIZE, 950_000_000),
            );
            st.insert(
                to_pk(v_raw),
                make_spl_token_acct(usdc_mint_raw, global_raw, 0),
            );
            (m_raw, mb, s_raw, sb, v_raw, vb)
        };

        // --- (1) Invention #1 (`OR-pm-AMM` + `0x31` ghost-reserve drain seal) on real SBF ---
        {
            let (or_m, or_mb, or_s, or_sb, or_v, or_vb) = alloc_mkt_accts(&mut g38_store, 79);
            let n_or_init = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 79,
                    instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                    comparison_op: COMPARE_GREATER_OR_EQUAL,
                    bump: or_mb,
                    vault_bump: or_vb,
                    slab_bump: or_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 10,
                    base_maker_rebate_bps: -2,
                    amm_f_base_bps: 15,
                    init_mark_prob_or_price_bps: 5_000,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: g38_now_ts + 3_600,
                    parametric_strike_micro_usdc: 200_000_000,
                    amm_initial_l_lots: 2_000,
                    init_d_eff_micro_usdc: 50_000_000_000,
                    resolution_spec_hash: [0x79; 32],
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x01 Init OR-pm-AMM Parametric Binary",
                vec![
                    (admin_raw, true, true),
                    (global_raw, false, true),
                    (or_m, false, true),
                    (or_s, false, true),
                    (or_v, false, true),
                    (admin_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_or_init],
            );
            let or_state = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(or_m)].data);
            assert_ne!(or_state.or_flags() & OR_FLAG_ENABLED, 0);
            assert_ne!(or_state.or_flags() & OR_FLAG_ASYM_FEE_ENABLED, 0);
            let x_pre = or_state.amm_yes_reserve_q64.to_i128();
            // 0x02 with SOL=$140 shifts OR-pm-AMM delta < 0 without touching reserves at same timestamp
            let lazer_140 =
                build_lazer_message((g38_now_ts as u64) * 1_000_000, 6, 140_000_000, 10);
            put_ix_sysvar(&mut g38_store, &[lazer_signer], &[[0x88u8; 64]], &lazer_140);
            let n_or_sync = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 1,
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x02 OR-pm-AMM Recenter (SOL=$140)",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool_raw, false, false),
                    (or_m, false, true),
                    (or_s, false, true),
                ],
                &ix_buf[..n_or_sync],
            );
            let or_post = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(or_m)].data);
            assert!(
                or_post.or_z_offset_q64() < 0,
                "SBF OR-pm-AMM must shift delta < 0 on $140 spot!"
            );
            assert_eq!(or_post.amm_yes_reserve_q64.to_i128(), x_pre);

            // `[G3.8c-P0-5]` SBF regression on fresh 24h OR-pm-AMM market #87 (`strike=$200`):
            // 1) 0x02 spot=$215 (`delta > 0`, within ±25% twist-guard of $200),
            // 2) Seed YES & Sell 100 YES while `delta > 0`,
            // 3) 0x02 spot=$200 (`delta == 0`, `f_pre > 0`, zero twist-guard clamp!),
            // 4) Small Sell 10 YES + Buy 10 YES execute smoothly without freeze or cliff-overcharge!
            let (or2_m, or2_mb, or2_s, or2_sb, or2_v, or2_vb) = alloc_mkt_accts(&mut g38_store, 87);
            let n_or2_init = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 87,
                    instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                    comparison_op: COMPARE_GREATER_OR_EQUAL,
                    bump: or2_mb,
                    vault_bump: or2_vb,
                    slab_bump: or2_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 10,
                    base_maker_rebate_bps: -2,
                    amm_f_base_bps: 15,
                    init_mark_prob_or_price_bps: 5_000,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: g38_now_ts + 86_400,
                    parametric_strike_micro_usdc: 200_000_000,
                    amm_initial_l_lots: 2_000,
                    init_d_eff_micro_usdc: 50_000_000_000,
                    resolution_spec_hash: [0x87; 32],
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-5] 0x01 Init OR-pm-AMM #87 (24h, K=$200)",
                vec![
                    (admin_raw, true, true),
                    (global_raw, false, true),
                    (or2_m, false, true),
                    (or2_s, false, true),
                    (or2_v, false, true),
                    (admin_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                ],
                &ix_buf[..n_or2_init],
            );
            // Seed trader with 200 YES on #87 before shifting spot
            {
                let or2_copy = *bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(or2_m)].data);
                let m1 = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut g38_store.get_mut(&to_pk(g38_m1_raw)).unwrap().data,
                );
                let oi = m1.find_or_alloc_outcome_slot(&or2_copy).unwrap();
                m1.outcome_positions[oi].yes_lots = 200;
                m1.sync_active_masks();
                let or2_mut = bytemuck::from_bytes_mut::<MarketState>(
                    &mut g38_store.get_mut(&to_pk(or2_m)).unwrap().data,
                );
                or2_mut.vault_minted_pairs_lots =
                    or2_mut.vault_minted_pairs_lots.saturating_add(200);
            }
            // Shift spot to $215 (`delta > 0`)
            let lz_215 =
                build_lazer_message((g38_now_ts as u64) * 1_000_000 + 100, 6, 215_000_000, 10);
            put_ix_sysvar(&mut g38_store, &[lazer_signer], &[[0x89u8; 64]], &lz_215);
            let n_s215 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 1,
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-5] 0x02 OR-pm-AMM #87 Shift Spot $215 (delta > 0)",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool_raw, false, false),
                    (or2_m, false, true),
                    (or2_s, false, true),
                ],
                &ix_buf[..n_s215],
            );
            assert!(
                bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(or2_m)].data)
                    .or_z_offset_q64()
                    > 0,
                "[P0-5] $215 spot vs $200 strike must yield delta > 0"
            );
            // Sell 100 YES while delta > 0
            let n_or_sell100 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 1_000,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-5] 0x40 OR-pm-AMM #87 Sell 100 YES (delta > 0)",
                vec![
                    (g38_t1_raw, true, false),
                    (global_raw, false, true),
                    (or2_m, false, true),
                    (or2_s, false, true),
                    (g38_m1_raw, false, true),
                ],
                &ix_buf[..n_or_sell100],
            );
            // Return spot to exact strike $200 (`-7%` from $215 -> zero twist-guard clamp -> `delta == 0`, `f_pre > 0`)!
            let lazer_200 =
                build_lazer_message((g38_now_ts as u64) * 1_000_000 + 250, 6, 200_000_000, 10);
            put_ix_sysvar(&mut g38_store, &[lazer_signer], &[[0x8Au8; 64]], &lazer_200);
            let n_or_sync_200 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 1,
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-5] 0x02 OR-pm-AMM #87 Return Spot $200 (delta == 0)",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool_raw, false, false),
                    (or2_m, false, true),
                    (or2_s, false, true),
                ],
                &ix_buf[..n_or_sync_200],
            );
            {
                let st = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(or2_m)].data);
                assert_eq!(
                    st.or_z_offset_q64(),
                    0,
                    "[P0-5] Spot at strike must yield delta == 0"
                );
                let f_zero = meridian_math::shifted_invariant_f_q64(
                    st.amm_yes_reserve_q64.to_i128(),
                    st.amm_no_reserve_q64.to_i128(),
                    st.amm_l_eff_q64.to_i128(),
                    0,
                );
                assert!(
                    f_zero > 0,
                    "[P0-5] Expected f_pre > 0 upon returning to delta == 0!"
                );
            }
            let yes_before_s10 =
                bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(g38_m1_raw)].data)
                    .outcome_positions
                    .iter()
                    .find(|o| o.is_active != 0 && o.market_id == 87)
                    .map_or(0, |o| o.yes_lots);
            let n_or_sell10 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 3_000,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-5] 0x40 OR-pm-AMM #87 Small Sell 10 YES (delta == 0, f_pre > 0)",
                vec![
                    (g38_t1_raw, true, false),
                    (global_raw, false, true),
                    (or2_m, false, true),
                    (or2_s, false, true),
                    (g38_m1_raw, false, true),
                ],
                &ix_buf[..n_or_sell10],
            );
            let yes_after_s10 =
                bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(g38_m1_raw)].data)
                    .outcome_positions
                    .iter()
                    .find(|o| o.is_active != 0 && o.market_id == 87)
                    .map_or(0, |o| o.yes_lots);
            assert_eq!(
                yes_before_s10 - yes_after_s10,
                10,
                "[P0-5] SBF OR-pm-AMM small Sell at delta == 0 MUST NOT freeze!"
            );
            let n_or_buy10 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 6_500,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-5] 0x40 OR-pm-AMM #87 Small Buy 10 YES (delta == 0, f_pre > 0)",
                vec![
                    (g38_t1_raw, true, false),
                    (global_raw, false, true),
                    (or2_m, false, true),
                    (or2_s, false, true),
                    (g38_m1_raw, false, true),
                ],
                &ix_buf[..n_or_buy10],
            );
            let yes_after_b10 =
                bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(g38_m1_raw)].data)
                    .outcome_positions
                    .iter()
                    .find(|o| o.is_active != 0 && o.market_id == 87)
                    .map_or(0, |o| o.yes_lots);
            assert_eq!(
                yes_after_b10 - yes_after_s10,
                10,
                "[P0-5] SBF OR-pm-AMM small Buy at delta == 0 MUST execute at fair prob without cliff-overcharge!"
            );
            // Clean up g38_m1's position on #87 so later steps don't need #87 in extra_markets
            {
                let m1 = bytemuck::from_bytes_mut::<MarginAccount>(
                    &mut g38_store.get_mut(&to_pk(g38_m1_raw)).unwrap().data,
                );
                for o in &mut m1.outcome_positions {
                    if o.market_id == 87 {
                        *o = bytemuck::Zeroable::zeroed();
                    }
                }
                m1.sync_active_masks();
            }
        }

        // --- (2) Invention #2 (`0x45 ConvertNegRiskSimplex` — 22nd Opcode Benchmark!) on real SBF ---
        {
            let mut sx_mkts = [([0u8; 32], 0u8, [0u8; 32], 0u8, [0u8; 32], 0u8); 3];
            for idx in 0..3usize {
                let id = (80 + idx) as u16;
                sx_mkts[idx] = alloc_mkt_accts(&mut g38_store, id);
                let n_base = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::InitMarketAndSlab,
                    &InitMarketArgs {
                        market_id: id,
                        instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                        risk_group_id: 255,
                        resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                        comparison_op: 0,
                        bump: sx_mkts[idx].1,
                        vault_bump: sx_mkts[idx].5,
                        slab_bump: sx_mkts[idx].3,
                        _pad0: [0; 3],
                        pyth_lazer_feed_id: 0,
                        base_taker_fee_bps: 10,
                        base_maker_rebate_bps: -2,
                        amm_f_base_bps: 15,
                        init_mark_prob_or_price_bps: 3_333,
                        lot_size_micro_usdc: 1_000_000,
                        expiry_ts_s: g38_now_ts + 86_400,
                        parametric_strike_micro_usdc: 0,
                        amm_initial_l_lots: 3_000,
                        init_d_eff_micro_usdc: 50_000_000_000,
                        resolution_spec_hash: [(0xB0 + idx) as u8; 32],
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let sx_ext = SimplexMarketInitExt {
                    simplex_group_id: 45,
                    simplex_n_outcomes: 3,
                    simplex_outcome_idx: idx as u8,
                    simplex_anchor_market_id: 80,
                };
                let ext_sz = core::mem::size_of::<SimplexMarketInitExt>();
                unsafe {
                    core::ptr::copy_nonoverlapping(
                        &sx_ext as *const _ as *const u8,
                        ix_buf[n_base..].as_mut_ptr(),
                        ext_sz,
                    );
                }
                assert_eq!(n_base + ext_sz, 103);
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8a 0x01 Init Simplex Leg (103B)",
                    vec![
                        (admin_raw, true, true),
                        (global_raw, false, true),
                        (sx_mkts[idx].0, false, true),
                        (sx_mkts[idx].2, false, true),
                        (sx_mkts[idx].4, false, true),
                        (admin_usdc_raw, false, true),
                        (ins_vault_raw, false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n_base + ext_sz],
                );
                let ms =
                    bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(sx_mkts[idx].0)].data);
                assert_eq!(ms.or_flags() & OR_FLAG_ENABLED, 0);
                assert_ne!(ms.or_flags() & OR_FLAG_ASYM_FEE_ENABLED, 0);
            }
            // Skew leg 0 UP (`Buy 2000 YES`) so `sum(P_i) > 10_000 bps`
            let n_skew = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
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
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x40 Skew Simplex Leg 0 UP",
                vec![
                    (g38_t1_raw, true, false),
                    (global_raw, false, true),
                    (sx_mkts[0].0, false, true),
                    (sx_mkts[0].2, false, true),
                    (g38_m1_raw, false, true),
                ],
                &ix_buf[..n_skew],
            );
            // Execute & benchmark 22nd opcode: `0x45 ConvertNegRiskSimplex` on real SBF!
            let n_45 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ConvertNegRiskSimplex,
                &ConvertNegRiskSimplexArgs {
                    simplex_group_id: 45,
                    n_outcomes: 3,
                    max_q_lots: 10_000,
                    min_surplus_micro_usdc: 1,
                },
                &mut ix_buf,
            )
            .unwrap();
            let cu_45 = exec_ok(
                &mollusk,
                &mut g38_store,
                "0x45 ConvertNegRiskSimplex (N=3)",
                vec![
                    (g38_t2_raw, true, false),
                    (global_raw, false, true),
                    (g38_m2_raw, false, true),
                    (sx_mkts[0].0, false, true),
                    (sx_mkts[1].0, false, true),
                    (sx_mkts[2].0, false, true),
                ],
                &ix_buf[..n_45],
            );
            cu_log.push((0x45, "ConvertNegRiskSimplex", cu_45));
            let anc = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(sx_mkts[0].0)].data);
            assert!(
                anc.simplex_net_complete_sets_lots() > 0,
                "SBF 0x45 must mint complete sets (Q_net > 0) when sum(P) > 1!"
            );
        }

        // --- (3) Inventions #3 & #4 (`RPI` + TEE-VRF `0x41` Cashback + `[P0-RPI-1]` replay seal + `[P0-RPI-2]` outage liveness) on real SBF ---
        {
            let g38_t3_raw = [0x84u8; 32];
            let (g38_m3_raw, g38_m3_bump) = derive_pda(
                &[meridian_core::SEED_MARGIN, &g38_t3_raw, &0u16.to_le_bytes()],
                &ID,
            )
            .unwrap();
            let g38_t3_usdc_raw = [0x85u8; 32];
            g38_store.insert(
                to_pk(g38_t3_raw),
                Account {
                    lamports: 10_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            );
            g38_store.insert(
                to_pk(g38_t3_usdc_raw),
                make_spl_token_acct(usdc_mint_raw, g38_t3_raw, 10_000_000_000),
            );
            g38_store.insert(
                to_pk(g38_m3_raw),
                make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
            );
            {
                let m3: &mut MarginAccount = bytemuck::from_bytes_mut(
                    &mut g38_store.get_mut(&to_pk(g38_m3_raw)).unwrap().data,
                );
                m3.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                m3.owner = g38_t3_raw;
                m3.bump = g38_m3_bump;
                m3.set_margin_key_prefix(u64::from_le_bytes(g38_m3_raw[0..8].try_into().unwrap()));
                m3.usdc_balance_micro = 100_000_000_000;
            }
            {
                let ins_acc = g38_store.get_mut(&to_pk(ins_vault_raw)).unwrap();
                let cur = u64::from_le_bytes(ins_acc.data[64..72].try_into().unwrap());
                ins_acc.data[64..72].copy_from_slice(&(cur + 100_000_000_000).to_le_bytes());
            }

            let (rp_m, rp_mb, rp_s, rp_sb, rp_v, rp_vb) = alloc_mkt_accts(&mut g38_store, 83);
            let n_rp_init = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 83,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: rp_mb,
                    vault_bump: rp_vb,
                    slab_bump: rp_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 10,
                    base_maker_rebate_bps: -2,
                    amm_f_base_bps: 0,
                    init_mark_prob_or_price_bps: 200,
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
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x01 Init RPI Perp",
                vec![
                    (admin_raw, true, true),
                    (global_raw, false, true),
                    (rp_m, false, true),
                    (rp_s, false, true),
                    (rp_v, false, true),
                ],
                &ix_buf[..n_rp_init],
            );
            let lazer_200 =
                build_lazer_message((g38_now_ts as u64) * 1_000_000, 6, 200_000_000, 10);
            put_ix_sysvar(&mut g38_store, &[lazer_signer], &[[0x99u8; 64]], &lazer_200);
            let n_rp_sync = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 1,
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x02 Sync RPI Perp ($200)",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool_raw, false, false),
                    (rp_m, false, true),
                    (rp_s, false, true),
                ],
                &ix_buf[..n_rp_sync],
            );
            let rp_ask_tick = {
                let sl = bytemuck::from_bytes::<OrderbookSlab>(&g38_store[&to_pk(rp_s)].data);
                (200 - sl.header.base_global_tick) as u16
            };
            // Seed normal two-sided public depth inside +-2% of $200 ($199 bid + $203 ask) + RPI ask at $200
            // then sync 0x02 (+1us) so D_eff updates from 0 -> $1,990 (OI cap = $4,975) while $200 RPI sits inside spread!
            let n_rpi_bid = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: rp_ask_tick - 1,
                    qty_lots: 10,
                    client_id: 8300,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x30 Seed Public Bid ($199) for D_eff",
                vec![
                    (g38_t2_raw, true, false),
                    (global_raw, false, false),
                    (rp_m, false, true),
                    (rp_s, false, true),
                    (g38_m2_raw, false, true),
                ],
                &ix_buf[..n_rpi_bid],
            );
            let n_pub_ask = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: rp_ask_tick + 3,
                    qty_lots: 10,
                    client_id: 8302,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x30 Seed Public Ask ($203) for D_eff",
                vec![
                    (g38_t2_raw, true, false),
                    (global_raw, false, false),
                    (rp_m, false, true),
                    (rp_s, false, true),
                    (g38_m2_raw, false, true),
                ],
                &ix_buf[..n_pub_ask],
            );
            let lazer_200_b =
                build_lazer_message((g38_now_ts as u64) * 1_000_000 + 1, 6, 200_000_000, 10);
            put_ix_sysvar(
                &mut g38_store,
                &[lazer_signer],
                &[[0x9Au8; 64]],
                &lazer_200_b,
            );
            let n_rp_sync_b = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 1,
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x02 Sync RPI Perp D_eff ($200)",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool_raw, false, false),
                    (rp_m, false, true),
                    (rp_s, false, true),
                ],
                &ix_buf[..n_rp_sync_b],
            );
            let n_rpi_post = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::PlaceMakerOrder,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: rp_ask_tick,
                    qty_lots: 10,
                    client_id: 8301,
                    flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
                    peg_or_ttl: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x30 Post RPI Ask ($200)",
                vec![
                    (g38_t2_raw, true, false),
                    (global_raw, false, false),
                    (rp_m, false, true),
                    (rp_s, false, true),
                    (g38_m2_raw, false, true),
                ],
                &ix_buf[..n_rpi_post],
            );
            // 0x40 MUST skip RPI ask (0 fill!)
            let n_40_skip = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ExecuteHybridTrade,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: rp_ask_tick + 2,
                    max_lots: 5,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x40 Skips RPI Ask",
                vec![
                    (g38_t3_raw, true, false),
                    (global_raw, false, true),
                    (rp_m, false, true),
                    (rp_s, false, true),
                    (g38_m3_raw, false, true),
                    (g38_m2_raw, false, true),
                ],
                &ix_buf[..n_40_skip],
            );
            assert_eq!(
                bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(g38_m3_raw)].data)
                    .perp_positions[0]
                    .base_lots,
                0,
                "SBF 0x40 MUST NOT fill ORDER_FLAG_RPI ask!"
            );

            // TEE-VRF 0x41 (with SYSVAR_INSTRUCTIONS_ID + tee_keys[0] signer + 1-byte vrf_ix_idx) FILLS RPI ask & increments vrf_batch_seq!
            let mut p41_vrf = pack_batch_update(
                &[],
                &[],
                &[HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: rp_ask_tick + 2,
                    max_lots: 5,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                }],
            );
            let base_len = p41_vrf.len();
            p41_vrf.push(0u8); // vrf_ix_idx = 0
            let payload_hash = sha256_bytes(&[&p41_vrf[1..base_len]]);
            let mut vrf_msg = [0u8; 96];
            vrf_msg[0..16].copy_from_slice(b"MERIDIAN_RPI_V2\0");
            vrf_msg[16..48].copy_from_slice(&rp_m);
            vrf_msg[48..56].copy_from_slice(&g38_slot.to_le_bytes());
            vrf_msg[56..64].copy_from_slice(&0u64.to_le_bytes()); // vrf_batch_seq == 0
            vrf_msg[64..96].copy_from_slice(&payload_hash);
            put_ix_sysvar(
                &mut g38_store,
                &tee_keys[0..3],
                &[[0x7Au8; 64], [0x7Bu8; 64], [0x7Cu8; 64]],
                &vrf_msg,
            );
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x41 TEE-VRF Fills RPI Ask + Cashback Pool",
                vec![
                    (g38_t3_raw, true, false),
                    (global_raw, false, true),
                    (rp_m, false, true),
                    (rp_s, false, true),
                    (g38_m3_raw, false, true),
                    (g38_m2_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (tee_keys[0], true, false),
                ],
                &p41_vrf,
            );
            assert_eq!(
                bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(g38_m3_raw)].data)
                    .perp_positions[0]
                    .base_lots,
                5,
                "SBF TEE-VRF 0x41 MUST fill RPI ask!"
            );
            assert_eq!(
                bytemuck::from_bytes::<OrderbookSlab>(&g38_store[&to_pk(rp_s)].data)
                    .header
                    .vrf_batch_seq(),
                1,
                "[P0-RPI-1 SBF] 0x41 TEE-VRF must increment vrf_batch_seq!"
            );
            assert!(
                bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(rp_m)].data)
                    .cashback_pool_micro_usdc()
                    > 0,
                "SBF non-contingent Perp fill must fund cashback_pool_micro_usdc!"
            );
            // Replaying exact same VRF signature in same slot MUST revert (`[P0-RPI-1]`)!
            exec_err(
                &mollusk,
                &g38_store,
                "[P0-RPI-1 SBF] Same-slot TEE-VRF replay rejected",
                vec![
                    (g38_t3_raw, true, false),
                    (global_raw, false, true),
                    (rp_m, false, true),
                    (rp_s, false, true),
                    (g38_m3_raw, false, true),
                    (g38_m2_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (tee_keys[0], true, false),
                ],
                &p41_vrf,
            );

            // `[P0-RPI-2]` Outage Liveness: flat account with anomaly-profit bit armed withdraws principal during > 600s Pyth outage!
            mollusk.sysvars.clock.unix_timestamp = g38_now_ts + 700; // > 600s stale Pyth!
            let mut out_store = g38_store.clone();
            {
                let m3: &mut MarginAccount = bytemuck::from_bytes_mut(
                    &mut out_store.get_mut(&to_pk(g38_m3_raw)).unwrap().data,
                );
                m3.perp_positions[0].base_lots = 0;
                m3.perp_positions[0].quote_entry_micro_usdc = 0;
                m3.perp_positions[0].is_active = 0;
                m3.perp_positions[0].realized_pnl_micro = 1_000_000_000;
                m3.set_perp_slot_anomaly_profit(0, true);
                m3.sync_active_masks();
            }
            let n_wd_outage = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
                &CollateralArgs {
                    is_deposit: 0,
                    asset_id: ASSET_USDC,
                    amount: 50_000_000_000,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut out_store,
                "[P0-RPI-2 SBF] Flat anomaly-bit account withdraws during >600s Pyth outage",
                vec![
                    (g38_t3_raw, true, false),
                    (global_raw, false, true),
                    (g38_m3_raw, false, true),
                    (g38_t3_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (rp_m, false, false),
                ],
                &ix_buf[..n_wd_outage],
            );
            mollusk.sysvars.clock.unix_timestamp = g38_now_ts;
            assert!(
                !bytemuck::from_bytes::<MarginAccount>(&out_store[&to_pk(g38_m3_raw)].data)
                    .is_perp_slot_anomaly_profit(0),
                "[P0-RPI-2 SBF] Expired anomaly bit must clear on outage withdrawal!"
            );
        }

        // --- (4) Invention #5 (`Composable Rational Market Equations`: 105B/110B `0x01` + Multi-Feed `0x02`) on real SBF ---
        {
            let (eq_r_m, eq_r_mb, eq_r_s, eq_r_sb, eq_r_v, eq_r_vb) =
                alloc_mkt_accts(&mut g38_store, 84);
            let (eq_pw_m, eq_pw_mb, eq_pw_s, eq_pw_sb, eq_pw_v, eq_pw_vb) =
                alloc_mkt_accts(&mut g38_store, 85);
            // 110 B `0x01` (`ContingentPerpInitExt` + `MarketEquationInitExt` RATIO `SOL/ETH * 1000`)
            let n_base_r = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 84,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: eq_r_mb,
                    vault_bump: eq_r_vb,
                    slab_bump: eq_r_sb,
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
            let c_ext = ContingentPerpInitExt {
                event_market_id: 80,
                target_perp_market_id: 83,
                trigger_outcome: CONTINGENT_TRIGGER_YES,
            };
            let r_ext = MarketEquationInitExt {
                feed_b_id: 7,
                eq_op: EQ_OP_RATIO,
                linked_event_mkt_id: 0,
                scale_exp: 3,
            };
            let c_sz = core::mem::size_of::<ContingentPerpInitExt>();
            let e_sz = core::mem::size_of::<MarketEquationInitExt>();
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &c_ext as *const _ as *const u8,
                    ix_buf[n_base_r..].as_mut_ptr(),
                    c_sz,
                );
                core::ptr::copy_nonoverlapping(
                    &r_ext as *const _ as *const u8,
                    ix_buf[n_base_r + c_sz..].as_mut_ptr(),
                    e_sz,
                );
            }
            assert_eq!(n_base_r + c_sz + e_sz, 110);
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x01 Init Contingent+RATIO Perp (110B)",
                vec![
                    (admin_raw, true, true),
                    (global_raw, false, true),
                    (eq_r_m, false, true),
                    (eq_r_s, false, true),
                    (eq_r_v, false, true),
                ],
                &ix_buf[..110],
            );

            // 105 B `0x01` (`PROB_WEIGHTED` linked to active DCR market 80)
            let (evt80_m, _) = derive_pda(
                &[meridian_core::SEED_MARKET_STATE, &80u16.to_le_bytes()],
                &ID,
            )
            .unwrap();
            let n_base_pw = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 85,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: eq_pw_mb,
                    vault_bump: eq_pw_vb,
                    slab_bump: eq_pw_sb,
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
            let pw_ext = MarketEquationInitExt {
                feed_b_id: 0,
                eq_op: EQ_OP_PROB_WEIGHTED,
                linked_event_mkt_id: 80,
                scale_exp: 0,
            };
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &pw_ext as *const _ as *const u8,
                    ix_buf[n_base_pw..].as_mut_ptr(),
                    e_sz,
                );
            }
            assert_eq!(n_base_pw + e_sz, 105);
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x01 Init PROB_WEIGHTED Perp (105B)",
                vec![
                    (admin_raw, true, true),
                    (global_raw, false, true),
                    (eq_pw_m, false, true),
                    (eq_pw_s, false, true),
                    (eq_pw_v, false, true),
                    (evt80_m, false, false),
                ],
                &ix_buf[..105],
            );

            // Multi-feed `0x02` (2 feeds: SOL=$200 [id=6], ETH=$4000 [id=7]) updating BOTH RATIO (#84) and PROB_WEIGHTED (#85) in 1 tx!
            let lazer_2f = build_lazer_multi_message(
                (g38_now_ts as u64) * 1_000_000,
                &[(6, 200_000_000, 10), (7, 4_000_000_000, 10)],
            );
            put_ix_sysvar(&mut g38_store, &[lazer_signer], &[[0x7Bu8; 64]], &lazer_2f);
            let n_sync_eq = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 2,
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8a 0x02 Multi-Feed Sync (RATIO + PROB_WEIGHTED)",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool_raw, false, false),
                    (eq_r_m, false, true),
                    (eq_r_s, false, true),
                    (eq_pw_m, false, true),
                    (eq_pw_s, false, true),
                    (evt80_m, false, false), // trailing quiet DCR event market (`[P0-EQ-2]`!)
                ],
                &ix_buf[..n_sync_eq],
            );
            let r_mark = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(eq_r_m)].data)
                .mark_price_q64
                .to_i128()
                >> 64;
            let pw_mark = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(eq_pw_m)].data)
                .mark_price_q64
                .to_i128()
                >> 64;
            let evt80_p = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(evt80_m)].data)
                .mark_price_q64
                .to_i128();
            let expected_pw = (200_000_000i128 * evt80_p) >> 64;
            assert_eq!(
                r_mark, 50_000_000,
                "SBF RATIO SOL/ETH*1000 must equal exact $50.00!"
            );
            assert!(
                (pw_mark - expected_pw).abs() <= 2,
                "SBF PROB_WEIGHTED SOL*P_event ({pw_mark}) must match exact expected ({expected_pw})!"
            );
            assert_eq!(
                bytemuck::from_bytes::<GlobalConfig>(&g38_store[&to_pk(global_raw)].data)
                    .group_spot_price_q64[0]
                    .to_i128()
                    >> 64,
                200_000_000,
                "SBF equation markets MUST NEVER corrupt GlobalConfig SOL spot!"
            );
            let _ = (EQ_OP_SPREAD, EQ_OP_PRODUCT);

            // `[G3.8c-P0-1]` SBF regression: `PROB_WEIGHTED` + `scale_exp: 2` exact mark & SPAN valuation (0 `100x` inflation!)
            let (eq_pw2_m, eq_pw2_mb, eq_pw2_s, eq_pw2_sb, eq_pw2_v, eq_pw2_vb) =
                alloc_mkt_accts(&mut g38_store, 86);
            let n_base_pw2 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: 86,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: eq_pw2_mb,
                    vault_bump: eq_pw2_vb,
                    slab_bump: eq_pw2_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 8, // isolated feed for $2.00 * 10^2 = $200 scaled spot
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
            let pw2_ext = MarketEquationInitExt {
                feed_b_id: 0,
                eq_op: EQ_OP_PROB_WEIGHTED,
                linked_event_mkt_id: 80,
                scale_exp: 2,
            };
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &pw2_ext as *const _ as *const u8,
                    ix_buf[n_base_pw2..].as_mut_ptr(),
                    e_sz,
                );
            }
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-1] 0x01 Init PROB_WEIGHTED scale_exp=2 (105B)",
                vec![
                    (admin_raw, true, true),
                    (global_raw, false, true),
                    (eq_pw2_m, false, true),
                    (eq_pw2_s, false, true),
                    (eq_pw2_v, false, true),
                    (evt80_m, false, false),
                ],
                &ix_buf[..105],
            );
            let lazer_pw2 =
                build_lazer_message((g38_now_ts as u64) * 1_000_000 + 300, 8, 2_000_000, 10);
            put_ix_sysvar(&mut g38_store, &[lazer_signer], &[[0x7Cu8; 64]], &lazer_pw2);
            let n_sync_pw2 = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::SyncPythLazerAndJito,
                &SyncLazerArgs {
                    feed_count: 1,
                    ed25519_ix_idx: 0,
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-1] 0x02 Sync PROB_WEIGHTED scale_exp=2 ($2.00 * 10^2 * P)",
                vec![
                    (admin_raw, true, false),
                    (global_raw, false, true),
                    (SYSVAR_INSTRUCTIONS_ID, false, false),
                    (PYTH_LAZER_STORAGE_ID, false, false),
                    (jito_pool_raw, false, false),
                    (eq_pw2_m, false, true),
                    (eq_pw2_s, false, true),
                    (evt80_m, false, false),
                ],
                &ix_buf[..n_sync_pw2],
            );
            let pw2_st = bytemuck::from_bytes::<MarketState>(&g38_store[&to_pk(eq_pw2_m)].data);
            let pw2_mark = pw2_st.mark_price_q64.to_i128() >> 64;
            assert_eq!(pw2_st.index_price_q64.to_i128() >> 64, 200_000_000);
            assert!(
                (pw2_mark - expected_pw).abs() <= 2,
                "[P0-1] SBF PROB_WEIGHTED scale_exp=2 mark ({pw2_mark}) must equal expected ({expected_pw}), NOT 100x!"
            );
            // Verify live SPAN valuation on SBF via 0x42 withdrawal with +10 lots @ pw2_mark and $2,000 USDC!
            // If resolve_perp_mark_micro double-scaled by 100x, binary-corner req would be 100x (~$100k) and 0x42 would fail InsufficientMargin!
            let pw2_owner_raw = [0x86u8; 32];
            let (pw2_margin_raw, pw2_margin_bump) = derive_pda(
                &[
                    meridian_core::SEED_MARGIN,
                    &pw2_owner_raw,
                    &0u16.to_le_bytes(),
                ],
                &ID,
            )
            .unwrap();
            let pw2_usdc_raw = [0x87u8; 32];
            g38_store.insert(
                to_pk(pw2_owner_raw),
                Account {
                    lamports: 10_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            );
            g38_store.insert(
                to_pk(pw2_usdc_raw),
                make_spl_token_acct(usdc_mint_raw, pw2_owner_raw, 0),
            );
            g38_store.insert(
                to_pk(pw2_margin_raw),
                make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
            );
            {
                let pm: &mut MarginAccount = bytemuck::from_bytes_mut(
                    &mut g38_store.get_mut(&to_pk(pw2_margin_raw)).unwrap().data,
                );
                pm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                pm.owner = pw2_owner_raw;
                pm.bump = pw2_margin_bump;
                pm.set_margin_key_prefix(u64::from_le_bytes(
                    pw2_margin_raw[0..8].try_into().unwrap(),
                ));
                pm.usdc_balance_micro = 2_000_000_000; // $2,000
                let slot_i = pm.find_or_alloc_perp_slot(86, 0).unwrap();
                pm.perp_positions[slot_i].base_lots = 10;
                pm.perp_positions[slot_i].quote_entry_micro_usdc = -(10 * pw2_mark as i64);
                pm.sync_active_masks();
            }
            let n_pw2_wd = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
                &CollateralArgs {
                    is_deposit: 0,
                    asset_id: ASSET_USDC,
                    amount: 500_000_000, // withdraw $500 -> leaves $1,500 > ~$667 req!
                },
                &mut ix_buf,
            )
            .unwrap();
            let _ = exec_ok(
                &mollusk,
                &mut g38_store,
                "Gate3.8c [P0-1] 0x42 Withdraw with PROB_WEIGHTED scale_exp=2 (0 100x inflation)",
                vec![
                    (pw2_owner_raw, true, false),
                    (global_raw, false, true),
                    (pw2_margin_raw, false, true),
                    (pw2_usdc_raw, false, true),
                    (ins_vault_raw, false, true),
                    (SPL_TOKEN_PROGRAM_ID, false, false),
                    (eq_pw2_m, false, false),
                    (evt80_m, false, false),
                ],
                &ix_buf[..n_pw2_wd],
            );
            assert_eq!(
                bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(pw2_margin_raw)].data)
                    .usdc_balance_micro,
                1_500_000_000,
                "[P0-1] SBF 0x42 withdrawal with PROB_WEIGHTED scale_exp=2 must succeed cleanly!"
            );

            // `[G3.8d-P0-1]` SBF regression: `0x20` liquidation on `PROB_WEIGHTED` Perp (`M_eq = SOL * P(Event #80)`)
            // with stale `$100` `mark_price_q64` and live `P(Event #80) = 80%` (`$200 * 0.80 = $160`) MUST execute
            // at exact live `$160` on real Mollusk SBF -> `$0` `BackstopMlpVault` drain, positive victim equity,
            // and `$0` instant liquidator windfall!
            {
                {
                    let ev_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(evt80_m)).unwrap().data,
                    );
                    ev_mut.mark_price_q64 = meridian_core::AlignedI128::from_i128(
                        (meridian_math::ONE_Q64 * 8_000) / 10_000,
                    ); // 80%
                    let pw_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(eq_pw_m)).unwrap().data,
                    );
                    pw_mut.index_price_q64 =
                        meridian_core::AlignedI128::from_i128(200_000_000i128 << 64); // $200 SOL
                    pw_mut.mark_price_q64 =
                        meridian_core::AlignedI128::from_i128(100_000_000i128 << 64); // stale/clamped $100
                    pw_mut.open_interest_lots = 100;
                    pw_mut.d_eff_micro_usdc = 100_000_000_000;
                }
                let vic_owner_raw = [0x88u8; 32];
                let liq_owner_raw = [0x89u8; 32];
                let (vic_margin_raw, vic_margin_bump) = derive_pda(
                    &[
                        meridian_core::SEED_MARGIN,
                        &vic_owner_raw,
                        &0u16.to_le_bytes(),
                    ],
                    &ID,
                )
                .unwrap();
                let (liq_margin_raw, liq_margin_bump) = derive_pda(
                    &[
                        meridian_core::SEED_MARGIN,
                        &liq_owner_raw,
                        &0u16.to_le_bytes(),
                    ],
                    &ID,
                )
                .unwrap();
                for owner_raw in [vic_owner_raw, liq_owner_raw] {
                    g38_store.insert(
                        to_pk(owner_raw),
                        Account {
                            lamports: 10_000_000,
                            data: vec![],
                            owner: sys_id,
                            executable: false,
                            rent_epoch: 0,
                        },
                    );
                }
                g38_store.insert(
                    to_pk(vic_margin_raw),
                    make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
                );
                g38_store.insert(
                    to_pk(liq_margin_raw),
                    make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000),
                );
                {
                    let vm: &mut MarginAccount = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(vic_margin_raw)).unwrap().data,
                    );
                    vm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                    vm.owner = vic_owner_raw;
                    vm.bump = vic_margin_bump;
                    vm.set_margin_key_prefix(u64::from_le_bytes(
                        vic_margin_raw[0..8].try_into().unwrap(),
                    ));
                    vm.usdc_balance_micro = 2_000_000_000; // $2,000 margin
                    let s_v = vm.find_or_alloc_perp_slot(85, 0).unwrap();
                    vm.perp_positions[s_v].base_lots = 100;
                    vm.perp_positions[s_v].quote_entry_micro_usdc = -17_000_000_000; // +100 LONG @ $170
                    vm.sync_active_masks();

                    let lm: &mut MarginAccount = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(liq_margin_raw)).unwrap().data,
                    );
                    lm.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                    lm.owner = liq_owner_raw;
                    lm.bump = liq_margin_bump;
                    lm.set_margin_key_prefix(u64::from_le_bytes(
                        liq_margin_raw[0..8].try_into().unwrap(),
                    ));
                    lm.usdc_balance_micro = 50_000_000_000; // $50,000 liquidator margin
                    lm.sync_active_masks();
                }
                let mlp_before_pw =
                    bytemuck::from_bytes::<LiquidityVault>(&g38_store[&to_pk(mlp_raw)].data)
                        .total_equity_micro_usdc;
                let n_pw_liq = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::LiquidatePartialSpan,
                    &LiquidateArgs {
                        target_group: 0,
                        max_lots: 100,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let cu_pw_liq = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8d [NEW-P0-1] 0x20 PROB_WEIGHTED Live-Mark Liquidation",
                    vec![
                        (liq_owner_raw, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (vic_margin_raw, false, true),
                        (liq_margin_raw, false, true),
                        (mlp_raw, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_pw_liq],
                );
                assert!(
                    cu_pw_liq < 200_000,
                    "PROB_WEIGHTED 0x20 CU {cu_pw_liq} must be < 200,000"
                );

                let vic_post =
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(vic_margin_raw)].data);
                let liq_post =
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(liq_margin_raw)].data);
                let mlp_after_pw =
                    bytemuck::from_bytes::<LiquidityVault>(&g38_store[&to_pk(mlp_raw)].data)
                        .total_equity_micro_usdc;
                let closed_sbf = liq_post.perp_positions[0].base_lots;
                assert!(closed_sbf > 0 && closed_sbf <= 100);
                assert_eq!(
                    liq_post.perp_positions[0].quote_entry_micro_usdc,
                    -closed_sbf * 160_000_000,
                    "[NEW-P0-1] SBF 0x20 MUST execute PROB_WEIGHTED liquidation at exact live $160 mark, NOT stale $100!"
                );
                assert_eq!(
                    liq_post.perp_positions[0].cached_mark_price_q64.to_i128() >> 64,
                    160_000_000,
                    "[NEW-P0-1] SBF liquidator cached mark must be live $160!"
                );
                assert!(
                    mlp_after_pw >= mlp_before_pw,
                    "[NEW-P0-1] SBF BackstopMlpVault MUST suffer $0 drain! before={mlp_before_pw} after={mlp_after_pw}"
                );
                assert!(
                    vic_post.usdc_balance_micro > 0,
                    "[NEW-P0-1] SBF victim must retain positive USDC after live-$160 liquidation! got={}",
                    vic_post.usdc_balance_micro
                );
                let tot_before_sbf: i128 =
                    2_000_000_000i128 + 50_000_000_000i128 + (mlp_before_pw as i128)
                        - 17_000_000_000i128;
                let tot_after_sbf: i128 = (vic_post.usdc_balance_micro as i128)
                    + (liq_post.usdc_balance_micro as i128)
                    + (mlp_after_pw as i128)
                    + (vic_post.perp_positions[0].quote_entry_micro_usdc as i128)
                    + (liq_post.perp_positions[0].quote_entry_micro_usdc as i128);
                assert_eq!(
                    tot_before_sbf, tot_after_sbf,
                    "[NEW-P0-1] Exact 0 drift on SBF 0x20 PROB_WEIGHTED liquidation!"
                );
            }

            // `[G3.8d-P2-4]` Real Mollusk SBF regression: Stale-oracle `PROB_WEIGHTED` Perp pure de-risk
            // (`perp_market_equity_micro` + `hybrid_router` live mark parity under `#[cfg(target_os = "solana")]`).
            // Market #85 has `index_price_q64 = $200`, stale `mark_price_q64 = $100`, linked Event #80 = 80%
            // -> live mark = `$160`.
            // 1. Adverse/equity-destroying maker de-risk at `$120` (appears +$20/lot profitable at stale `$100`,
            //    actually -$40/lot destructive at live `$160`) MUST be REJECTED with `OracleStaleOrInvalid`!
            // 2. Truly equity-preserving pure de-risk at exact live `$160` MUST SUCCEED even with stale oracle!
            {
                let base_tick_pw =
                    bytemuck::from_bytes::<OrderbookSlab>(&g38_store[&to_pk(eq_pw_s)].data)
                        .header
                        .base_global_tick;
                let tick_120 = (120i64 - base_tick_pw) as u16;
                let tick_160 = (160i64 - base_tick_pw) as u16;

                let m1_owner = [0x91u8; 32]; // Maker 1: LONG +10 @ $160, rests Ask @ $120 (equity-destroying at live $160)
                let t1_owner = [0x92u8; 32]; // Taker 1: SHORT -10 @ $160, attempts 0x40 Buy 5 @ $120
                let m2_owner = [0x93u8; 32]; // Maker 2: SHORT -10 @ $160, rests Bid @ $160 (equity-preserving at live $160)
                let t2_owner = [0x94u8; 32]; // Taker 2: LONG +10 @ $160, executes 0x40 Sell 5 @ $160

                let mut margins_p24 = [[0u8; 32]; 4];
                for (k, ow) in [m1_owner, t1_owner, m2_owner, t2_owner].iter().enumerate() {
                    let (mpk, mbump) =
                        derive_pda(&[meridian_core::SEED_MARGIN, ow, &0u16.to_le_bytes()], &ID)
                            .unwrap();
                    margins_p24[k] = mpk;
                    g38_store.insert(
                        to_pk(*ow),
                        Account {
                            lamports: 10_000_000,
                            data: vec![],
                            owner: sys_id,
                            executable: false,
                            rent_epoch: 0,
                        },
                    );
                    g38_store.insert(to_pk(mpk), make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000));
                    let ma: &mut MarginAccount =
                        bytemuck::from_bytes_mut(&mut g38_store.get_mut(&to_pk(mpk)).unwrap().data);
                    ma.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                    ma.owner = *ow;
                    ma.bump = mbump;
                    ma.set_margin_key_prefix(u64::from_le_bytes(mpk[0..8].try_into().unwrap()));
                    ma.usdc_balance_micro = 20_000_000_000; // $20,000
                    let sl = ma.find_or_alloc_perp_slot(85, 0).unwrap();
                    let signed_init: i64 = match k {
                        0 | 3 => 10, // M1, T2: LONG +10 @ $160
                        _ => -10,    // T1, M2: SHORT -10 @ $160
                    };
                    ma.perp_positions[sl].base_lots = signed_init;
                    ma.perp_positions[sl].quote_entry_micro_usdc = -signed_init * 160_000_000;
                    ma.sync_active_masks();
                }
                let [m1_margin, t1_margin, m2_margin, t2_margin] = margins_p24;

                // Ensure fresh oracle while posting both resting maker quotes (`0x30`), keeping stale mark_price_q64 = $100!
                {
                    let pw_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(eq_pw_m)).unwrap().data,
                    );
                    pw_mut.last_lazer_ts_us = (g38_now_ts as u64) * 1_000_000;
                    pw_mut.index_price_q64 =
                        meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                    pw_mut.mark_price_q64 =
                        meridian_core::AlignedI128::from_i128(100_000_000i128 << 64);
                    pw_mut.open_interest_lots = 20;
                }
                // Maker 1 posts Ask (Sell 5 @ $120) — inside live $160 ±40% band [$96, $224]!
                let n_m1_post = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 0, // Ask
                        is_no: 0,
                        price_bps: tick_120,
                        qty_lots: 5,
                        client_id: 924_001,
                        flags: 0x08, // POST_ONLY
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8d [NEW-P2-4] 0x30 Maker1 Ask @ $120 (live $160 band)",
                    vec![
                        (m1_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m1_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_m1_post],
                );
                // Cancel M1 order? No — wait: M2 Bid @ $160 would cross M1 Ask @ $120! So test Sub-case 1 FIRST!

                // Make `eq_pw_m` oracle STALE (`now_ts - 600s > 300s`), keeping stale `$100` mark vs live `$160`!
                {
                    let pw_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(eq_pw_m)).unwrap().data,
                    );
                    pw_mut.last_lazer_ts_us = ((g38_now_ts - 600) as u64) * 1_000_000;
                }

                // Sub-case 1: Taker 1 tries to buy 5 @ $120 (de-risking BOTH T1 and M1, but DESTROYING M1 equity at live $160!)
                // MUST be REJECTED on SBF with `OracleStaleOrInvalid (6005)`!
                let n_t1_take = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ExecuteHybridTrade,
                    &HybridTradeArgs {
                        side: 1, // Buy
                        is_no: 0,
                        limit_price_bps: tick_120,
                        max_lots: 5,
                        tif: meridian_core::TIF_FILL_OR_KILL,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                exec_err_custom(
                    &mollusk,
                    &g38_store,
                    "Gate3.8d [NEW-P2-4] Stale PROB_WEIGHTED Adverse De-Risk @ $120 MUST reject OracleStaleOrInvalid",
                    vec![
                        (t1_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t1_margin, false, true),
                        (m1_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_t1_take],
                    MeridianError::OracleStaleOrInvalid,
                );

                // Cancel M1's Ask @ $120, refresh oracle briefly to post M2's Bid @ $160, then re-stale oracle!
                let m1_slot_idx = {
                    let sl =
                        bytemuck::from_bytes::<OrderbookSlab>(&g38_store[&to_pk(eq_pw_s)].data);
                    sl.orders
                        .iter()
                        .position(|o| o.client_order_id == 924_001)
                        .expect("M1 order slot must exist") as u16
                };
                let n_m1_cancel = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::CancelOrder,
                    &CancelOrderArgs {
                        order_id: 924_001,
                        order_slot_idx: m1_slot_idx,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8d [NEW-P2-4] 0x10 Cancel Maker1 Ask",
                    vec![
                        (m1_owner, true, false),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m1_margin, false, true),
                    ],
                    &ix_buf[..n_m1_cancel],
                );
                {
                    let pw_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(eq_pw_m)).unwrap().data,
                    );
                    pw_mut.last_lazer_ts_us = (g38_now_ts as u64) * 1_000_000;
                }
                let n_m2_post = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 1, // Bid
                        is_no: 0,
                        price_bps: tick_160,
                        qty_lots: 5,
                        client_id: 924_002,
                        flags: 0x08, // POST_ONLY
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8d [NEW-P2-4] 0x30 Maker2 Bid @ live $160",
                    vec![
                        (m2_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m2_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_m2_post],
                );
                // Re-stale `eq_pw_m` oracle (`now_ts - 600s > 300s`), keeping stale `$100` mark vs live `$160`!
                {
                    let pw_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(eq_pw_m)).unwrap().data,
                    );
                    pw_mut.last_lazer_ts_us = ((g38_now_ts - 600) as u64) * 1_000_000;
                }

                // Sub-case 2: Taker 2 sells 5 @ exact live $160 against Maker 2's Bid @ $160!
                // Truly equity-preserving pure de-risk at live $160 MUST SUCCEED even on stale oracle!
                let n_t2_take = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ExecuteHybridTrade,
                    &HybridTradeArgs {
                        side: 0, // Sell
                        is_no: 0,
                        limit_price_bps: tick_160,
                        max_lots: 5,
                        tif: meridian_core::TIF_FILL_OR_KILL,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let cu_p24_derisk = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8d [NEW-P2-4] Stale PROB_WEIGHTED Pure Equity-Preserving De-Risk @ live $160",
                    vec![
                        (t2_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t2_margin, false, true),
                        (m2_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_t2_take],
                );
                assert!(cu_p24_derisk < 200_000);
                let t2_post =
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(t2_margin)].data);
                let m2_post =
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(m2_margin)].data);
                assert_eq!(t2_post.perp_positions[0].base_lots, 5);
                assert_eq!(m2_post.perp_positions[0].base_lots, -5);
                assert_eq!(
                    t2_post.perp_positions[0].cached_mark_price_q64.to_i128() >> 64,
                    160_000_000
                );
                assert_eq!(
                    m2_post.perp_positions[0].cached_mark_price_q64.to_i128() >> 64,
                    160_000_000
                );
                assert_eq!(
                    t2_post.usdc_balance_micro, 20_000_000_000,
                    "0 bps OI-reducing close fee + exact $160 entry = $0 cash change!"
                );
                assert_eq!(m2_post.usdc_balance_micro, 20_000_000_000);
            }

            // `[G3.8e]` Real Mollusk SBF regression (`[G3.8d-AUDIT-P0-1]` + `[G3.8d-AUDIT-P1-1]`):
            // 1. `0x30`, `0x40` (fresh taker vs reducing maker), and `0x41` DFBA on `PROB_WEIGHTED` Perp (#85)
            //    omitting linked Binary event `evt80_m` ALL reject `Custom(6030)` (`MissingMarketState`) on SBF!
            // 2. Resting `OraclePegged` ASK (`offset = 0`) placed at 50% (`$100`) immediately reprices to live
            //    `$160` when `evt80_m` moves to 80% prior to `0x02` (`mark_price_q64` still stale `$100`):
            //    - `0x40` Buy @ `$150` gets `0` fills (cannot be sniped at `$100`!)
            //    - `0x30` PostOnly Bid @ `$155` succeeds; PostOnly Bid @ `$160` rejects `PostOnlyWouldCross`!
            //    - `0x40` Buy @ `$160` fills cleanly at exact live `$160`!
            {
                let base_tick_e =
                    bytemuck::from_bytes::<OrderbookSlab>(&g38_store[&to_pk(eq_pw_s)].data)
                        .header
                        .base_global_tick;
                let tick_e = |usd: i64| -> u16 { (usd - base_tick_e) as u16 };

                let m_e_owner = [0x95u8; 32]; // Reducing maker: LONG +10 @ $100
                let t_e_owner = [0x96u8; 32]; // Fresh taker: ZERO prior position on #85
                let s_e_owner = [0x97u8; 32]; // Fresh seller: ZERO prior position on #85
                let mut margins_e = [[0u8; 32]; 3];
                for (k, ow) in [m_e_owner, t_e_owner, s_e_owner].iter().enumerate() {
                    let (mpk, mbump) =
                        derive_pda(&[meridian_core::SEED_MARGIN, ow, &0u16.to_le_bytes()], &ID)
                            .unwrap();
                    margins_e[k] = mpk;
                    g38_store.insert(
                        to_pk(*ow),
                        Account {
                            lamports: 10_000_000,
                            data: vec![],
                            owner: sys_id,
                            executable: false,
                            rent_epoch: 0,
                        },
                    );
                    g38_store.insert(to_pk(mpk), make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000));
                    let ma: &mut MarginAccount =
                        bytemuck::from_bytes_mut(&mut g38_store.get_mut(&to_pk(mpk)).unwrap().data);
                    ma.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
                    ma.owner = *ow;
                    ma.bump = mbump;
                    ma.set_margin_key_prefix(u64::from_le_bytes(mpk[0..8].try_into().unwrap()));
                    ma.usdc_balance_micro = 50_000_000_000; // $50,000
                    if k == 0 {
                        let sl = ma.find_or_alloc_perp_slot(85, 0).unwrap();
                        ma.perp_positions[sl].base_lots = 10;
                        ma.perp_positions[sl].quote_entry_micro_usdc = -1_000_000_000;
                    }
                    ma.sync_active_masks();
                }
                let [m_e_margin, t_e_margin, s_e_margin] = margins_e;

                // Fresh oracle timestamps, initial 50% event probability ($100 mark)
                {
                    let ev_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(evt80_m)).unwrap().data,
                    );
                    ev_mut.mark_price_q64 = meridian_core::AlignedI128::from_i128(
                        (meridian_math::ONE_Q64 * 5_000) / 10_000,
                    );
                    let pw_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(eq_pw_m)).unwrap().data,
                    );
                    pw_mut.last_lazer_ts_us = (g38_now_ts as u64) * 1_000_000;
                    pw_mut.index_price_q64 =
                        meridian_core::AlignedI128::from_i128(200_000_000i128 << 64);
                    pw_mut.mark_price_q64 =
                        meridian_core::AlignedI128::from_i128(100_000_000i128 << 64);
                    pw_mut.open_interest_lots = 20;
                }

                // 1) SBF `0x30` on PROB_WEIGHTED Perp omitting `evt80_m` -> MUST reject `Custom(6030)` (`MissingMarketState`)!
                let n_30_omit = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 1,
                        is_no: 0,
                        price_bps: tick_e(95),
                        qty_lots: 2,
                        client_id: 385_001,
                        flags: meridian_core::ORDER_FLAG_POST_ONLY,
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                exec_err_custom(
                    &mollusk,
                    &g38_store,
                    "Gate3.8e [P0-1] SBF 0x30 PROB_WEIGHTED omitting M_ev MUST reject MissingMarketState",
                    vec![
                        (t_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t_e_margin, false, true),
                    ],
                    &ix_buf[..n_30_omit],
                    MeridianError::MissingMarketState,
                );

                // Maker rests OraclePegged ASK (`offset = 0`, 5 lots) at 50% ($100) WITH `evt80_m`
                let n_peg_post = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 0, // Ask
                        is_no: 0,
                        price_bps: 0,
                        qty_lots: 5,
                        client_id: 385_002,
                        flags: meridian_core::ORDER_FLAG_POST_ONLY
                            | meridian_core::ORDER_FLAG_ORACLE_PEGGED,
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8e [P1-1] SBF 0x30 Place OraclePegged Ask on PROB_WEIGHTED Perp",
                    vec![
                        (m_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_peg_post],
                );

                // Jump linked Binary event #80 to 80% BEFORE `0x02` updates `eq_pw_m.mark_price_q64` (still stale `$100`!)
                // -> Live mark = `$200 * 0.80 = $160`!
                {
                    let ev_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(evt80_m)).unwrap().data,
                    );
                    ev_mut.mark_price_q64 = meridian_core::AlignedI128::from_i128(
                        (meridian_math::ONE_Q64 * 8_000) / 10_000,
                    );
                }

                // 2) SBF `0x40` fresh taker vs reducing maker omitting `evt80_m` -> MUST reject `Custom(6030)`!
                let n_40_buy150 = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ExecuteHybridTrade,
                    &HybridTradeArgs {
                        side: 1, // Buy
                        is_no: 0,
                        limit_price_bps: tick_e(150),
                        max_lots: 5,
                        tif: meridian_core::TIF_IMMEDIATE_OR_CANCEL,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                exec_err_custom(
                    &mollusk,
                    &g38_store,
                    "Gate3.8e [P0-1] SBF 0x40 PROB_WEIGHTED omitting M_ev MUST reject MissingMarketState",
                    vec![
                        (t_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t_e_margin, false, true),
                        (m_e_margin, false, true),
                    ],
                    &ix_buf[..n_40_buy150],
                    MeridianError::MissingMarketState,
                );

                // 3) SBF `0x41` DFBA omitting `evt80_m` -> MUST reject `Custom(6030)`!
                let hdr_e = meridian_core::BatchUpdateHeader {
                    n_cancels: 0,
                    n_posts: 0,
                    n_takes: 2,
                };
                let tb_e = HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_e(170),
                    max_lots: 2,
                    tif: meridian_core::TIF_IMMEDIATE_OR_CANCEL,
                };
                let ts_e = HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: tick_e(120),
                    max_lots: 2,
                    tif: (1u8 << 4) | meridian_core::TIF_IMMEDIATE_OR_CANCEL,
                };
                let mut ix41_e = Vec::new();
                ix41_e.push(meridian_core::InstructionOpcode::BatchUpdateMarket as u8);
                ix41_e.extend_from_slice(unsafe {
                    core::slice::from_raw_parts(
                        (&hdr_e as *const meridian_core::BatchUpdateHeader) as *const u8,
                        core::mem::size_of::<meridian_core::BatchUpdateHeader>(),
                    )
                });
                ix41_e.extend_from_slice(unsafe {
                    core::slice::from_raw_parts(
                        (&tb_e as *const HybridTradeArgs) as *const u8,
                        core::mem::size_of::<HybridTradeArgs>(),
                    )
                });
                ix41_e.extend_from_slice(unsafe {
                    core::slice::from_raw_parts(
                        (&ts_e as *const HybridTradeArgs) as *const u8,
                        core::mem::size_of::<HybridTradeArgs>(),
                    )
                });
                exec_err_custom(
                    &mollusk,
                    &g38_store,
                    "Gate3.8e [P0-1] SBF 0x41 DFBA PROB_WEIGHTED omitting M_ev MUST reject MissingMarketState",
                    vec![
                        (t_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t_e_margin, false, true),
                        (s_e_margin, false, true),
                        (s_e_owner, true, false),
                    ],
                    &ix41_e,
                    MeridianError::MissingMarketState,
                );

                // 4) SBF `0x40` Buy @ `$150` WITH `evt80_m` -> `0` fills (pegged Ask repriced to live `$160`, cannot snipe `$100`!)
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8e [P1-1] SBF 0x40 Buy @ $150 gets 0 fills vs live-$160 OraclePegged Ask",
                    vec![
                        (t_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t_e_margin, false, true),
                        (m_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_40_buy150],
                );
                assert_eq!(
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(t_e_margin)].data)
                        .perp_positions[0]
                        .base_lots,
                    0,
                    "[G3.8d-AUDIT-P1-1] SBF 0x40 Buy @ $150 MUST NOT snipe live-$160 OraclePegged Ask!"
                );

                // 5) SBF `0x30` PostOnly Bid @ `$155` succeeds; PostOnly Bid @ `$160` rejects `PostOnlyWouldCross`!
                let n_bid155 = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 1,
                        is_no: 0,
                        price_bps: tick_e(155),
                        qty_lots: 1,
                        client_id: 385_003,
                        flags: meridian_core::ORDER_FLAG_POST_ONLY,
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8e [P1-1] SBF 0x30 PostOnly Bid @ $155 succeeds below live-$160 Pegged Ask",
                    vec![
                        (t_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_bid155],
                );
                let n_bid160 = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 1,
                        is_no: 0,
                        price_bps: tick_e(160),
                        qty_lots: 1,
                        client_id: 385_004,
                        flags: meridian_core::ORDER_FLAG_POST_ONLY,
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                exec_err_custom(
                    &mollusk,
                    &g38_store,
                    "Gate3.8e [P1-1] SBF 0x30 PostOnly Bid @ $160 MUST reject PostOnlyWouldCross",
                    vec![
                        (t_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_bid160],
                    MeridianError::PostOnlyWouldCross,
                );

                // 6) SBF `0x40` Buy @ `$160` fills all 5 pegged lots at exact live `$160`!
                let n_40_buy160 = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ExecuteHybridTrade,
                    &HybridTradeArgs {
                        side: 1, // Buy
                        is_no: 0,
                        limit_price_bps: tick_e(160),
                        max_lots: 5,
                        tif: meridian_core::TIF_IMMEDIATE_OR_CANCEL,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let cu_e_fill = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8e [P1-1] SBF 0x40 Buy @ $160 fills OraclePegged Ask at exact live $160",
                    vec![
                        (t_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (t_e_margin, false, true),
                        (m_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_40_buy160],
                );
                assert!(cu_e_fill < 200_000);
                let te_post =
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(t_e_margin)].data);
                let me_post =
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(m_e_margin)].data);
                assert_eq!(te_post.perp_positions[0].base_lots, 5);
                assert_eq!(
                    te_post.perp_positions[0].quote_entry_micro_usdc,
                    -5 * 160_000_000,
                    "[G3.8d-AUDIT-P1-1] SBF 0x40 MUST fill OraclePegged Ask at exact live $160!"
                );
                assert_eq!(me_post.perp_positions[0].base_lots, 5);

                // 7) `[G3.8e-REV-1]` Real SBF `0x11 CancelUpToTick` + `0x12 ReduceOrderQty` RPI Anti-Dust Floor:
                // Maker places a 2-lot `RPI | OraclePegged` Ask at live `$160` (`evt80_m` still 80%, stale `$100` mark):
                let n_rpi_peg = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::PlaceMakerOrder,
                    &PlaceMakerArgs {
                        side: 0,
                        is_no: 0,
                        price_bps: 0,
                        qty_lots: 2,
                        client_id: 385_005,
                        flags: meridian_core::ORDER_FLAG_POST_ONLY
                            | meridian_core::ORDER_FLAG_ORACLE_PEGGED
                            | meridian_core::ORDER_FLAG_RPI,
                        peg_or_ttl: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8e [REV-1] SBF 0x30 Place RPI OraclePegged Ask on PROB_WEIGHTED Perp",
                    vec![
                        (m_e_owner, true, false),
                        (global_raw, false, true),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_rpi_peg],
                );
                let rpi_slot_idx: u16 = {
                    let sl =
                        bytemuck::from_bytes::<OrderbookSlab>(&g38_store[&to_pk(eq_pw_s)].data);
                    let mut found = u16::MAX;
                    for (i, ord) in sl
                        .orders
                        .iter()
                        .take(sl.header.bump_alloc_watermark as usize)
                        .enumerate()
                    {
                        if ord.client_order_id == 385_005
                            && (ord.flags & meridian_core::ORDER_FLAG_ACTIVE) != 0
                        {
                            found = i as u16;
                            break;
                        }
                    }
                    assert_ne!(found, u16::MAX, "RPI pegged order slot must be active");
                    found
                };

                // SBF `0x11 CancelUpToTick` @ `$150` passing `evt80_m` MUST NOT cancel live-$160 pegged Ask!
                let n_11_150 = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::CancelUpToTick,
                    &meridian_core::CancelUpToArgs {
                        is_bid: 0,
                        limit_tick_bps: tick_e(150),
                        max_cancels: 8,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8e [REV-1] SBF 0x11 CancelUpToTick @ $150 keeps live-$160 Pegged Ask",
                    vec![
                        (m_e_owner, true, false),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_11_150],
                );
                assert_eq!(
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(m_e_margin)].data)
                        .open_order_count,
                    1,
                    "[G3.8e-REV-1] SBF 0x11 @ $150 MUST NOT cancel live-$160 OraclePegged Ask!"
                );

                // Drop `evt80_m` to 1% (`$2` live mark, stale `mark_price_q64` still `$100`):
                {
                    let ev_mut: &mut MarketState = bytemuck::from_bytes_mut(
                        &mut g38_store.get_mut(&to_pk(evt80_m)).unwrap().data,
                    );
                    ev_mut.mark_price_q64 = meridian_core::AlignedI128::from_i128(
                        (meridian_math::ONE_Q64 * 100) / 10_000,
                    );
                }
                let n_12_reduce1 = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ReduceOrderQty,
                    &meridian_core::ReduceOrderArgs {
                        order_slot_idx: rpi_slot_idx,
                        new_qty_lots: 1,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                exec_err_custom(
                    &mollusk,
                    &g38_store,
                    "Gate3.8e [REV-1] SBF 0x12 RPI pegged partial reduce omitting M_ev rejects MissingMarketState",
                    vec![
                        (m_e_owner, true, false),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m_e_margin, false, true),
                    ],
                    &ix_buf[..n_12_reduce1],
                    MeridianError::MissingMarketState,
                );
                exec_err_custom(
                    &mollusk,
                    &g38_store,
                    "Gate3.8e [REV-1] SBF 0x12 RPI pegged partial reduce to $2 dust rejects InvalidLeverageParameters",
                    vec![
                        (m_e_owner, true, false),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m_e_margin, false, true),
                        (evt80_m, false, false),
                    ],
                    &ix_buf[..n_12_reduce1],
                    MeridianError::InvalidLeverageParameters,
                );
                // Full cancel (`new_qty_lots = 0`) STILL succeeds even with 4 accounts!
                let n_12_cancel = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ReduceOrderQty,
                    &meridian_core::ReduceOrderArgs {
                        order_slot_idx: rpi_slot_idx,
                        new_qty_lots: 0,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let _ = exec_ok(
                    &mollusk,
                    &mut g38_store,
                    "Gate3.8e [REV-1] SBF 0x12 full cancel (new_qty=0) succeeds with 4 accounts",
                    vec![
                        (m_e_owner, true, false),
                        (eq_pw_m, false, true),
                        (eq_pw_s, false, true),
                        (m_e_margin, false, true),
                    ],
                    &ix_buf[..n_12_cancel],
                );
                assert_eq!(
                    bytemuck::from_bytes::<MarginAccount>(&g38_store[&to_pk(m_e_margin)].data)
                        .open_order_count,
                    0
                );
            }

            println!("  [GATE 3.8a+c+d+e SBF] All 5 Super-Weapons + Gate 3.8c/d/e Mollusk SBF regressions PASSED!");
        }
    }

    // =========================================================================
    // GATE 5 REAL MOLLUSK SBF SUITE + 0x46 & 0x47 BENCHMARKS (24 OPCODES!)
    // =========================================================================
    {
        use meridian_core::payloads::{
            AtomicPairFlowArgs, ManageMicroSlabArgs, MarketEquationInitExt, MicroSlabInitExt,
            MICRO_ACTION_CHECKPOINT, MICRO_ACTION_CLAIM_CREATOR_FEES,
            MICRO_ACTION_SETTLE_ISOLATED_PNL, MICRO_ACTION_TOPUP_BOND,
            PAIR_MODE_BILATERAL_FLOW_CROSS, PAIR_MODE_PROPORTIONAL_FLOW,
        };
        use meridian_core::state::MICRO_FLAG_ISOLATED;
        use meridian_math::EQ_OP_FUNDING_RATE_EMA;

        let mut g5_store = store.clone();
        let g5_now_ts = mollusk.sysvars.clock.unix_timestamp;
        let orig_clock_ts = g5_now_ts;

        // Fresh Gate 5 participants: maker, taker, undercollateralized_rfq, micro_creator, micro_taker, micro_liq
        let g5_maker = [0x51u8; 32];
        let g5_taker = [0x52u8; 32];
        let g5_weak = [0x53u8; 32];
        let g5_creator = [0x54u8; 32];
        let g5_mtaker = [0x55u8; 32];
        let g5_mliq = [0x56u8; 32];

        let mut g5_margins = [[0u8; 32]; 6];
        let g5_init_usdc: [i64; 6] = [
            200_000_000_000, // maker: $200k
            200_000_000_000, // taker: $200k
            10_000_000,      // weak: $10 (for F-P0-1 Mode 2 strict IM rejection)
            50_000_000_000,  // creator: $50k (non-admin micro-slab creator)
            50_000_000_000,  // micro_taker: $50k
            50_000_000_000,  // micro_liq: $50k (empty -> eligible pre-grad micro liquidator)
        ];
        for (i, ow) in [g5_maker, g5_taker, g5_weak, g5_creator, g5_mtaker, g5_mliq]
            .iter()
            .enumerate()
        {
            g5_store.insert(
                to_pk(*ow),
                Account {
                    lamports: 20_000_000,
                    data: vec![],
                    owner: sys_id,
                    executable: false,
                    rent_epoch: 0,
                },
            );
            let (mpk, mbump) =
                derive_pda(&[meridian_core::SEED_MARGIN, ow, &0u16.to_le_bytes()], &ID).unwrap();
            g5_margins[i] = mpk;
            g5_store.insert(to_pk(mpk), make_prog_acct(MARGIN_ACCOUNT_SIZE, 15_000_000));
            let ma: &mut MarginAccount =
                bytemuck::from_bytes_mut(&mut g5_store.get_mut(&to_pk(mpk)).unwrap().data);
            ma.discriminator = meridian_core::DISC_MARGIN_ACCOUNT;
            ma.owner = *ow;
            ma.bump = mbump;
            ma.set_margin_key_prefix(u64::from_le_bytes(mpk[0..8].try_into().unwrap()));
            ma.usdc_balance_micro = g5_init_usdc[i];
        }
        let [g5_maker_m, g5_taker_m, g5_weak_m, g5_creator_m, g5_mtaker_m, g5_mliq_m] = g5_margins;

        // Top up InsuranceVault SPL balance to cover added Gate 5 margin balances
        {
            let ins_acc = g5_store.get_mut(&to_pk(ins_vault_raw)).unwrap();
            let cur = u64::from_le_bytes(ins_acc.data[64..72].try_into().unwrap());
            let add: u64 = g5_init_usdc.iter().map(|&v| v as u64).sum();
            ins_acc.data[64..72].copy_from_slice(&(cur + add).to_le_bytes());
        }

        let alloc_g5_mkt = |st: &mut BTreeMap<SbfPubkey, Account>, id: u16| {
            let (m_raw, mb) =
                derive_pda(&[meridian_core::SEED_MARKET_STATE, &id.to_le_bytes()], &ID).unwrap();
            let (s_raw, sb) =
                derive_pda(&[meridian_core::SEED_SLAB, &id.to_le_bytes()], &ID).unwrap();
            let (v_raw, vb) =
                derive_pda(&[meridian_core::SEED_MARKET_VAULT, &id.to_le_bytes()], &ID).unwrap();
            st.insert(to_pk(m_raw), make_prog_acct(MARKET_STATE_SIZE, 10_000_000));
            st.insert(
                to_pk(s_raw),
                make_prog_acct(ORDERBOOK_SLAB_SIZE, 950_000_000),
            );
            st.insert(
                to_pk(v_raw),
                make_spl_token_acct(usdc_mint_raw, global_raw, 0),
            );
            (m_raw, mb, s_raw, sb, v_raw, vb)
        };

        // 1. Init core Perp #90 ($100 mark) and core Binary #91 (50%, L=3000)
        let (p90_m, p90_mb, p90_s, p90_sb, p90_v, p90_vb) = alloc_g5_mkt(&mut g5_store, 90);
        let n_p90 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 90,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: p90_mb,
                vault_bump: p90_vb,
                slab_bump: p90_sb,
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
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 0x01 Init Core Perp #90",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (p90_m, false, true),
                (p90_s, false, true),
                (p90_v, false, true),
            ],
            &ix_buf[..n_p90],
        );

        let (b91_m, b91_mb, b91_s, b91_sb, b91_v, b91_vb) = alloc_g5_mkt(&mut g5_store, 91);
        let n_b91 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 91,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: b91_mb,
                vault_bump: b91_vb,
                slab_bump: b91_sb,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 0,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: g5_now_ts + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 3_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x91u8; 32],
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 0x01 Init Core Binary #91",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (b91_m, false, true),
                (b91_s, false, true),
                (b91_v, false, true),
                (admin_usdc_raw, false, true),
                (ins_vault_raw, false, true),
                (SPL_TOKEN_PROGRAM_ID, false, false),
            ],
            &ix_buf[..n_b91],
        );

        // 2. INVENTION #6A — SBF `0x46 AtomicPairFlow` (Mode 1 + Mode 2 + F-P0-1 + F-P1-1!)
        let p90_base_tick = bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(p90_s)].data)
            .header
            .base_global_tick;
        let tick_90_100 = (100i64 - p90_base_tick) as u16;
        let n_m30 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0, // Ask
                is_no: 0,
                price_bps: tick_90_100,
                qty_lots: 30,
                client_id: 506_001,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 0x30 Place Maker Ask on Perp #90",
            vec![
                (g5_maker, true, false),
                (global_raw, false, true),
                (p90_m, false, true),
                (p90_s, false, true),
                (g5_maker_m, false, true),
            ],
            &ix_buf[..n_m30],
        );

        // Mode 1: ProportionalFlow Buy 10 Perp #90 + Buy 10 YES Binary #91
        let n_46_m1 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::AtomicPairFlow,
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_PROPORTIONAL_FLOW,
                flags: 0,
                side_a: 1,
                is_no_a: 0,
                limit_price_a_bps: tick_90_100 + 2,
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
        let cu_46_m1 = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [0x46] AtomicPairFlow Mode 1 (Perp CLOB + Binary pm-AMM)",
            vec![
                (g5_taker, true, false),
                (global_raw, false, true),
                (p90_m, false, true),
                (p90_s, false, true),
                (b91_m, false, true),
                (b91_s, false, true),
                (g5_taker_m, false, true),
                (g5_maker_m, false, true),
            ],
            &ix_buf[..n_46_m1],
        );
        assert!(
            cu_46_m1 < 200_000,
            "0x46 Mode 1 CU {cu_46_m1} must be < 200,000"
        );

        // Mode 2 (`F-P0-1`): Undercollateralized bilateral cross MUST reject `InsufficientMargin`!
        let n_46_m2_bad = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::AtomicPairFlow,
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
                flags: 0,
                side_a: 1,
                is_no_a: 0,
                limit_price_a_bps: tick_90_100,
                side_b: 1,
                is_no_b: 0,
                limit_price_b_bps: 5_000,
                ratio_a: 1,
                ratio_b: 1,
                min_bundles: 50,
                max_bundles: 50,
                max_net_debit_per_bundle_micro: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &g5_store,
            "Gate5 [F-P0-1] 0x46 Mode 2 undercollateralized taker MUST reject InsufficientMargin",
            vec![
                (g5_weak, true, false),
                (global_raw, false, true),
                (p90_m, false, true),
                (p90_s, false, true),
                (b91_m, false, true),
                (b91_s, false, true),
                (g5_weak_m, false, true),
                (g5_maker_m, false, true),
                (g5_maker, true, false),
            ],
            &ix_buf[..n_46_m2_bad],
            MeridianError::InsufficientMargin,
        );

        // Mode 2 (`F-P1-1`): Healthy co-signed cross succeeds & leaves VWAP accumulators untouched!
        let p90_vwap_before =
            bytemuck::from_bytes::<MarketState>(&g5_store[&to_pk(p90_m)].data).vwap_num_300s;
        let n_46_m2 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::AtomicPairFlow,
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
                flags: 0,
                side_a: 1,
                is_no_a: 0,
                limit_price_a_bps: tick_90_100,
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
        let cu_46_m2 = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [0x46] AtomicPairFlow Mode 2 (BilateralFlowCross)",
            vec![
                (g5_taker, true, false),
                (global_raw, false, true),
                (p90_m, false, true),
                (p90_s, false, true),
                (b91_m, false, true),
                (b91_s, false, true),
                (g5_taker_m, false, true),
                (g5_maker_m, false, true),
                (g5_maker, true, false),
            ],
            &ix_buf[..n_46_m2],
        );
        assert_eq!(
            bytemuck::from_bytes::<MarketState>(&g5_store[&to_pk(p90_m)].data).vwap_num_300s,
            p90_vwap_before,
            "[F-P1-1] Mode 2 bilateral cross MUST NOT write Perp VWAP accumulators!"
        );
        let cu_46_worst = cu_46_m1.max(cu_46_m2);
        assert!(cu_46_worst < 200_000);
        cu_log.push((0x46, "AtomicPairFlow", cu_46_worst));

        // 3. INVENTION #6B — SBF `EQ_OP_FUNDING_RATE_EMA = 5` (0x01 105B + 0x02 source MarketState-only)
        {
            let m90: &mut MarketState =
                bytemuck::from_bytes_mut(&mut g5_store.get_mut(&to_pk(p90_m)).unwrap().data);
            m90.d_eff_micro_usdc = 100_000_000_000;
            m90.d_raw_last_micro_usdc = 75_000_000_000;
            m90.last_lazer_ts_us = (g5_now_ts as u64) * 1_000_000;
        }
        let (f92_m, f92_mb, f92_s, f92_sb, f92_v, f92_vb) = alloc_g5_mkt(&mut g5_store, 92);
        let n_f92 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 92,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 1,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: f92_mb,
                vault_bump: f92_vb,
                slab_bump: f92_sb,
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
        let f92_ext = MarketEquationInitExt {
            feed_b_id: 100,
            eq_op: EQ_OP_FUNDING_RATE_EMA,
            linked_event_mkt_id: 90,
            scale_exp: 0,
        };
        unsafe {
            core::ptr::copy_nonoverlapping(
                &f92_ext as *const _ as *const u8,
                ix_buf[n_f92..].as_mut_ptr(),
                core::mem::size_of::<MarketEquationInitExt>(),
            );
        }
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#6B] 0x01 Init EQ_OP_FUNDING_RATE_EMA #92 (105B)",
            vec![
                (admin_raw, true, true),
                (global_raw, false, true),
                (f92_m, false, true),
                (f92_s, false, true),
                (f92_v, false, true),
                (p90_m, false, false),
                (p90_s, false, true),
            ],
            &ix_buf[..105],
        );
        assert!(
            bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(p90_s)].data)
                .header
                .has_funding_child()
                && bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(p90_s)].data)
                    .header
                    .funding_child_market_id()
                    == 92,
            "[#6B] Source perp slab must record funding child claim!"
        );

        // SBF 0x02 on #92 with ONLY source MarketState (NO source slab!)
        mollusk.sysvars.clock.unix_timestamp = g5_now_ts + 10;
        let lz_f92 = build_lazer_message(((g5_now_ts + 10) as u64) * 1_000_000, 6, 100_000_000, 10);
        put_ix_sysvar(&mut g5_store, &[lazer_signer], &[[0x92u8; 64]], &lz_f92);
        let n_02_f92 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::SyncPythLazerAndJito,
            &SyncLazerArgs {
                feed_count: 1,
                ed25519_ix_idx: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_02_f92 = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#6B] 0x02 Sync EQ_OP_FUNDING_RATE_EMA #92 (source MarketState-only)",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (f92_m, false, true),
                (f92_s, false, true),
                (p90_m, false, false),
            ],
            &ix_buf[..n_02_f92],
        );
        assert!(cu_02_f92 < 200_000);
        assert_eq!(
            bytemuck::from_bytes::<MarketState>(&g5_store[&to_pk(f92_m)].data)
                .funding_source_d_gate_micro(),
            75_000_000_000,
            "[#6B] 0x02 MUST cache d_gate = min($100k, $75k) = $75k in index_price_q64!"
        );

        // 4. INVENTION #7 — Permissionless $500-Bond Isolated Micro-Slab (`0x01` 113B + `0x47` + micro `0x20`)
        let micro_id: u16 = 0x8010;
        let (m7_m, m7_mb, m7_s, m7_sb, m7_v, m7_vb) = alloc_g5_mkt(&mut g5_store, micro_id);
        let n_m7 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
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
                pyth_lazer_feed_id: 99, // Must be non-zero and != global.sol_lazer_feed_id (6)
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 100,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 0, // Micro-slabs must start with d_eff == 0!
                resolution_spec_hash: [0u8; 32],
            },
            &mut ix_buf,
        )
        .unwrap();
        let m7_ext = MicroSlabInitExt {
            bond_micro_usdc: 500_000_000,
            creator_subaccount_id: 0,
            _pad: [0; 6],
        };
        unsafe {
            core::ptr::copy_nonoverlapping(
                &m7_ext as *const _ as *const u8,
                ix_buf[n_m7..].as_mut_ptr(),
                core::mem::size_of::<MicroSlabInitExt>(),
            );
        }
        assert_eq!(n_m7 + core::mem::size_of::<MicroSlabInitExt>(), 113);
        let cu_01_micro = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#7] 0x01 Permissionless $500-Bond Isolated Micro-Slab (113B)",
            vec![
                (g5_creator, true, true), // Non-admin permissionless creator!
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (m7_v, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..113],
        );
        assert!(cu_01_micro < 200_000);
        assert_eq!(
            bytemuck::from_bytes::<MarketState>(&g5_store[&to_pk(m7_m)].data)._pad_dcr,
            MICRO_FLAG_ISOLATED as u16
        );
        assert_eq!(
            bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(m7_s)].data)
                .header
                .micro_bond_micro_usdc(),
            500_000_000
        );

        // `0x46` MUST reject any pre-graduation micro-slab leg!
        let n_46_micro_rej = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::AtomicPairFlow,
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_PROPORTIONAL_FLOW,
                flags: 0,
                side_a: 1,
                is_no_a: 0,
                limit_price_a_bps: tick_90_100 + 2,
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
        exec_err_custom(
            &mollusk,
            &g5_store,
            "Gate5 [#6A/#7] 0x46 MUST reject pre-grad isolated micro-slab leg",
            vec![
                (g5_taker, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (b91_m, false, true),
                (b91_s, false, true),
                (g5_taker_m, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..n_46_micro_rej],
            MeridianError::InvalidLeverageParameters,
        );

        // Trade on isolated micro-slab (`0x30` + `0x02` organic depth sync + `0x40`) and verify `X-1` zero core float credit!
        let m7_base_tick = bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(m7_s)].data)
            .header
            .base_global_tick;
        let tick_m7_100 = (100i64 - m7_base_tick) as u16;
        let tick_m7_99 = (99i64 - m7_base_tick) as u16;
        let float_before_micro =
            bytemuck::from_bytes::<GlobalConfig>(&g5_store[&to_pk(global_raw)].data)
                .protocol_usdc_float_cents();
        // Place two-sided resting quotes (200 Ask @ $100, 200 Bid @ $99 = $20k/side) and run 0x02 at dt=60s so d_eff grows organically!
        let n_30_m7 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 0, // Ask
                is_no: 0,
                price_bps: tick_m7_100,
                qty_lots: 200,
                client_id: 707_001,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#7] 0x30 Place Maker Ask on Isolated Micro-Slab",
            vec![
                (g5_creator, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..n_30_m7],
        );
        let n_30_m7_bid = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1, // Bid
                is_no: 0,
                price_bps: tick_m7_99,
                qty_lots: 200,
                client_id: 707_002,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#7] 0x30 Place Maker Bid on Isolated Micro-Slab",
            vec![
                (g5_creator, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..n_30_m7_bid],
        );
        // Run real SBF 0x02 on micro-slab (feed_id=99, dt=60s) to establish real organic d_eff!
        mollusk.sysvars.clock.unix_timestamp = g5_now_ts + 70;
        let lz_m7 = build_lazer_message(((g5_now_ts + 70) as u64) * 1_000_000, 99, 100_000_000, 10);
        put_ix_sysvar(&mut g5_store, &[lazer_signer], &[[0x99u8; 64]], &lz_m7);
        let n_02_m7 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::SyncPythLazerAndJito,
            &SyncLazerArgs {
                feed_count: 1,
                ed25519_ix_idx: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#7] 0x02 Sync Micro-Slab Organic Book Depth",
            vec![
                (admin_raw, true, false),
                (global_raw, false, true),
                (SYSVAR_INSTRUCTIONS_ID, false, false),
                (PYTH_LAZER_STORAGE_ID, false, false),
                (jito_pool_raw, false, false),
                (m7_m, false, true),
                (m7_s, false, true),
            ],
            &ix_buf[..n_02_m7],
        );
        // Re-read base_global_tick after 0x02 recentering!
        let tick_m7_100_post = (100i64
            - bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(m7_s)].data)
                .header
                .base_global_tick) as u16;
        let n_40_m7 = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1, // Buy
                is_no: 0,
                limit_price_bps: tick_m7_100_post + 2,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#7] 0x40 Execute Trade on Isolated Micro-Slab",
            vec![
                (g5_mtaker, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (g5_mtaker_m, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..n_40_m7],
        );
        {
            let m7_dbg = bytemuck::from_bytes::<MarketState>(&g5_store[&to_pk(m7_m)].data);
            let s7_dbg = bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(m7_s)].data);
            let cr_dbg =
                bytemuck::from_bytes::<MarginAccount>(&g5_store[&to_pk(g5_creator_m)].data);
            let mt_dbg = bytemuck::from_bytes::<MarginAccount>(&g5_store[&to_pk(g5_mtaker_m)].data);
            assert_eq!(
                mt_dbg.perp_positions[0].base_lots,
                10,
                "[#7] Micro-slab 0x40 MUST fill all 10 lots! d_eff={} d_raw={} mark={} base_tick={} active_ord={} ask_lots={} bid_lots={} cr_open={} cr_lots={} mt_usdc={}",
                m7_dbg.d_eff_micro_usdc,
                m7_dbg.d_raw_last_micro_usdc,
                m7_dbg.mark_price_q64.to_i128() >> 64,
                s7_dbg.header.base_global_tick,
                s7_dbg.header.active_order_count,
                s7_dbg.header.total_ask_lots,
                s7_dbg.header.total_bid_lots,
                cr_dbg.open_order_count,
                cr_dbg.perp_positions[0].base_lots,
                mt_dbg.usdc_balance_micro,
            );
        }
        assert_eq!(
            bytemuck::from_bytes::<GlobalConfig>(&g5_store[&to_pk(global_raw)].data)
                .protocol_usdc_float_cents(),
            float_before_micro,
            "[X-1] Pre-graduation micro-slab fees MUST credit 0 to protocol_usdc_float_cents!"
        );

        // `H-P1-2`: Micro-bound account (`g5_mtaker_m`) MUST be rejected on core market `#90`!
        let n_40_escape = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_90_100 + 2,
                max_lots: 1,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        exec_err_custom(
            &mollusk,
            &g5_store,
            "Gate5 [H-P1-2] Micro-bound account MUST be rejected from core market 0x40",
            vec![
                (g5_mtaker, true, false),
                (global_raw, false, true),
                (p90_m, false, true),
                (p90_s, false, true),
                (g5_mtaker_m, false, true),
                (g5_maker_m, false, true),
                (m7_m, false, false),
                (b91_m, false, false),
            ],
            &ix_buf[..n_40_escape],
            MeridianError::UnauthorizedCaller,
        );

        // `0x47 ManageMicroSlab`: Action 6 (`TOPUP_BOND`), Action 1 (`CLAIM_CREATOR_FEES`), Action 3 (`CHECKPOINT`)
        let n_47_topup = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageMicroSlab,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_TOPUP_BOND,
                _pad: [0; 7],
                amount_micro_usdc: 100_000_000,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_47_topup = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [0x47] ManageMicroSlab Action 6 (TOPUP_BOND)",
            vec![
                (g5_creator, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..n_47_topup],
        );
        let n_47_claim = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageMicroSlab,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_CLAIM_CREATOR_FEES,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        // Pre-graduation creator fee claim MUST be blocked (`InvalidLeverageParameters`) while live!
        exec_err_custom(
            &mollusk,
            &g5_store,
            "Gate5 [0x47] Pre-grad CLAIM_CREATOR_FEES MUST be blocked",
            vec![
                (g5_creator, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..n_47_claim],
            MeridianError::InvalidLeverageParameters,
        );
        // Post-wind-down + bond-reclaimed clone still benchmarks Action 1 CU cleanly
        let cu_47_claim = {
            use meridian_core::state::{
                set_micro_mode, MICRO_FLAG_BOND_RECLAIMED, MICRO_FLAG_WIND_DOWN,
            };
            let mut claim_store = g5_store.clone();
            let cur_flags =
                bytemuck::from_bytes::<OrderbookSlab>(&claim_store[&to_pk(m7_s)].data)
                    .header
                    .micro_isolation_flags();
            let next_flags = cur_flags | MICRO_FLAG_WIND_DOWN | MICRO_FLAG_BOND_RECLAIMED;
            {
                let mut m_bytes = claim_store[&to_pk(m7_m)].data.clone();
                let mut s_bytes = claim_store[&to_pk(m7_s)].data.clone();
                let m_ref = bytemuck::from_bytes_mut::<MarketState>(&mut m_bytes);
                let s_ref = bytemuck::from_bytes_mut::<OrderbookSlab>(&mut s_bytes);
                set_micro_mode(m_ref, &mut s_ref.header, next_flags);
                claim_store.get_mut(&to_pk(m7_m)).unwrap().data = m_bytes;
                claim_store.get_mut(&to_pk(m7_s)).unwrap().data = s_bytes;
            }
            exec_ok(
                &mollusk,
                &mut claim_store,
                "Gate5 [0x47] ManageMicroSlab Action 1 (CLAIM_CREATOR_FEES post-wind-down)",
                vec![
                    (g5_creator, true, false),
                    (global_raw, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (g5_creator_m, false, true),
                ],
                &ix_buf[..n_47_claim],
            )
        };

        mollusk.sysvars.clock.unix_timestamp = g5_now_ts + 3_620;
        let n_47_ckpt = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageMicroSlab,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_CHECKPOINT,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_47_ckpt = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [0x47] ManageMicroSlab Action 3 (CHECKPOINT)",
            vec![
                (g5_creator, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
            ],
            &ix_buf[..n_47_ckpt],
        );

        // Micro `0x20` Liquidation (NO MLP vault, 6 accounts!) + `0x47` Action 4 (`SETTLE_ISOLATED_PNL`)
        {
            // Drop `g5_mtaker_m` USDC so +10 @ $100 is underwater at mark $80
            let m7_mut: &mut MarketState =
                bytemuck::from_bytes_mut(&mut g5_store.get_mut(&to_pk(m7_m)).unwrap().data);
            m7_mut.mark_price_q64 = meridian_core::AlignedI128::from_i128(80_000_000i128 << 64);
            m7_mut.last_lazer_ts_us = ((g5_now_ts + 3_620) as u64) * 1_000_000;
            let mt_mut: &mut MarginAccount =
                bytemuck::from_bytes_mut(&mut g5_store.get_mut(&to_pk(g5_mtaker_m)).unwrap().data);
            mt_mut.usdc_balance_micro = 240_000_000; // $240 USDC vs -$200 uPnL = $40 equity < 10% MM ($80)
        }
        let bond_before_liq = bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(m7_s)].data)
            .header
            .micro_bond_micro_usdc();
        let n_20_micro = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::LiquidatePartialSpan,
            &LiquidateArgs {
                target_group: 2,
                max_lots: 10,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_20_micro = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [#7] 0x20 Micro-Slab Liquidation (6 accounts, NO MLP vault!)",
            vec![
                (g5_mliq, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (g5_mtaker_m, false, true),
                (g5_mliq_m, false, true),
            ],
            &ix_buf[..n_20_micro],
        );
        assert!(cu_20_micro < 200_000);
        let bond_after_liq = bytemuck::from_bytes::<OrderbookSlab>(&g5_store[&to_pk(m7_s)].data)
            .header
            .micro_bond_micro_usdc();
        assert!(
            bond_after_liq > bond_before_liq,
            "[#7] Micro 0x20 must route half of liquidation fee to slab[6] creator bond!"
        );

        // Give creator positive escrow (realized PnL from closing at $80) and settle via `0x47` Action 4
        {
            let cr_mut: &mut MarginAccount =
                bytemuck::from_bytes_mut(&mut g5_store.get_mut(&to_pk(g5_creator_m)).unwrap().data);
            cr_mut.perp_positions[0].realized_pnl_micro = 50_000_000;
            cr_mut.sync_active_masks();
        }
        let n_47_settle = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::ManageMicroSlab,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_SETTLE_ISOLATED_PNL,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
            &mut ix_buf,
        )
        .unwrap();
        let cu_47_settle = exec_ok(
            &mollusk,
            &mut g5_store,
            "Gate5 [0x47] ManageMicroSlab Action 4 (SETTLE_ISOLATED_PNL)",
            vec![
                (g5_creator, true, false),
                (global_raw, false, true),
                (m7_m, false, true),
                (m7_s, false, true),
                (g5_creator_m, false, true),
            ],
            &ix_buf[..n_47_settle],
        );
        let cu_47_worst = cu_47_topup
            .max(cu_47_claim)
            .max(cu_47_ckpt)
            .max(cu_47_settle);
        assert!(cu_47_worst < 200_000);
        cu_log.push((0x47, "ManageMicroSlab", cu_47_worst));

        // 5. `[G5-P1-2]` + `[G5-P1-5]` REAL MOLLUSK SBF REGRESSIONS against compiled `meridian_program.so` ELF!
        {
            use meridian_core::payloads::{
                ConvertNegRiskSimplexArgs, SimplexMarketInitExt, MICRO_ACTION_ISO_DELEVERAGE,
            };
            use meridian_core::state::{
                set_micro_mode, MICRO_FLAG_GRADUATED, MICRO_FLAG_WIND_DOWN,
            };

            let mut sbf_g5c = g5_store.clone();
            let base_ts = g5_now_ts + 4_000;
            // Set fresh oracle timestamps at `base_ts`, then advance Clock to `base_ts + 301` (`> 300s` stale)!
            {
                let g_mut: &mut GlobalConfig = bytemuck::from_bytes_mut(
                    &mut sbf_g5c.get_mut(&to_pk(global_raw)).unwrap().data,
                );
                g_mut.last_oracle_sync_ts_s = base_ts;
                g_mut.set_last_sol_sync_ts_s(base_ts);
                let p90_mut: &mut MarketState =
                    bytemuck::from_bytes_mut(&mut sbf_g5c.get_mut(&to_pk(p90_m)).unwrap().data);
                p90_mut.last_lazer_ts_us = (base_ts as u64) * 1_000_000;
                let m7_mut: &mut MarketState =
                    bytemuck::from_bytes_mut(&mut sbf_g5c.get_mut(&to_pk(m7_m)).unwrap().data);
                m7_mut.last_lazer_ts_us = (base_ts as u64) * 1_000_000;
            }
            mollusk.sysvars.clock.unix_timestamp = base_ts + 301;

            // [G5-P1-2a]: `0x01` 113B Micro-Init with active Core Perp (`g5_taker_m` on stale `p90_m`) -> `OracleStaleOrInvalid`!
            let stale_micro_id: u16 = 0x8011;
            let (sm_m, sm_mb, sm_s, sm_sb, sm_v, sm_vb) =
                alloc_g5_mkt(&mut sbf_g5c, stale_micro_id);
            let n_sm = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::InitMarketAndSlab,
                &InitMarketArgs {
                    market_id: stale_micro_id,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 2,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: sm_mb,
                    vault_bump: sm_vb,
                    slab_bump: sm_sb,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 101,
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
            let sm_ext = MicroSlabInitExt {
                bond_micro_usdc: 500_000_000,
                creator_subaccount_id: 0,
                _pad: [0; 6],
            };
            unsafe {
                core::ptr::copy_nonoverlapping(
                    &sm_ext as *const _ as *const u8,
                    ix_buf[n_sm..].as_mut_ptr(),
                    core::mem::size_of::<MicroSlabInitExt>(),
                );
            }
            exec_err_custom(
                &mollusk,
                &sbf_g5c,
                "Gate5c [G5-P1-2] SBF 0x01 Micro-Init MUST reject stale Clock with active Core perp",
                vec![
                    (g5_taker, true, true),
                    (global_raw, false, true),
                    (sm_m, false, true),
                    (sm_s, false, true),
                    (sm_v, false, true),
                    (g5_taker_m, false, true),
                    (p90_m, false, false),
                    (b91_m, false, false),
                ],
                &ix_buf[..113],
                MeridianError::OracleStaleOrInvalid,
            );
            // Also verify SOL-holding flat creator (`g5_weak_m` + 1 SOL) rejects stale SOL oracle on `0x01` Micro-Init!
            {
                let mut sbf_sol = sbf_g5c.clone();
                let w_mut: &mut MarginAccount =
                    bytemuck::from_bytes_mut(&mut sbf_sol.get_mut(&to_pk(g5_weak_m)).unwrap().data);
                w_mut.usdc_balance_micro = 1_000_000_000;
                w_mut.sol_lamports = 1_000_000_000;
                w_mut.active_perp_mask = 0;
                w_mut.active_outcome_mask = 0;
                exec_err_custom(
                    &mollusk,
                    &sbf_sol,
                    "Gate5c [G5-P1-2] SBF 0x01 Micro-Init MUST reject stale SOL oracle when creator holds SOL",
                    vec![
                        (g5_weak, true, true),
                        (global_raw, false, true),
                        (sm_m, false, true),
                        (sm_s, false, true),
                        (sm_v, false, true),
                        (g5_weak_m, false, true),
                    ],
                    &ix_buf[..113],
                    MeridianError::OracleStaleOrInvalid,
                );
            }

            // [G5-P1-2b]: `0x47 Action 6 TOPUP_BOND` under stale Clock (`base_ts + 301`):
            // Re-encode `0x47 Action 6` into `ix_buf` (overwritten by `0x01` above).
            let n_47_topup = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ManageMicroSlab,
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_TOPUP_BOND,
                    _pad: [0; 7],
                    amount_micro_usdc: 100_000_000,
                },
                &mut ix_buf,
            )
            .unwrap();
            // (i) Creator holding active position on `m7_m` (`has_this_mkt = true`) -> `OracleStaleOrInvalid`!
            exec_err_custom(
                &mollusk,
                &sbf_g5c,
                "Gate5c [G5-P1-2] SBF 0x47 Action 6 MUST reject stale m7_m when creator holds m7_m position",
                vec![
                    (g5_creator, true, false),
                    (global_raw, false, true),
                    (m7_m, false, true),
                    (m7_s, false, true),
                    (g5_creator_m, false, true),
                ],
                &ix_buf[..n_47_topup],
                MeridianError::OracleStaleOrInvalid,
            );
            // (ii) Creator holding active position ONLY on stale `extra_markets` (`p90_m`), with fresh `m7_m` -> `OracleStaleOrInvalid`!
            {
                let mut sbf_ex = sbf_g5c.clone();
                {
                    let m7_mut: &mut MarketState =
                        bytemuck::from_bytes_mut(&mut sbf_ex.get_mut(&to_pk(m7_m)).unwrap().data);
                    m7_mut.last_lazer_ts_us = ((base_ts + 301) as u64) * 1_000_000;
                    let cr_mut: &mut MarginAccount = bytemuck::from_bytes_mut(
                        &mut sbf_ex.get_mut(&to_pk(g5_creator_m)).unwrap().data,
                    );
                    cr_mut.perp_positions[0].market_id = 90;
                    cr_mut.perp_positions[0].risk_group_id = 0;
                    cr_mut.perp_positions[0].is_active = 1;
                    cr_mut.perp_positions[0].base_lots = 1;
                    cr_mut.perp_positions[0].quote_entry_micro_usdc = -100_000_000;
                    cr_mut.sync_active_masks();
                }
                exec_err_custom(
                    &mollusk,
                    &sbf_ex,
                    "Gate5c [G5-P1-2] SBF 0x47 Action 6 MUST reject stale extra_markets when creator holds Core perp",
                    vec![
                        (g5_creator, true, false),
                        (global_raw, false, true),
                        (m7_m, false, true),
                        (m7_s, false, true),
                        (g5_creator_m, false, true),
                        (p90_m, false, false),
                    ],
                    &ix_buf[..n_47_topup],
                    MeridianError::OracleStaleOrInvalid,
                );
            }
            // (iii) Flat USDC-only creator (`active_perp_mask == 0`, `sol == 0`, `anomaly == 0`) -> SUCCEEDS even with stale Clock!
            {
                let mut sbf_flat = sbf_g5c.clone();
                {
                    let cr_mut: &mut MarginAccount = bytemuck::from_bytes_mut(
                        &mut sbf_flat.get_mut(&to_pk(g5_creator_m)).unwrap().data,
                    );
                    cr_mut.perp_positions[0] = bytemuck::Zeroable::zeroed();
                    cr_mut.sol_lamports = 0;
                    cr_mut.jitosol_lamports = 0;
                    cr_mut.account_flags = 0;
                    cr_mut.sync_active_masks();
                }
                let _ = exec_ok(
                    &mollusk,
                    &mut sbf_flat,
                    "Gate5c [G5-P1-2] SBF 0x47 Action 6 flat USDC-only creator bypasses stale Clock",
                    vec![
                        (g5_creator, true, false),
                        (global_raw, false, true),
                        (m7_m, false, true),
                        (m7_s, false, true),
                        (g5_creator_m, false, true),
                    ],
                    &ix_buf[..n_47_topup],
                );
            }

            // [G5-P1-2c]: `0x47 Action 5 ISO_DELEVERAGE` under stale Clock (`base_ts + 301`):
            // Setup `g5_mtaker_m` underwater long (+5 @ $100, mark $80, $10 USDC) vs `g5_creator_m` profitable short (-5 @ $100)!
            {
                let mut sbf_adl = sbf_g5c.clone();
                {
                    let m7_mut: &mut MarketState =
                        bytemuck::from_bytes_mut(&mut sbf_adl.get_mut(&to_pk(m7_m)).unwrap().data);
                    m7_mut.mark_price_q64 =
                        meridian_core::AlignedI128::from_i128(80_000_000i128 << 64);
                    m7_mut.open_interest_lots = 5;
                    let u_mut: &mut MarginAccount = bytemuck::from_bytes_mut(
                        &mut sbf_adl.get_mut(&to_pk(g5_mtaker_m)).unwrap().data,
                    );
                    u_mut.usdc_balance_micro = 10_000_000;
                    u_mut.perp_positions[0].is_active = 1;
                    u_mut.perp_positions[0].market_id = micro_id;
                    u_mut.perp_positions[0].risk_group_id = 2;
                    u_mut.perp_positions[0].base_lots = 5;
                    u_mut.perp_positions[0].quote_entry_micro_usdc = -500_000_000;
                    u_mut.perp_positions[0].oi_mult_init_bps = 10_000;
                    u_mut.perp_positions[0].oi_mult_maint_bps = 10_000;
                    u_mut.sync_active_masks();
                    let v_mut: &mut MarginAccount = bytemuck::from_bytes_mut(
                        &mut sbf_adl.get_mut(&to_pk(g5_creator_m)).unwrap().data,
                    );
                    v_mut.perp_positions[0].is_active = 1;
                    v_mut.perp_positions[0].market_id = micro_id;
                    v_mut.perp_positions[0].risk_group_id = 2;
                    v_mut.perp_positions[0].base_lots = -5;
                    v_mut.perp_positions[0].quote_entry_micro_usdc = 500_000_000;
                    v_mut.perp_positions[0].oi_mult_init_bps = 10_000;
                    v_mut.perp_positions[0].oi_mult_maint_bps = 10_000;
                    v_mut.sync_active_masks();
                }
                let n_47_adl = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::ManageMicroSlab,
                    &ManageMicroSlabArgs {
                        action: MICRO_ACTION_ISO_DELEVERAGE,
                        _pad: [0; 7],
                        amount_micro_usdc: 5,
                    },
                    &mut ix_buf,
                )
                .unwrap();
                // (i) Live (`!wind_down`) + stale Clock -> `OracleStaleOrInvalid`!
                exec_err_custom(
                    &mollusk,
                    &sbf_adl,
                    "Gate5c [G5-P1-2] SBF 0x47 Action 5 live MUST reject stale Clock",
                    vec![
                        (g5_mliq, true, false),
                        (global_raw, false, true),
                        (m7_m, false, true),
                        (m7_s, false, true),
                        (g5_mtaker_m, false, true),
                        (g5_creator_m, false, true),
                    ],
                    &ix_buf[..n_47_adl],
                    MeridianError::OracleStaleOrInvalid,
                );
                // (ii) `WIND_DOWN` + stale Clock -> SUCCEEDS so insolvent micro-slabs NEVER brick during oracle outage!
                {
                    let mut m7_acc = sbf_adl.remove(&to_pk(m7_m)).unwrap();
                    let mut s7_acc = sbf_adl.remove(&to_pk(m7_s)).unwrap();
                    let m7_mut: &mut MarketState = bytemuck::from_bytes_mut(&mut m7_acc.data);
                    let s7_mut: &mut OrderbookSlab = bytemuck::from_bytes_mut(&mut s7_acc.data);
                    set_micro_mode(
                        m7_mut,
                        &mut s7_mut.header,
                        MICRO_FLAG_ISOLATED | MICRO_FLAG_WIND_DOWN,
                    );
                    sbf_adl.insert(to_pk(m7_m), m7_acc);
                    sbf_adl.insert(to_pk(m7_s), s7_acc);
                }
                let _ = exec_ok(
                    &mollusk,
                    &mut sbf_adl,
                    "Gate5c [G5-P1-2] SBF 0x47 Action 5 WIND_DOWN MUST bypass stale Clock",
                    vec![
                        (g5_mliq, true, false),
                        (global_raw, false, true),
                        (m7_m, false, true),
                        (m7_s, false, true),
                        (g5_mtaker_m, false, true),
                        (g5_creator_m, false, true),
                    ],
                    &ix_buf[..n_47_adl],
                );
                assert_eq!(
                    bytemuck::from_bytes::<MarketState>(&sbf_adl[&to_pk(m7_m)].data)
                        .open_interest_lots,
                    0
                );
            }

            // [G5-P1-5]: Real SBF `0x45 ConvertNegRiskSimplex` with trailing read-only graduated micro-slab `extra_markets`!
            mollusk.sysvars.clock.unix_timestamp = base_ts;
            let (sx0_m, sx0_mb, sx0_s, sx0_sb, sx0_v, sx0_vb) = alloc_g5_mkt(&mut sbf_g5c, 95);
            let (sx1_m, sx1_mb, sx1_s, sx1_sb, sx1_v, sx1_vb) = alloc_g5_mkt(&mut sbf_g5c, 96);
            for (idx, id, m_pk, mb, s_pk, sb, v_pk, vb) in [
                (0u8, 95u16, sx0_m, sx0_mb, sx0_s, sx0_sb, sx0_v, sx0_vb),
                (1u8, 96u16, sx1_m, sx1_mb, sx1_s, sx1_sb, sx1_v, sx1_vb),
            ]
            .into_iter()
            {
                let n_sx = encode_instruction_with_opcode(
                    meridian_core::InstructionOpcode::InitMarketAndSlab,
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
                        pyth_lazer_feed_id: 6,
                        base_taker_fee_bps: 10,
                        base_maker_rebate_bps: 0,
                        amm_f_base_bps: 10,
                        init_mark_prob_or_price_bps: 6_000,
                        lot_size_micro_usdc: 1_000_000,
                        expiry_ts_s: base_ts + 86_400,
                        parametric_strike_micro_usdc: 0,
                        amm_initial_l_lots: 10_000,
                        init_d_eff_micro_usdc: 10_000_000_000,
                        resolution_spec_hash: [0x66u8; 32],
                    },
                    &mut ix_buf,
                )
                .unwrap();
                let sext = SimplexMarketInitExt {
                    simplex_group_id: 95,
                    simplex_n_outcomes: 2,
                    simplex_outcome_idx: idx,
                    simplex_anchor_market_id: 95,
                };
                unsafe {
                    core::ptr::copy_nonoverlapping(
                        &sext as *const _ as *const u8,
                        ix_buf[n_sx..].as_mut_ptr(),
                        core::mem::size_of::<SimplexMarketInitExt>(),
                    );
                }
                let _ = exec_ok(
                    &mollusk,
                    &mut sbf_g5c,
                    "Gate5c [G5-P1-5] Init Simplex leg for SBF 0x45 micro-grad test",
                    vec![
                        (admin_raw, true, true),
                        (global_raw, false, true),
                        (m_pk, false, true),
                        (s_pk, false, true),
                        (v_pk, false, true),
                        (admin_usdc_raw, false, true),
                        (ins_vault_raw, false, true),
                        (SPL_TOKEN_PROGRAM_ID, false, false),
                    ],
                    &ix_buf[..n_sx + core::mem::size_of::<SimplexMarketInitExt>()],
                );
            }
            let n_45_g5c = encode_instruction_with_opcode(
                meridian_core::InstructionOpcode::ConvertNegRiskSimplex,
                &ConvertNegRiskSimplexArgs {
                    simplex_group_id: 95,
                    n_outcomes: 2,
                    max_q_lots: 50,
                    min_surplus_micro_usdc: 1,
                },
                &mut ix_buf,
            )
            .unwrap();
            // Pre-grad micro-slab holder (`g5_creator_m`) -> REJECTED `UnauthorizedCaller` even with `m7_m` passed!
            exec_err_custom(
                &mollusk,
                &sbf_g5c,
                "Gate5c [G5-P1-5] SBF 0x45 MUST reject pre-grad micro-slab holder",
                vec![
                    (g5_creator, true, false),
                    (global_raw, false, true),
                    (g5_creator_m, false, true),
                    (sx0_m, false, true),
                    (sx1_m, false, true),
                    (m7_m, false, false),
                ],
                &ix_buf[..n_45_g5c],
                MeridianError::UnauthorizedCaller,
            );
            // Graduate `m7_m`, then prove omitting `m7_m` fails closed while passing trailing read-only `m7_m` SUCCEEDS on real SBF!
            {
                let mut m7_acc = sbf_g5c.remove(&to_pk(m7_m)).unwrap();
                let mut s7_acc = sbf_g5c.remove(&to_pk(m7_s)).unwrap();
                let m7_mut: &mut MarketState = bytemuck::from_bytes_mut(&mut m7_acc.data);
                let s7_mut: &mut OrderbookSlab = bytemuck::from_bytes_mut(&mut s7_acc.data);
                set_micro_mode(
                    m7_mut,
                    &mut s7_mut.header,
                    MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED,
                );
                sbf_g5c.insert(to_pk(m7_m), m7_acc);
                sbf_g5c.insert(to_pk(m7_s), s7_acc);
            }
            exec_err_custom(
                &mollusk,
                &sbf_g5c,
                "Gate5c [G5-P1-5] SBF 0x45 MUST fail closed when graduated m7_m is omitted",
                vec![
                    (g5_creator, true, false),
                    (global_raw, false, true),
                    (g5_creator_m, false, true),
                    (sx0_m, false, true),
                    (sx1_m, false, true),
                ],
                &ix_buf[..n_45_g5c],
                MeridianError::UnauthorizedCaller,
            );
            let cu_45_grad = exec_ok(
                &mollusk,
                &mut sbf_g5c,
                "Gate5c [G5-P1-5] SBF 0x45 MUST SUCCEED for graduated micro-slab holder with trailing extra_markets",
                vec![
                    (g5_creator, true, false),
                    (global_raw, false, true),
                    (g5_creator_m, false, true),
                    (sx0_m, false, true),
                    (sx1_m, false, true),
                    (m7_m, false, false),
                ],
                &ix_buf[..n_45_g5c],
            );
            assert!(cu_45_grad < 200_000);
        }

        mollusk.sysvars.clock.unix_timestamp = orig_clock_ts;
        println!(
            "  [GATE 5 SBF] #6A 0x46 ({cu_46_worst} CU) | #6B Funding EMA ({cu_02_f92} CU) | #7 Micro-Slab 0x47 ({cu_47_worst} CU) + Micro 0x20 ({cu_20_micro} CU) PASSED!"
        );
    }

    cu_log.sort_by_key(|(op, _, _)| *op);
    assert_eq!(
        cu_log.len(),
        24,
        "must benchmark all 24 opcodes on Mollusk SBF"
    );

    println!("\n========================================================================");
    println!(
        "  MERIDIAN SBF ELF ({} bytes) — MOLLUSK BPF COMPUTE UNITS (24 OPCODES)",
        elf_bytes.len()
    );
    println!("========================================================================");
    for (op, name, cu) in &cu_log {
        println!("  [0x{op:02X}] {:<32} : {:>7} CUs", name, cu);
        assert!(
            *cu > 0 && *cu < 200_000,
            "opcode 0x{op:02X} ({name}) consumed {cu} CUs"
        );
    }
    // Verify Gate 2 O(1) Slab Initialization (< 15,000 CUs including 4 canonical PDA SHA-256 checks; was >95,000 CUs!)
    assert!(
        cu_01_perp <= 15_000,
        "Gate 2 O(1) InitMarketAndSlab(Perp) consumed {cu_01_perp} CUs (expected <= 15,000 CUs)"
    );
    println!(
        "  [PASS] 0 IEEE-754 soft-float symbols | InitMarket(Binary pm-AMM + SPL CPI) = {} CUs",
        cu_01_bin
    );
    println!("========================================================================\n");
}

#[test]
fn gate_2_6_processor_custody_cancel_settlement_and_completeness_regressions() {
    let admin_pk = [1u8; 32];
    let trader_a_pk = [2u8; 32];
    let trader_b_pk = [3u8; 32];
    let attacker_pk = [99u8; 32];
    let usdc_mint_pk = [4u8; 32];
    let lazer_signer = [0x77u8; 32];
    let tee_keys = [[0xA1u8; 32]; 5];

    let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 50_000_000, 0);
    let trader_a_signer =
        SvmTestAccount::new(trader_a_pk, [0u8; 32], true, true, 50_000_000_000, 0);
    let trader_b_signer =
        SvmTestAccount::new(trader_b_pk, [0u8; 32], true, true, 50_000_000_000, 0);
    let attacker_signer = SvmTestAccount::new(attacker_pk, [0u8; 32], true, true, 10_000_000, 0);
    let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
    let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

    let (global_pk, global_bump) = derive_pda(&[meridian_core::SEED_GLOBAL_CONFIG], &ID).unwrap();
    let (perp_mkt_pk, perp_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &0u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (perp_slab_pk, perp_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &0u16.to_le_bytes()], &ID).unwrap();
    let (perp_vault_pk, perp_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &0u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (bin1_mkt_pk, bin1_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &1u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (bin1_slab_pk, bin1_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &1u16.to_le_bytes()], &ID).unwrap();
    let (bin1_vault_pk, bin1_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &1u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (bin2_mkt_pk, bin2_mkt_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_STATE, &2u16.to_le_bytes()],
        &ID,
    )
    .unwrap();
    let (bin2_slab_pk, bin2_slab_bump) =
        derive_pda(&[meridian_core::SEED_SLAB, &2u16.to_le_bytes()], &ID).unwrap();
    let (bin2_vault_pk, bin2_vault_bump) = derive_pda(
        &[meridian_core::SEED_MARKET_VAULT, &2u16.to_le_bytes()],
        &ID,
    )
    .unwrap();

    let (sol_vault_pk, _) = derive_pda(&[SEED_SOL_VAULT], &ID).unwrap();
    let (mlp_pk, mlp_bump) = derive_pda(
        &[
            meridian_core::SEED_VAULT_POOL,
            &[VAULT_KIND_BACKSTOP_MLP],
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_a_pk, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_a_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let (margin_b_pk, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_b_pk,
            &0u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();

    let global_acct =
        SvmTestAccount::new(global_pk, ID, false, true, 10_000_000, GLOBAL_CONFIG_SIZE);
    global_acct
        .write_pod_mut::<GlobalConfig>()
        .tee_enclave_signers = tee_keys;

    let perp_mkt_acct =
        SvmTestAccount::new(perp_mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let perp_slab_acct = SvmTestAccount::new(
        perp_slab_pk,
        ID,
        false,
        true,
        100_000_000,
        ORDERBOOK_SLAB_SIZE,
    );
    let perp_vault_acct =
        SvmTestAccount::new_spl_token(perp_vault_pk, usdc_mint_pk, global_pk, 0, true);

    let bin1_mkt_acct =
        SvmTestAccount::new(bin1_mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let bin1_slab_acct = SvmTestAccount::new(
        bin1_slab_pk,
        ID,
        false,
        true,
        100_000_000,
        ORDERBOOK_SLAB_SIZE,
    );
    let bin1_vault_acct =
        SvmTestAccount::new_spl_token(bin1_vault_pk, usdc_mint_pk, global_pk, 0, true);

    let bin2_mkt_acct =
        SvmTestAccount::new(bin2_mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
    let bin2_slab_acct = SvmTestAccount::new(
        bin2_slab_pk,
        ID,
        false,
        true,
        100_000_000,
        ORDERBOOK_SLAB_SIZE,
    );
    let bin2_vault_acct =
        SvmTestAccount::new_spl_token(bin2_vault_pk, usdc_mint_pk, global_pk, 0, true);

    let vault_usdc_acct =
        SvmTestAccount::new_spl_token([17u8; 32], usdc_mint_pk, global_pk, 0, true);
    let sol_vault_acct =
        SvmTestAccount::new(sol_vault_pk, SYSTEM_PROGRAM_ID, false, true, 10_000_000, 0);
    let admin_usdc =
        SvmTestAccount::new_spl_token([22u8; 32], usdc_mint_pk, admin_pk, 1_000_000_000_000, true);
    let user_a_usdc =
        SvmTestAccount::new_spl_token([19u8; 32], usdc_mint_pk, trader_a_pk, 20_000_000_000, true);
    let user_b_usdc =
        SvmTestAccount::new_spl_token([20u8; 32], usdc_mint_pk, trader_b_pk, 20_000_000_000, true);

    let margin_a_acct = SvmTestAccount::new(
        margin_a_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let margin_b_acct = SvmTestAccount::new(
        margin_b_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let mlp_vault_acct =
        SvmTestAccount::new(mlp_pk, ID, false, true, 10_000_000, LIQUIDITY_VAULT_SIZE);

    let mut ix_buf = [0u8; 512];
    let n_g = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitGlobalConfig,
        &InitGlobalArgs {
            usdc_mint: usdc_mint_pk,
            jitosol_mint: [5u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: [17u8; 32],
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
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_g],
    )
    .unwrap();

    let n_mlp = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::InitOrFundLiquidityVault,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: mlp_bump,
            market_id: 0,
            max_single_market_cap_bps: 200,
            max_group_cap_bps: 600,
            max_utilization_bps: 9_500,
            cooldown_seconds: 0,
            deposit_amount_micro_usdc: 100_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            mlp_vault_acct.as_account_info(),
            admin_usdc.as_account_info(),
            vault_usdc_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_mlp],
    )
    .unwrap();

    for (mkt_id, kind, mkt_acct, slab_acct, v_acct, mb, vb, sb) in [
        (
            0u16,
            INSTRUMENT_LINEAR_PERP,
            &perp_mkt_acct,
            &perp_slab_acct,
            &perp_vault_acct,
            perp_mkt_bump,
            perp_vault_bump,
            perp_slab_bump,
        ),
        (
            1u16,
            INSTRUMENT_BINARY_OUTCOME,
            &bin1_mkt_acct,
            &bin1_slab_acct,
            &bin1_vault_acct,
            bin1_mkt_bump,
            bin1_vault_bump,
            bin1_slab_bump,
        ),
        (
            2u16,
            INSTRUMENT_BINARY_OUTCOME,
            &bin2_mkt_acct,
            &bin2_slab_acct,
            &bin2_vault_acct,
            bin2_mkt_bump,
            bin2_vault_bump,
            bin2_slab_bump,
        ),
    ] {
        let n_m = encode_instruction_with_opcode(
            meridian_core::InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: mkt_id,
                instrument_kind: kind,
                risk_group_id: 0,
                resolution_kind: if kind == INSTRUMENT_LINEAR_PERP {
                    RESOLUTION_PERPETUAL
                } else {
                    RESOLUTION_PARAMETRIC_PYTH
                },
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: mb,
                vault_bump: vb,
                slab_bump: sb,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 0,
                base_maker_rebate_bps: 0,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: if kind == INSTRUMENT_LINEAR_PERP {
                    200
                } else {
                    5_000
                },
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: if kind == INSTRUMENT_LINEAR_PERP {
                    0
                } else {
                    1_700_086_400
                },
                parametric_strike_micro_usdc: 250_000_000,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x11; 32],
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                v_acct.as_account_info(),
            ],
            &ix_buf[..n_m],
        )
        .unwrap();
    }

    // ------------------------------------------------------------------------
    // 1. [P1-1]: 3-Account Unbacked `0x42` Deposit MUST Revert!
    // ------------------------------------------------------------------------
    let n_dep_5k = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 5_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n_dep_5k],
        )
        .unwrap_err(),
        ProgramError::NotEnoughAccountKeys,
        "[P1-1] 3-account unbacked 0x42 deposit MUST fail with NotEnoughAccountKeys!"
    );

    // Full 6-account custody deposits succeed and back `InsuranceVault` 1:1!
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            user_a_usdc.as_account_info(),
            vault_usdc_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_dep_5k],
    )
    .unwrap();
    let n_dep_10k = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_USDC,
            amount: 10_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            user_b_usdc.as_account_info(),
            vault_usdc_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_dep_10k],
    )
    .unwrap();

    // ------------------------------------------------------------------------
    // 2. [P1-4] & [P1-6]: Active-Market Completeness + Cancel Griefing Guard
    // ------------------------------------------------------------------------
    // Trader A deposits 10 SOL and posts a Binary #1 Bid + a Perp Bid
    let n_dep_sol = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_SOL,
            amount: 10_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            trader_a_signer.as_account_info(),
            sol_vault_acct.as_account_info(),
            sys_prog.as_account_info(),
        ],
        &ix_buf[..n_dep_sol],
    )
    .unwrap();

    let n_bin_bid = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 5_000,
            qty_lots: 10,
            client_id: 1,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
            bin1_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n_bin_bid],
    )
    .unwrap();
    // Fill Binary #1 so Trader A holds an active Binary #1 position (`yes_lots = 10`)!
    let n_bin_take = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 1,
            limit_price_bps: 5_000,
            max_lots: 10,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
            bin1_slab_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            margin_a_acct.as_account_info(),
        ],
        &ix_buf[..n_bin_take],
    )
    .unwrap();

    // [P1-4]: Trader A now has active `bin1_mkt` (`market_id == 1`). Attempting `0x30` on `perp_mkt`
    // WITHOUT passing `bin1_mkt_acct` MUST fail with `MissingMarketState` (`6030`)!
    let n_perp_bid = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 195,
            qty_lots: 20,
            client_id: 2,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                perp_mkt_acct.as_account_info(),
                perp_slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n_perp_bid],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MissingMarketState as u32)
    );
    // Passing `bin1_mkt_acct` succeeds!
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_perp_bid],
    )
    .unwrap();

    // [P1-6] & [P1-5]: Set `margin_a.usdc_balance_micro = -2_000_000` (-$2.00 fee/loss deficit) while
    // Trader A holds 10 SOL ($2,000 -> `equity_maint_micro > 0`, `H >= 10,000 bps`).
    // First withdraw Trader A's unlocked USDC cleanly, then simulate -$2.00 perp loss via trade:
    margin_a_acct
        .write_pod_mut::<MarginAccount>()
        .usdc_balance_micro = -2_000_000;

    // [P1-6]: Third-party `attacker_signer` tries `0x10`, `0x11`, and `0x12` on Trader A's resting Perp Bid -> MUST REVERT!
    let n_c10 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CancelOrder,
        &CancelOrderArgs {
            order_slot_idx: 0,
            order_id: 2,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                attacker_signer.as_account_info(),
                perp_mkt_acct.as_account_info(),
                perp_slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                global_acct.as_account_info(),
                bin1_mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_c10],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32),
        "[P1-6] Healthy SOL trader with usdc_balance_micro < 0 MUST NOT have resting orders cancelled by third party!"
    );
    let n_c11 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::CancelUpToTick,
        &CancelUpToArgs {
            is_bid: 1,
            limit_tick_bps: 100,
            max_cancels: 4,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                attacker_signer.as_account_info(),
                perp_mkt_acct.as_account_info(),
                perp_slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                global_acct.as_account_info(),
                bin1_mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_c11],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );
    let n_c12 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ReduceOrderQty,
        &ReduceOrderArgs {
            order_slot_idx: 0,
            new_qty_lots: 5,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                attacker_signer.as_account_info(),
                perp_mkt_acct.as_account_info(),
                perp_slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                global_acct.as_account_info(),
                bin1_mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_c12],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
    );

    // [P1-5]: Trader A tries to withdraw SOL while `usdc_balance_micro < 0` -> MUST REVERT (`InsufficientMargin`)!
    let n_wd_sol = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_SOL,
            amount: 1_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                trader_a_signer.as_account_info(),
                sol_vault_acct.as_account_info(),
                sys_prog.as_account_info(),
                perp_mkt_acct.as_account_info(),
                bin1_mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_wd_sol],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::InsufficientMargin as u32)
    );

    // [P1-5]: `0x20 LiquidatePartialSpan` executes `0 bps`-penalty Spot Collateral Deficit Conversion
    // on healthy `margin_a` (`H >= 10,000 bps`, `usdc_balance_micro == -2_000_000`) -> converts exact
    // `0.01 SOL` (`10_000_000` lamports @ $200 fair spot, ZERO penalty!) to restore `usdc_balance_micro == 0`!
    let n_liq_conv = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &LiquidateArgs {
            target_group: 0,
            max_lots: 100,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_a_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            mlp_vault_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_liq_conv],
    )
    .unwrap();
    assert_eq!(
        margin_a_acct.read_pod::<MarginAccount>().usdc_balance_micro,
        0
    );
    assert_eq!(
        margin_a_acct.read_pod::<MarginAccount>().sol_lamports,
        10_000_000_000 - 10_010_011,
        "[G3-P0-4] Deficit conversion must seize exact 10_010_011 lamports at $200 spot with 10 bps keeper incentive!"
    );
    assert_eq!(
        margin_b_acct.read_pod::<MarginAccount>().sol_lamports,
        10_010_011
    );

    // ------------------------------------------------------------------------
    // 3. [P1-2/G3-P0-5]: `0x03 SettleParametricMarket` Exact Canonical Expiry Print + Zero-Brick >7,200s Fallback
    // ------------------------------------------------------------------------
    let lazer_storage_acct = make_official_lazer_storage_acct(lazer_signer);
    let jito_pool_acct = SvmTestAccount::new([6u8; 32], [0u8; 32], false, false, 1, 300);
    jito_pool_acct.data_mut()[258..266].copy_from_slice(&11_850_000_000_000u64.to_le_bytes());
    jito_pool_acct.data_mut()[266..274].copy_from_slice(&10_000_000_000_000u64.to_le_bytes());
    let sysvar_ix_acct =
        SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 512);
    let mut ed_buf = [0u8; 256];

    // Market #1: Reject non-canonical `expiry_ts_s + 10` split-print (`[G3-P0-5]`), then freeze
    // `SOL = $260` (YES) at exact canonical `expiry_ts_s` (`1_700_086_400`) via `0x02`!
    let msg_split = build_lazer_message(1_700_086_410_000_000, 6, 260_000_000, 10);
    let ed_len_s = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &msg_split,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len_s],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();
    let n_sync = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
        &SyncLazerArgs {
            feed_count: 1,
            ed25519_ix_idx: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                lazer_storage_acct.as_account_info(),
                jito_pool_acct.as_account_info(),
                bin1_mkt_acct.as_account_info(),
                bin1_slab_acct.as_account_info(),
            ],
            &ix_buf[..n_sync],
        ),
        Err(pinocchio::program_error::ProgramError::Custom(
            MeridianError::OracleStaleOrInvalid as u32
        )),
        "[G3-P0-5] Non-canonical expiry+10s split-print MUST revert!"
    );
    let msg_freeze = build_lazer_message(1_700_086_400_000_000, 6, 260_000_000, 10);
    let ed_len = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &msg_freeze,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            lazer_storage_acct.as_account_info(),
            jito_pool_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
            bin1_slab_acct.as_account_info(),
        ],
        &ix_buf[..n_sync],
    )
    .unwrap();
    assert!(bin1_mkt_acct
        .read_pod::<MarketState>()
        .expiry_print_frozen());

    // 15,000s after expiry (`1_700_101_400`, well beyond the old 7,200s brick ceiling!):
    let msg_late_180 = build_lazer_message(1_700_101_400_000_000, 6, 180_000_000, 10);
    let ed_len2 = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &msg_late_180,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len2],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();
    let n_settle = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SettleParametricMarket,
        &SettleParametricArgs { ed25519_ix_idx: 0 },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            lazer_storage_acct.as_account_info(),
        ],
        &ix_buf[..n_settle],
    )
    .unwrap();
    assert_eq!(
        bin1_mkt_acct.read_pod::<MarketState>().resolved_outcome_bps,
        10_000,
        "[P1-2] Frozen expiry print must govern deterministic settlement!"
    );

    // Market #2 (never synced in expiry window): settles cleanly at `expiry + 15_000s` (`> 7,200s`) via live fallback (`NO = 0`)!
    process_instruction(
        &ID,
        &[
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            bin2_mkt_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            lazer_storage_acct.as_account_info(),
        ],
        &ix_buf[..n_settle],
    )
    .unwrap();
    assert_eq!(
        bin2_mkt_acct.read_pod::<MarketState>().market_status,
        MARKET_STATUS_RESOLVED
    );
    assert_eq!(
        bin2_mkt_acct.read_pod::<MarketState>().resolved_outcome_bps,
        0,
        "[P1-2] Post-outage >7,200s market MUST settle via live fallback instead of bricking!"
    );

    // ------------------------------------------------------------------------
    // 4. Duplicate `MarketState` Bypass Guard + JitoSOL 0-bps Deficit Conversion
    //    + Bankrupt Perp Maker Flip-Across-Zero Auto-Cancel Guard (`[P0-3]`)
    // ------------------------------------------------------------------------
    // 4a. Passing duplicate `bin2_mkt_acct` while omitting active `bin1_mkt_acct` MUST fail with `MissingMarketState`!
    let n_dup_bid = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 194,
            qty_lots: 5,
            client_id: 900,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    assert_eq!(
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                perp_mkt_acct.as_account_info(),
                perp_slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                bin2_mkt_acct.as_account_info(),
                bin2_mkt_acct.as_account_info(),
            ],
            &ix_buf[..n_dup_bid],
        )
        .unwrap_err(),
        ProgramError::Custom(MeridianError::MissingMarketState as u32),
        "[P1-4] Duplicate non-held MarketState accounts MUST NOT bypass verify_complete_active_markets!"
    );

    // 4b. Sync `perp_mkt` at `$200.00` with `JitoStakePool` (`1.1850 SOL/JitoSOL`) to shift `jitosol_exchange_rate_q64`,
    //     deposit `5 JitoSOL` onto a fresh subaccount `margin_a_jito` (`sol_lamports == 0`), incur `-$2.00` deficit,
    //     and verify `0x20` `0 bps` JitoSOL deficit conversion!
    let msg_perp_200 = build_lazer_message(1_700_101_500_000_000, 6, 200_000_000, 10);
    let ed_len3 = write_ed25519_ix_data(
        &[lazer_signer],
        &[[0xCCu8; 64]],
        &msg_perp_200,
        SELF_INSTRUCTION_INDEX,
        &mut ed_buf,
    )
    .unwrap();
    write_single_sysvar_instructions(
        &ED25519_PROGRAM_ID,
        &ed_buf[..ed_len3],
        sysvar_ix_acct.data_mut(),
    )
    .unwrap();
    let n_sync_perp = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::SyncPythLazerAndJito,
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
            admin_acct.as_account_info(),
            global_acct.as_account_info(),
            sysvar_ix_acct.as_account_info(),
            lazer_storage_acct.as_account_info(),
            jito_pool_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
        ],
        &ix_buf[..n_sync_perp],
    )
    .unwrap();

    let (jitosol_vault_pk, _) = derive_pda(&[SEED_JITOSOL_VAULT], &ID).unwrap();
    let jitosol_vault_acct =
        SvmTestAccount::new_spl_token(jitosol_vault_pk, [5u8; 32], global_pk, 0, true);
    let user_a_jitosol =
        SvmTestAccount::new_spl_token([25u8; 32], [5u8; 32], trader_a_pk, 10_000_000_000, true);
    let (margin_a_jito_pk, _) = derive_pda(
        &[
            meridian_core::SEED_MARGIN,
            &trader_a_pk,
            &1u16.to_le_bytes(),
        ],
        &ID,
    )
    .unwrap();
    let margin_a_jito_acct = SvmTestAccount::new(
        margin_a_jito_pk,
        ID,
        false,
        true,
        10_000_000,
        MARGIN_ACCOUNT_SIZE,
    );
    let n_dep_jito = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::DepositOrWithdrawMargin,
        &CollateralArgs {
            is_deposit: 1,
            asset_id: ASSET_JITOSOL,
            amount: 5_000_000_000,
        },
        &mut ix_buf,
    )
    .unwrap();
    ix_buf[n_dep_jito..n_dep_jito + 2].copy_from_slice(&1u16.to_le_bytes());
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            margin_a_jito_acct.as_account_info(),
            user_a_jitosol.as_account_info(),
            jitosol_vault_acct.as_account_info(),
            tok_prog.as_account_info(),
        ],
        &ix_buf[..n_dep_jito + 2],
    )
    .unwrap();
    margin_a_jito_acct
        .write_pod_mut::<MarginAccount>()
        .usdc_balance_micro = -2_000_000;
    let prev_b_jito = margin_b_acct.read_pod::<MarginAccount>().jitosol_lamports;
    let n_liq_jito = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::LiquidatePartialSpan,
        &LiquidateArgs {
            target_group: 0,
            max_lots: 100,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_a_jito_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            mlp_vault_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_liq_jito],
    )
    .unwrap();
    assert_eq!(
        margin_a_jito_acct
            .read_pod::<MarginAccount>()
            .usdc_balance_micro,
        0
    );
    let seized_jito = 5_000_000_000
        - margin_a_jito_acct
            .read_pod::<MarginAccount>()
            .jitosol_lamports;
    assert!(
        seized_jito > 8_000_000 && seized_jito < 9_000_000,
        "[P1-5] JitoSOL 0-bps deficit conversion must seize ~0.00848 JitoSOL (@ ~$235.81/JitoSOL), got {}",
        seized_jito
    );
    assert_eq!(
        margin_b_acct.read_pod::<MarginAccount>().jitosol_lamports,
        prev_b_jito + seized_jito
    );

    // 4c. Bankrupt Perp Maker Flip-Across-Zero Auto-Cancel Guard (`[P0-3]`):
    //     `margin_a_jito` opens `+1` Perp lot and posts a `10`-lot resting Ask (`$205`), then becomes bankrupt
    //     (`jitosol_lamports = 0`, `usdc_balance_micro = -500_000_000` -> `maker_eq <= 0`).
    //     When `trader_b` submits `0x40` Buy `10` (`limit_price_bps = tick_210`), `0x40` MUST auto-cancel the
    //     `10`-lot Ask in-place rather than flipping `margin_a_jito` from `+1` into `-9` uncollateralized short lots!
    perp_mkt_acct
        .write_pod_mut::<MarketState>()
        .d_eff_micro_usdc = 50_000_000_000;
    let (tick_204, tick_205, tick_210) = {
        let ps = perp_slab_acct.read_pod::<OrderbookSlab>();
        let ts = ps.header.tick_size_micro_usdc.max(1) as i64;
        let bgt = ps.header.base_global_tick;
        (
            ((204_000_000i64 / ts) - bgt) as u16,
            ((205_000_000i64 / ts) - bgt) as u16,
            ((210_000_000i64 / ts) - bgt) as u16,
        )
    };
    let n_b_ask_1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 0,
            is_no: 0,
            price_bps: tick_204,
            qty_lots: 1,
            client_id: 901,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_b_ask_1],
    )
    .unwrap();
    let n_aj_buy_1 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: tick_205,
            max_lots: 1,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_a_jito_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_aj_buy_1],
    )
    .unwrap();
    assert_eq!(
        margin_a_jito_acct
            .read_pod::<MarginAccount>()
            .perp_positions[0]
            .base_lots,
        1
    );

    let n_aj_ask_10 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::PlaceMakerOrder,
        &PlaceMakerArgs {
            side: 0,
            is_no: 0,
            price_bps: tick_205,
            qty_lots: 10,
            client_id: 902,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_a_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_a_jito_acct.as_account_info(),
        ],
        &ix_buf[..n_aj_ask_10],
    )
    .unwrap();

    {
        let m_mut = margin_a_jito_acct.write_pod_mut::<MarginAccount>();
        m_mut.jitosol_lamports = 0;
        m_mut.usdc_balance_micro = -500_000_000;
    }
    let n_b_buy_10 = encode_instruction_with_opcode(
        meridian_core::InstructionOpcode::ExecuteHybridTrade,
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: tick_210,
            max_lots: 10,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        &mut ix_buf,
    )
    .unwrap();
    process_instruction(
        &ID,
        &[
            trader_b_signer.as_account_info(),
            global_acct.as_account_info(),
            perp_mkt_acct.as_account_info(),
            perp_slab_acct.as_account_info(),
            margin_b_acct.as_account_info(),
            margin_a_jito_acct.as_account_info(),
            bin1_mkt_acct.as_account_info(),
        ],
        &ix_buf[..n_b_buy_10],
    )
    .unwrap();
    let post_aj = margin_a_jito_acct.read_pod::<MarginAccount>();
    assert_eq!(
        post_aj.perp_positions[0].base_lots, 1,
        "[P0-3] Bankrupt Perp maker MUST NOT flip across zero from +1 into -9 uncollateralized short lots!"
    );
    assert_eq!(post_aj.perp_positions[0].locked_ask_lots, 0);
    assert_eq!(post_aj.open_order_count, 0);
}
