//! 1-Byte Jump-Table Instruction Processor (`0x80..=0x90`, `0x87` unused) for `meridian-structured`.

use meridian_structured_core::{StructuredError, StructuredOpcode};
use pinocchio::{account_info::AccountInfo, pubkey::Pubkey, ProgramResult};

use crate::{
    cpi::to_program_error,
    genesis_handlers::{
        process_cancel_genesis_bid, process_challenge_tee_settlement, process_claim_tee_bond,
        process_claim_vested_genesis_tokens, process_commit_genesis_bid,
        process_early_sell_genesis_allocation, process_finalize_p1_vrf_close,
        process_init_fair_genesis_auction, process_reveal_and_clear_genesis_batch,
    },
    notes_handlers::{
        process_create_structured_series, process_init_op_amm_pool, process_mint_structured_note,
        process_observe_autocall_or_breaker, process_redeem_structured_note,
        process_request_note_exit_notice, process_update_op_amm_pool,
    },
};

/// Top-level instruction processor invoked by the `Pinocchio` entrypoint (`0x80..=0x90`).
#[inline(never)]
pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    let Some((&opcode_byte, payload)) = instruction_data.split_first() else {
        return Err(to_program_error(StructuredError::PayloadTooShort));
    };
    let opcode = StructuredOpcode::from_u8(opcode_byte)
        .ok_or_else(|| to_program_error(StructuredError::InvalidOpcode))?;

    match opcode {
        StructuredOpcode::InitOpAmmPool => process_init_op_amm_pool(program_id, accounts, payload),
        StructuredOpcode::CreateStructuredSeries => {
            process_create_structured_series(program_id, accounts, payload)
        }
        StructuredOpcode::MintStructuredNote => {
            process_mint_structured_note(program_id, accounts, payload)
        }
        StructuredOpcode::ObserveAutocallOrBreaker => {
            process_observe_autocall_or_breaker(program_id, accounts, payload)
        }
        StructuredOpcode::RequestNoteExitNotice => {
            process_request_note_exit_notice(program_id, accounts, payload)
        }
        StructuredOpcode::RedeemStructuredNote => {
            process_redeem_structured_note(program_id, accounts, payload)
        }
        StructuredOpcode::UpdateOpAmmPool => {
            process_update_op_amm_pool(program_id, accounts, payload)
        }
        StructuredOpcode::InitFairGenesisAuction => {
            process_init_fair_genesis_auction(program_id, accounts, payload)
        }
        StructuredOpcode::CommitGenesisBid => {
            process_commit_genesis_bid(program_id, accounts, payload)
        }
        StructuredOpcode::CancelGenesisBid => {
            process_cancel_genesis_bid(program_id, accounts, payload)
        }
        StructuredOpcode::FinalizeP1VrfClose => {
            process_finalize_p1_vrf_close(program_id, accounts, payload)
        }
        StructuredOpcode::ChallengeTeeSettlement => {
            process_challenge_tee_settlement(program_id, accounts, payload)
        }
        StructuredOpcode::RevealAndClearGenesisBatch => {
            process_reveal_and_clear_genesis_batch(program_id, accounts, payload)
        }
        StructuredOpcode::EarlySellGenesisAllocation => {
            process_early_sell_genesis_allocation(program_id, accounts, payload)
        }
        StructuredOpcode::ClaimVestedGenesisTokens => {
            process_claim_vested_genesis_tokens(program_id, accounts, payload)
        }
        StructuredOpcode::ClaimTeeBond => process_claim_tee_bond(program_id, accounts, payload),
    }
}
