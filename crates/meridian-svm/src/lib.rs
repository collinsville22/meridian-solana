#![no_std]
#![deny(clippy::float_arithmetic)]
#![deny(unsafe_op_in_unsafe_fn)]
#![deny(non_snake_case)]

//! Tier 3 (`meridian-svm`): Host-Linkable `Pinocchio` Zero-Copy SVM Kernel for Project MERIDIAN.
//!
//! Dispatches all 18 ACE-tiered opcodes (`0x00..0x43`) across `GlobalConfig` (`512B`),
//! `MarketState` (`1,024B`), `OrderbookSlab` (`131,072B` = `128KB` exact),
//! `MarginAccount` (`1,280B`), `LiquidityVault` (`512B`), and `LpPosition` (`128B`).

#[cfg(not(target_os = "solana"))]
extern crate std;

pub mod cpi;
pub mod ed25519;
pub mod hyper_handlers;
pub mod loader;
pub mod processor;
pub mod stage2_handlers;

pub use cpi::*;
pub use ed25519::*;
pub use hyper_handlers::*;
pub use loader::*;
pub use meridian_core::{
    AlignedI128, InstructionOpcode, MeridianAccountPod, DISC_COLLATERAL_EXT,
    DISC_CORRELATION_CLUSTER, DISC_GLOBAL_CONFIG, DISC_LIQUIDITY_VAULT, DISC_LP_POSITION,
    DISC_MARGIN_ACCOUNT, DISC_MARKET_RISK_LEDGER, DISC_MARKET_STATE, DISC_OPTION_SERIES,
    DISC_ORDERBOOK_SLAB, DISC_TRANCHE_VAULT, DISC_WITHDRAW_TICKET,
};
pub use pinocchio;
pub use processor::{process_instruction, MAX_TRAILING_MAKER_ACCOUNTS};
pub use stage2_handlers::*;

use pinocchio_pubkey::declare_id;

/// Canonical MERIDIAN Unified Clearinghouse Program ID (Base58 display string).
#[cfg(not(feature = "devnet-ids"))]
pub const PROGRAM_ID_STR: &str = "Merd1anPerpPred1ct1onCLoB111111111111111111";
#[cfg(feature = "devnet-ids")]
pub const PROGRAM_ID_STR: &str = "6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG";

// Base58 alphabet excludes '0', 'O', 'I', 'l'; replace 'O' -> 'o' for 32-byte const decoding.
#[cfg(not(feature = "devnet-ids"))]
declare_id!("Merd1anPerpPred1ct1onCLoB111111111111111111");
#[cfg(feature = "devnet-ids")]
declare_id!("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");

/// Alias for `ID` (`pinocchio::pubkey::Pubkey`).
pub const PROGRAM_ID: pinocchio::pubkey::Pubkey = ID;

/// Dispatches raw instruction bytes `[opcode, payload..]` by 1-byte ACE tier opcode.
#[inline(always)]
pub fn decode_opcode(ix_data: &[u8]) -> Option<InstructionOpcode> {
    meridian_core::payloads::parse_opcode(ix_data)
        .ok()
        .map(|(op, _)| op)
}

#[cfg(test)]
mod tests {
    use super::*;
    use meridian_core::{
        error::MeridianError,
        payloads::{
            encode_instruction_with_opcode, BatchUpdateHeader, CancelOrderArgs, CancelUpToArgs,
            CollateralArgs, DcrAttestationMessage, DcrChallengeArgs, DcrProposeArgs,
            FinalizeDcrArgs, HybridTradeArgs, InitGlobalArgs, InitMarketArgs, InitOrFundVaultArgs,
            LiquidateArgs, PlaceMakerArgs, PmAmmLpArgs, RedeemArgs, ReduceOrderArgs,
            SettleParametricArgs, SyncLazerArgs, TranchedCollarArgs, ASSET_USDC, DCR_DOMAIN_PREFIX,
            TIF_IMMEDIATE_OR_CANCEL, TIF_PARTIAL_ON_MISSING_MAKER,
        },
        state::{
            GlobalConfig, LpPosition, MarginAccount, MarketState, OrderbookSlab,
            COMPARE_GREATER_OR_EQUAL, DCR_STATE_CIRCUIT_BREAKER_FROZEN,
            DCR_STATE_FAST_TRACK_PENDING, DCR_STATE_FINALIZED, INSTRUMENT_BINARY_OUTCOME,
            MARKET_STATUS_RESOLVED, ORDER_FLAG_POST_ONLY, RESOLUTION_NON_PARAMETRIC_DCR,
            RESOLUTION_PARAMETRIC_PYTH, VAULT_KIND_BACKSTOP_MLP, VAULT_KIND_JUNIOR_TAIL,
        },
        GLOBAL_CONFIG_SIZE, LIQUIDITY_VAULT_SIZE, LP_POSITION_SIZE, MARGIN_ACCOUNT_SIZE,
        MARKET_STATE_SIZE, ORDERBOOK_SLAB_SIZE,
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

    #[test]
    fn test_ed25519_0xffff_anti_malleability_and_duplicate_signer_rejection() {
        let signer_1 = [0x11u8; 32];
        let signer_2 = [0x22u8; 32];
        let signer_3 = [0x33u8; 32];
        let dummy_sig = [0xAAu8; 64];
        let market_pk = [0x44u8; 32];
        let spec_hash = [0x55u8; 32];
        let ev_hash = [0x66u8; 32];

        let dcr_msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: market_pk,
            resolution_spec_hash: spec_hash,
            evidence_hash: ev_hash,
            attestation_ts_s: 1_700_090_000,
            outcome_bps: 10_000,
        };
        let msg_bytes = dcr_msg.encode();

        // 1. Tampered instruction_index (`0x0001 != 0xFFFF`) MUST be rejected!
        let mut ed_buf = [0u8; 512];
        let ed_len = write_ed25519_ix_data(
            &[signer_1, signer_2, signer_3],
            &[dummy_sig, dummy_sig, dummy_sig],
            &msg_bytes,
            0x0001, // MALLEABLE CROSS-INSTRUCTION INDEX!
            &mut ed_buf,
        )
        .unwrap();
        let err = verify_ed25519_entry(&ed_buf[..ed_len], 0).unwrap_err();
        assert_eq!(
            err,
            ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
        );

        // 2. Duplicate signer replay (`[signer_1, signer_1, signer_1]`) with valid `0xFFFF` MUST be rejected!
        let ed_dup_len = write_ed25519_ix_data(
            &[signer_1, signer_1, signer_1],
            &[dummy_sig, dummy_sig, dummy_sig],
            &msg_bytes,
            SELF_INSTRUCTION_INDEX,
            &mut ed_buf,
        )
        .unwrap();
        let sysvar_acct =
            SvmTestAccount::new(SYSVAR_INSTRUCTIONS_ID, [0u8; 32], false, false, 1, 1024);
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_buf[..ed_dup_len],
            sysvar_acct.data_mut(),
        )
        .unwrap();
        let tee_set = [signer_1, signer_2, signer_3, [0x44u8; 32], [0x55u8; 32]];
        let dup_res = verify_tee_dcr_quorum_ed25519(
            &sysvar_acct.as_account_info(),
            0,
            &tee_set,
            3,
            &market_pk,
            &spec_hash,
        );
        assert_eq!(
            dup_res.unwrap_err(),
            ProgramError::Custom(MeridianError::InvalidEd25519Attestation as u32)
        );

        // 3. Valid 3-of-5 distinct signers with `0xFFFF` succeeds!
        let ed_ok_len = write_ed25519_ix_data(
            &[signer_1, signer_2, signer_3],
            &[dummy_sig, dummy_sig, dummy_sig],
            &msg_bytes,
            SELF_INSTRUCTION_INDEX,
            &mut ed_buf,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_buf[..ed_ok_len],
            sysvar_acct.data_mut(),
        )
        .unwrap();
        let (ev, ts, out_bps, mask) = verify_tee_dcr_quorum_ed25519(
            &sysvar_acct.as_account_info(),
            0,
            &tee_set,
            3,
            &market_pk,
            &spec_hash,
        )
        .unwrap();
        assert_eq!(ev, ev_hash);
        assert_eq!(ts, 1_700_090_000);
        assert_eq!(out_bps, 10_000);
        assert_eq!(mask, 0b00111);
    }

    #[test]
    fn test_all_18_opcodes_end_to_end_and_aliasing_guards() {
        let admin_pk = [1u8; 32];
        let trader_a_pk = [2u8; 32];
        let trader_b_pk = [3u8; 32];
        let usdc_mint_pk = [4u8; 32];
        let lazer_signer = [0x77u8; 32];
        let tee_1 = [0xA1u8; 32];
        let tee_2 = [0xA2u8; 32];
        let tee_3 = [0xA3u8; 32];
        let tee_4 = [0xA4u8; 32];
        let tee_5 = [0xA5u8; 32];

        let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 10_000_000, 0);
        let trader_a_signer =
            SvmTestAccount::new(trader_a_pk, [0u8; 32], true, true, 10_000_000, 0);
        let trader_b_signer =
            SvmTestAccount::new(trader_b_pk, [0u8; 32], true, true, 10_000_000, 0);
        let sys_prog = SvmTestAccount::new(SYSTEM_PROGRAM_ID, [0u8; 32], false, false, 1, 0);
        let tok_prog = SvmTestAccount::new(SPL_TOKEN_PROGRAM_ID, [0u8; 32], false, false, 1, 0);

        let (global_pk, global_bump) =
            derive_pda(&[meridian_core::SEED_GLOBAL_CONFIG], &ID).unwrap();
        let (mkt1_pk, mkt1_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_STATE, &1u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (slab1_pk, slab1_bump) =
            derive_pda(&[meridian_core::SEED_SLAB, &1u16.to_le_bytes()], &ID).unwrap();
        let (vault1_pk, vault1_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_VAULT, &1u16.to_le_bytes()],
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
        let (lp_pos_pk, _) =
            derive_pda(&[meridian_core::SEED_LP_POS, &mkt1_pk, &trader_a_pk], &ID).unwrap();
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
        let market_acct =
            SvmTestAccount::new(mkt1_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
        let slab_acct =
            SvmTestAccount::new(slab1_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
        let vault_usdc_acct =
            SvmTestAccount::new_spl_token(vault1_pk, usdc_mint_pk, mkt1_pk, 0, true);
        let ins_vault_acct =
            SvmTestAccount::new_spl_token([14u8; 32], usdc_mint_pk, global_pk, 0, true);
        let user_a_usdc = SvmTestAccount::new_spl_token(
            [15u8; 32],
            usdc_mint_pk,
            trader_a_pk,
            50_000_000_000,
            true,
        );
        let user_b_usdc = SvmTestAccount::new_spl_token(
            [16u8; 32],
            usdc_mint_pk,
            trader_b_pk,
            50_000_000_000,
            true,
        );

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
        let lp_pos_acct =
            SvmTestAccount::new(lp_pos_pk, ID, false, true, 10_000_000, LP_POSITION_SIZE);
        let tail_vault_acct =
            SvmTestAccount::new(tail_pk, ID, false, true, 10_000_000, LIQUIDITY_VAULT_SIZE);
        let mlp_vault_acct =
            SvmTestAccount::new(mlp_pk, ID, false, true, 10_000_000, LIQUIDITY_VAULT_SIZE);
        let admin_usdc = SvmTestAccount::new_spl_token(
            [17u8; 32],
            usdc_mint_pk,
            admin_pk,
            300_000_000_000,
            true,
        );

        // Pre-populate TEE signers in GlobalConfig buffer before `0x00`
        {
            let g = global_acct.write_pod_mut::<GlobalConfig>();
            g.tee_enclave_signers = [tee_1, tee_2, tee_3, tee_4, tee_5];
        }

        let mut ix_buf = [0u8; 512];

        // --- OPCODE 0x00: InitGlobalConfig (plus fake non-PDA rejection!) ---
        let n = encode_instruction_with_opcode(
            InstructionOpcode::InitGlobalConfig,
            &InitGlobalArgs {
                usdc_mint: usdc_mint_pk,
                jitosol_mint: [5u8; 32],
                jito_stake_pool: [6u8; 32],
                insurance_vault: [14u8; 32],
                pyth_lazer_storage: PYTH_LAZER_STORAGE_ID,
                dcr_council_merkle_root: sha256_bytes(&[
                    b"MERIDIAN_COUNCIL_LEAF_V1",
                    admin_pk.as_slice(),
                ]),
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
        let fake_global =
            SvmTestAccount::new([10u8; 32], ID, false, true, 10_000_000, GLOBAL_CONFIG_SIZE);
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    admin_acct.as_account_info(),
                    fake_global.as_account_info(),
                    sys_prog.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
        );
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

        // --- OPCODE 0x05: InitOrFundLiquidityVault (`JuniorTailVault` + `BackstopMlpVault`) ---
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
                InstructionOpcode::InitOrFundLiquidityVault,
                &InitOrFundVaultArgs {
                    vault_kind: vk,
                    bump: vb,
                    market_id: 0,
                    max_single_market_cap_bps: single_cap,
                    max_group_cap_bps: grp_cap,
                    max_utilization_bps: util_cap,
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
                    v_acct.as_account_info(),
                    admin_usdc.as_account_info(),
                    ins_vault_acct.as_account_info(),
                    tok_prog.as_account_info(),
                ],
                &ix_buf[..n_v],
            )
            .unwrap();
        }

        // --- OPCODE 0x01: InitMarketAndSlab ---
        let spec_hash = [0x99u8; 32];
        let n = encode_instruction_with_opcode(
            InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: mkt1_bump,
                vault_bump: vault1_bump,
                slab_bump: slab1_bump,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_086_400,
                parametric_strike_micro_usdc: 205_000_000,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 20_000_000_000,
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
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                vault_usdc_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // --- OPCODE 0x42: DepositOrWithdrawMargin (with real SPL Token balance updates) ---
        let n = encode_instruction_with_opcode(
            InstructionOpcode::DepositOrWithdrawMargin,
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
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                user_a_usdc.as_account_info(),
                ins_vault_acct.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
        assert_eq!(
            read_token_balance(&user_a_usdc.as_account_info()).unwrap(),
            30_000_000_000
        );
        assert_eq!(
            read_token_balance(&ins_vault_acct.as_account_info()).unwrap(),
            220_000_000_000
        );

        process_instruction(
            &ID,
            &[
                trader_b_signer.as_account_info(),
                global_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                user_b_usdc.as_account_info(),
                ins_vault_acct.as_account_info(),
                tok_prog.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // --- OPCODE 0x02: SyncPythLazerAndJito ---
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
            d[slot0 + 32..slot0 + 40].copy_from_slice(&1_700_200_000i64.to_le_bytes());
        }
        let jito_pool_acct = SvmTestAccount::new([6u8; 32], [0u8; 32], false, false, 1, 8);
        jito_pool_acct.data_mut()[0..2].copy_from_slice(&11_850u16.to_le_bytes());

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
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_buf[..ed_len],
            sysvar_ix_acct.data_mut(),
        )
        .unwrap();

        let n = encode_instruction_with_opcode(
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
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                lazer_storage_acct.as_account_info(),
                jito_pool_acct.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // --- OPCODE 0x30, 0x12, 0x10, 0x11: Maker Order Lifecycle ---
        let n = encode_instruction_with_opcode(
            InstructionOpcode::PlaceMakerOrder,
            &PlaceMakerArgs {
                side: 1,
                is_no: 1, // Buy NO @ 4950 bps -> Synthetic YES Ask @ 5050 bps (interleaves with pm-AMM!)
                price_bps: 4_950,
                qty_lots: 100,
                client_id: 777,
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
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // Opcode 0x12: ReduceOrderQty (100 -> 60 lots)
        let n = encode_instruction_with_opcode(
            InstructionOpcode::ReduceOrderQty,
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
                trader_a_signer.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // --- DUPLICATE ACCOUNT ALIASING GUARD TEST ---
        // Passing `margin_b_acct` as both TakerMargin and MakerMargin[0] MUST fail with `DuplicateAccountAlias (6001)`!
        let n_trade = encode_instruction_with_opcode(
            InstructionOpcode::ExecuteHybridTrade,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 6_200,
                max_lots: 50,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
            &mut ix_buf,
        )
        .unwrap();
        let alias_err = process_instruction(
            &ID,
            &[
                trader_b_signer.as_account_info(),
                global_acct.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                margin_b_acct.as_account_info(), // DUPLICATE MUTABLE ACCOUNT!
            ],
            &ix_buf[..n_trade],
        )
        .unwrap_err();
        assert_eq!(
            alias_err,
            ProgramError::Custom(MeridianError::DuplicateAccountAlias as u32)
        );

        // --- MISSING MAKER MARGIN ACCOUNT GUARD (`6008`) & `TIF_PARTIAL_ON_MISSING_MAKER` ---
        // Calling `ExecuteHybridTrade` with `TIF_IMMEDIATE_OR_CANCEL` without passing `margin_a_acct`
        // when crossing `margin_a_acct`'s resting order MUST return `MissingMakerMarginAccount (6008)`!
        let missing_maker_err = process_instruction(
            &ID,
            &[
                trader_b_signer.as_account_info(),
                global_acct.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_b_acct.as_account_info(),
            ],
            &ix_buf[..n_trade],
        )
        .unwrap_err();
        assert_eq!(
            missing_maker_err,
            ProgramError::Custom(MeridianError::MissingMakerMarginAccount as u32)
        );

        // With `TIF_PARTIAL_ON_MISSING_MAKER`, it stops cleanly prior to the missing maker without reverting!
        let n_partial = encode_instruction_with_opcode(
            InstructionOpcode::ExecuteHybridTrade,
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
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_b_acct.as_account_info(),
            ],
            &ix_buf[..n_partial],
        )
        .unwrap();
        assert_eq!(
            slab_acct
                .read_pod::<OrderbookSlab>()
                .header
                .active_order_count,
            1
        );

        // --- OPCODE 0x40: ExecuteHybridTrade (Valid Taker B vs Maker A + pm-AMM) ---
        process_instruction(
            &ID,
            &[
                trader_b_signer.as_account_info(),
                global_acct.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n_trade],
        )
        .unwrap();

        // --- OPCODE 0x10 & 0x11: CancelOrder & CancelUpToTick ---
        let n = encode_instruction_with_opcode(
            InstructionOpcode::CancelOrder,
            &CancelOrderArgs {
                order_slot_idx: 0,
                order_id: 777,
            },
            &mut ix_buf,
        )
        .unwrap();
        let _ = process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n],
        );

        let n = encode_instruction_with_opcode(
            InstructionOpcode::CancelUpToTick,
            &CancelUpToArgs {
                is_bid: 0,
                limit_tick_bps: 9_000,
                max_cancels: 4,
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // --- OPCODE 0x31: ProvidePmAmmLiquidity ---
        let n = encode_instruction_with_opcode(
            InstructionOpcode::ProvidePmAmmLiquidity,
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
                market_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                lp_pos_acct.as_account_info(),
                global_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
        assert_eq!(lp_pos_acct.read_pod::<LpPosition>().lp_shares, 100);

        // --- OPCODE 0x32: OpenTranchedCollar (reject below-market, execute real short counterparty fill) ---
        let n_bad_collar = encode_instruction_with_opcode(
            InstructionOpcode::OpenTranchedCollar,
            &TranchedCollarArgs {
                lots: 50,
                floor_bps: 4_000,
                limit_price_bps: 4_500, // below live pm-AMM ask (~5250 bps) -> MUST revert!
            },
            &mut ix_buf,
        )
        .unwrap();
        assert!(process_instruction(
            &ID,
            &[
                trader_b_signer.as_account_info(),
                global_acct.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                tail_vault_acct.as_account_info(),
            ],
            &ix_buf[..n_bad_collar],
        )
        .is_err());

        let n = encode_instruction_with_opcode(
            InstructionOpcode::OpenTranchedCollar,
            &TranchedCollarArgs {
                lots: 50,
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
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                tail_vault_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // --- OPCODE 0x41: BatchUpdateMarket ---
        ix_buf[0] = InstructionOpcode::BatchUpdateMarket as u8;
        let hdr = BatchUpdateHeader {
            n_cancels: 0,
            n_posts: 1,
            n_takes: 0,
        };
        let post_op = PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 3_800,
            qty_lots: 10,
            client_id: 901,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        };
        unsafe {
            core::ptr::copy_nonoverlapping(
                &hdr as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(1),
                3,
            );
            core::ptr::copy_nonoverlapping(
                &post_op as *const _ as *const u8,
                ix_buf.as_mut_ptr().add(4),
                core::mem::size_of::<PlaceMakerArgs>(),
            );
        }
        process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                market_acct.as_account_info(),
                slab_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..4 + core::mem::size_of::<PlaceMakerArgs>()],
        )
        .unwrap();

        // --- OPCODE 0x03: SettleParametricMarket & 0x43: RedeemResolvedOutcome ---
        let exp_lazer_msg = build_lazer_message(1_700_090_000_000_000, 6, 210_000_000, 10);
        let ed_len = write_ed25519_ix_data(
            &[lazer_signer],
            &[[0xCCu8; 64]],
            &exp_lazer_msg,
            SELF_INSTRUCTION_INDEX,
            &mut ed_buf,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_buf[..ed_len],
            sysvar_ix_acct.data_mut(),
        )
        .unwrap();

        let n = encode_instruction_with_opcode(
            InstructionOpcode::SettleParametricMarket,
            &SettleParametricArgs { ed25519_ix_idx: 0 },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                market_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                lazer_storage_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
        assert_eq!(
            market_acct.read_pod::<MarketState>().market_status,
            MARKET_STATUS_RESOLVED
        );

        let n = encode_instruction_with_opcode(
            InstructionOpcode::RedeemResolvedOutcome,
            &RedeemArgs { market_id: 1 },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(), // Permissionless third-party keeper (`[P1-1]`)!
                market_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                tail_vault_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        // --- OPCODES 0x21, 0x22, 0x23: 4-Tier Non-Parametric DCR Lifecycle ---
        let (mkt2_pk, mkt2_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_STATE, &2u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (slab2_pk, slab2_bump) =
            derive_pda(&[meridian_core::SEED_SLAB, &2u16.to_le_bytes()], &ID).unwrap();
        let (vault2_pk, vault2_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_VAULT, &2u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let dcr_market_acct =
            SvmTestAccount::new(mkt2_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
        let dcr_slab_acct =
            SvmTestAccount::new(slab2_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
        let dcr_vault_acct =
            SvmTestAccount::new_spl_token(vault2_pk, usdc_mint_pk, mkt2_pk, 0, true);
        let n = encode_instruction_with_opcode(
            InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 2,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: mkt2_bump,
                vault_bump: vault2_bump,
                slab_bump: slab2_bump,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: 0,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_050_000,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 100,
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
                dcr_market_acct.as_account_info(),
                dcr_slab_acct.as_account_info(),
                dcr_vault_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();

        let ev_hash = [0xABu8; 32];
        let dcr_att = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: mkt2_pk,
            resolution_spec_hash: spec_hash,
            evidence_hash: ev_hash,
            attestation_ts_s: 1_700_060_000,
            outcome_bps: 10_000,
        };
        let mut ed_dcr_buf = [0u8; 512];
        let ed_dcr_len = write_ed25519_ix_data(
            &[tee_1, tee_2, tee_3],
            &[[0xDDu8; 64], [0xDDu8; 64], [0xDDu8; 64]],
            &dcr_att.encode(),
            SELF_INSTRUCTION_INDEX,
            &mut ed_dcr_buf,
        )
        .unwrap();
        let _ = write_single_sysvar_instructions(
            &ED25519_PROGRAM_ID,
            &ed_dcr_buf[..ed_dcr_len],
            sysvar_ix_acct.data_mut(),
        )
        .unwrap();

        let n = encode_instruction_with_opcode(
            InstructionOpcode::SubmitDcrFastTrack,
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
                dcr_market_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                dcr_vault_acct.as_account_info(),
                sysvar_ix_acct.as_account_info(),
                market_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
        assert_eq!(
            dcr_market_acct.read_pod::<MarketState>().dcr_state,
            DCR_STATE_FAST_TRACK_PENDING
        );

        let n = encode_instruction_with_opcode(
            InstructionOpcode::ChallengeDcrProposal,
            &DcrChallengeArgs {
                counter_outcome_bps: 5_000, // 50/50 Void challenge (`[P0-09]`)
            },
            &mut ix_buf,
        )
        .unwrap();
        process_instruction(
            &ID,
            &[
                trader_b_signer.as_account_info(),
                global_acct.as_account_info(),
                dcr_market_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                dcr_vault_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
        assert_eq!(
            dcr_market_acct.read_pod::<MarketState>().dcr_state,
            DCR_STATE_CIRCUIT_BREAKER_FROZEN
        );

        // Wrong-winner `0x23` (`mode=1` proposer won, passing `margin_b_acct` challenger) MUST fail!
        let n = encode_instruction_with_opcode(
            InstructionOpcode::FinalizeDcrResolution,
            &FinalizeDcrArgs {
                mode: 1,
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
                    dcr_market_acct.as_account_info(),
                    dcr_vault_acct.as_account_info(),
                    margin_b_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
        );

        // `[P1-4]`: Unilateral `admin_authority` override WITHOUT council Merkle proof MUST be REJECTED!
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    admin_acct.as_account_info(),
                    global_acct.as_account_info(),
                    dcr_market_acct.as_account_info(),
                    dcr_vault_acct.as_account_info(),
                    margin_a_acct.as_account_info(),
                ],
                &ix_buf[..n],
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::UnauthorizedCaller as u32)
        );
        // Valid verified council Merkle proof (`depth = 0`) finalizes cleanly!
        ix_buf[n] = 0u8;
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                dcr_market_acct.as_account_info(),
                dcr_vault_acct.as_account_info(),
                margin_a_acct.as_account_info(),
            ],
            &ix_buf[..n + 1],
        )
        .unwrap();
        assert_eq!(
            dcr_market_acct.read_pod::<MarketState>().dcr_state,
            DCR_STATE_FINALIZED
        );

        // --- OPCODE 0x20: LiquidatePartialSpan on canonical LinearPerp market (#3) ---
        let (mkt3_pk, mkt3_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_STATE, &3u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (slab3_pk, slab3_bump) =
            derive_pda(&[meridian_core::SEED_SLAB, &3u16.to_le_bytes()], &ID).unwrap();
        let (vault3_pk, vault3_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_VAULT, &3u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let perp_mkt_acct =
            SvmTestAccount::new(mkt3_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
        let perp_slab_acct =
            SvmTestAccount::new(slab3_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
        let perp_vault_acct =
            SvmTestAccount::new_spl_token(vault3_pk, usdc_mint_pk, mkt3_pk, 0, true);
        let n_init_p = encode_instruction_with_opcode(
            InstructionOpcode::InitMarketAndSlab,
            &InitMarketArgs {
                market_id: 3,
                instrument_kind: meridian_core::state::INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: meridian_core::state::RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: mkt3_bump,
                vault_bump: vault3_bump,
                slab_bump: slab3_bump,
                _pad0: [0x10, 0x27, 0x00], // $0.01 sub-cent/cent tick size (`10_000` micro-USDC)
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 4,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 206, // $206.00 initial mark price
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
        process_instruction(
            &ID,
            &[
                admin_acct.as_account_info(),
                global_acct.as_account_info(),
                perp_mkt_acct.as_account_info(),
                perp_slab_acct.as_account_info(),
                perp_vault_acct.as_account_info(),
            ],
            &ix_buf[..n_init_p],
        )
        .unwrap();
        assert_eq!(
            perp_mkt_acct.read_pod::<MarketState>().tick_size_micro_usdc,
            10_000
        );

        {
            // Case A: Account is healthy ($500 cash + $600 unrealized PnL at $206 mark = $1,100 > $1,030 maint)
            let mb = margin_b_acct.write_pod_mut::<MarginAccount>();
            mb.usdc_balance_micro = 500_000_000;
            mb.perp_positions[0].is_active = 1;
            mb.perp_positions[0].market_id = 3;
            mb.perp_positions[0].risk_group_id = 0;
            mb.perp_positions[0].base_lots = 100;
            mb.perp_positions[0].quote_entry_micro_usdc = -20_000_000_000;
            mb.perp_positions[0].cached_mark_price_q64 =
                AlignedI128::from_i128(206_000_000i128 << 64);
            mb.active_perp_mask |= 1;
        }
        let n = encode_instruction_with_opcode(
            InstructionOpcode::LiquidatePartialSpan,
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
            &mut ix_buf,
        )
        .unwrap();
        let healthy_err = process_instruction(
            &ID,
            &[
                trader_a_signer.as_account_info(),
                global_acct.as_account_info(),
                perp_mkt_acct.as_account_info(),
                perp_slab_acct.as_account_info(),
                margin_b_acct.as_account_info(),
                margin_a_acct.as_account_info(),
                mlp_vault_acct.as_account_info(),
                market_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap_err();
        assert_eq!(
            healthy_err,
            ProgramError::Custom(MeridianError::AccountHealthy as u32)
        );

        {
            // Case B: Account is underwater ($400 cash, $0 PnL at $206 mark -> $400 < $1,030 maint req)
            let mb = margin_b_acct.write_pod_mut::<MarginAccount>();
            mb.usdc_balance_micro = 400_000_000;
            mb.perp_positions[0].quote_entry_micro_usdc = -20_600_000_000;
        }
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
                market_acct.as_account_info(),
            ],
            &ix_buf[..n],
        )
        .unwrap();
        assert!(margin_b_acct.read_pod::<MarginAccount>().perp_positions[0].base_lots < 100);
    }

    #[test]
    fn test_v6_2_processor_wire_layouts_core_id_squat_reject_and_action7_8() {
        let admin_pk = [0xA1u8; 32];
        let creator_pk = [0xC2u8; 32];
        let usdc_mint_pk = [0x01u8; 32];
        let (global_pk, global_bump) =
            derive_pda(&[meridian_core::SEED_GLOBAL_CONFIG], &ID).unwrap();
        let admin_acct = SvmTestAccount::new(admin_pk, [0u8; 32], true, true, 100_000_000, 0);
        let creator_acct = SvmTestAccount::new(creator_pk, [0u8; 32], true, true, 100_000_000, 0);
        let global_acct =
            SvmTestAccount::new(global_pk, ID, false, true, 10_000_000, GLOBAL_CONFIG_SIZE);

        let mut ix_buf = [0u8; 512];
        let n0 = encode_instruction_with_opcode(
            InstructionOpcode::InitGlobalConfig,
            &InitGlobalArgs {
                usdc_mint: usdc_mint_pk,
                jitosol_mint: [0x02u8; 32],
                jito_stake_pool: [0x03u8; 32],
                insurance_vault: [0x04u8; 32],
                pyth_lazer_storage: [0x05u8; 32],
                dcr_council_merkle_root: [0x06u8; 32],
                group_spot_micro_usdc: [200_000_000, 100_000_000_000, 50_000_000],
                group_maint_radius_bps: [500, 500, 500],
                group_init_radius_bps: [1_000, 1_000, 1_000],
                sol_lazer_feed_id: 6,
                sol_maint_weight_bps: 8_500,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_500,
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
            &[admin_acct.as_account_info(), global_acct.as_account_info()],
            &ix_buf[..n0],
        )
        .unwrap();

        let (creator_margin_pk, creator_margin_bump) = derive_pda(
            &[meridian_core::SEED_MARGIN, &creator_pk, &0u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let creator_margin_acct = SvmTestAccount::new(
            creator_margin_pk,
            ID,
            false,
            true,
            10_000_000,
            MARGIN_ACCOUNT_SIZE,
        );
        {
            let cm = creator_margin_acct.write_pod_mut::<MarginAccount>();
            cm.discriminator = DISC_MARGIN_ACCOUNT;
            cm.owner = creator_pk;
            cm.subaccount_id = 0;
            cm.bump = creator_margin_bump;
            cm.usdc_balance_micro = 50_000_000_000;
        }

        // 1. RT-P0-5: Permissionless caller attempting Core `market_id = 11 (< 0x8000)` MUST fail at top of `0x01`!
        let (mkt11_pk, mkt11_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_STATE, &11u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (slab11_pk, slab11_bump) =
            derive_pda(&[meridian_core::SEED_SLAB, &11u16.to_le_bytes()], &ID).unwrap();
        let (vault11_pk, vault11_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_VAULT, &11u16.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let mkt11_acct =
            SvmTestAccount::new(mkt11_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
        let slab11_acct =
            SvmTestAccount::new(slab11_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
        let vault11_acct =
            SvmTestAccount::new_spl_token(vault11_pk, usdc_mint_pk, global_pk, 0, true);

        let mut squat_ix = [0u8; 113];
        let base_squat = InitMarketArgs {
            market_id: 11, // Core ID < 0x8000!
            instrument_kind: meridian_core::state::INSTRUMENT_LINEAR_PERP,
            risk_group_id: 2,
            resolution_kind: meridian_core::state::RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: mkt11_bump,
            vault_bump: vault11_bump,
            slab_bump: slab11_bump,
            _pad0: [0x10, 0x27, 0x00],
            pyth_lazer_feed_id: 9,
            base_taker_fee_bps: 20,
            base_maker_rebate_bps: -5,
            amm_f_base_bps: 0,
            init_mark_prob_or_price_bps: 10,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 0,
            resolution_spec_hash: [0u8; 32],
        };
        let micro_ext = meridian_core::payloads::MicroSlabInitExt {
            bond_micro_usdc: meridian_core::state::MICRO_MIN_BOND_MICRO_USDC,
            creator_subaccount_id: 0,
            _pad: [0; 6],
        };
        let n_base = encode_instruction_with_opcode(
            InstructionOpcode::InitMarketAndSlab,
            &base_squat,
            &mut squat_ix,
        )
        .unwrap();
        unsafe {
            core::ptr::copy_nonoverlapping(
                &micro_ext as *const _ as *const u8,
                squat_ix.as_mut_ptr().add(n_base),
                16,
            );
        }
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    creator_acct.as_account_info(),
                    global_acct.as_account_info(),
                    mkt11_acct.as_account_info(),
                    slab11_acct.as_account_info(),
                    vault11_acct.as_account_info(),
                    creator_margin_acct.as_account_info(),
                ],
                &squat_ix,
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
        );

        // 2. Banned `117 B` (`Contingent + Micro`) payload MUST be rejected!
        let banned_117 = [InstructionOpcode::InitMarketAndSlab as u8; 1 + 117];
        assert_eq!(
            process_instruction(
                &ID,
                &[
                    creator_acct.as_account_info(),
                    global_acct.as_account_info(),
                    mkt11_acct.as_account_info(),
                    slab11_acct.as_account_info(),
                    vault11_acct.as_account_info(),
                    creator_margin_acct.as_account_info(),
                ],
                &banned_117,
            )
            .unwrap_err(),
            ProgramError::Custom(MeridianError::InvalidLeverageParameters as u32)
        );

        // 3. Valid `112 B` Type 2 Permissionless Pyth Binary (`#0x8010`) with `CreatorLpPosition[W]` at `[6]`!
        let mkt_id: u16 = 0x8010;
        let (mkt_pk, mkt_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_STATE, &mkt_id.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (slab_pk, slab_bump) =
            derive_pda(&[meridian_core::SEED_SLAB, &mkt_id.to_le_bytes()], &ID).unwrap();
        let (vault_pk, vault_bump) = derive_pda(
            &[meridian_core::SEED_MARKET_VAULT, &mkt_id.to_le_bytes()],
            &ID,
        )
        .unwrap();
        let (lp_pk, _lp_bump) =
            derive_pda(&[meridian_core::SEED_LP_POS, &mkt_pk, &creator_pk], &ID).unwrap();
        let mkt_acct = SvmTestAccount::new(mkt_pk, ID, false, true, 10_000_000, MARKET_STATE_SIZE);
        let slab_acct =
            SvmTestAccount::new(slab_pk, ID, false, true, 100_000_000, ORDERBOOK_SLAB_SIZE);
        let vault_acct = SvmTestAccount::new_spl_token(vault_pk, usdc_mint_pk, global_pk, 0, true);
        let lp_acct = SvmTestAccount::new(lp_pk, ID, false, true, 10_000_000, LP_POSITION_SIZE);

        let now_approx = global_acct
            .read_pod::<GlobalConfig>()
            .last_oracle_sync_ts_s
            .max(1_700_000_000);
        let bin_args = InitMarketArgs {
            market_id: mkt_id,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 255,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: mkt_bump,
            vault_bump,
            slab_bump,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 20,
            base_maker_rebate_bps: -5,
            amm_f_base_bps: 20,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: now_approx + 86_400,
            parametric_strike_micro_usdc: 250_000_000,
            amm_initial_l_lots: 500,
            init_d_eff_micro_usdc: 0,
            resolution_spec_hash: [0x55u8; 32],
        };
        let bin_micro = meridian_core::payloads::MicroSlabInitExt {
            bond_micro_usdc: meridian_core::state::MICRO_MIN_BOND_BINARY_MICRO_USDC,
            creator_subaccount_id: 0,
            _pad: [0; 6],
        };
        let mut bin_ix = [0u8; 113];
        let nb = encode_instruction_with_opcode(
            InstructionOpcode::InitMarketAndSlab,
            &bin_args,
            &mut bin_ix,
        )
        .unwrap();
        unsafe {
            core::ptr::copy_nonoverlapping(
                &bin_micro as *const _ as *const u8,
                bin_ix.as_mut_ptr().add(nb),
                16,
            );
        }
        process_instruction(
            &ID,
            &[
                creator_acct.as_account_info(),
                global_acct.as_account_info(),
                mkt_acct.as_account_info(),
                slab_acct.as_account_info(),
                vault_acct.as_account_info(),
                creator_margin_acct.as_account_info(),
                lp_acct.as_account_info(),
            ],
            &bin_ix,
        )
        .unwrap();
        assert_eq!(lp_acct.read_pod::<LpPosition>().lp_shares, 500);
        assert_eq!(mkt_acct.read_pod::<MarketState>().last_lazer_ts_us, 0);
        assert!(mkt_acct.read_pod::<MarketState>().is_micro_slab_pre_grad());
    }
}
