//! Zero-copy POD loaders, PDA verification, Classic SPL (`Tokenkeg`) / SystemProgram CPIs,
//! `meridian-clearing` (`0x42` / `0x4C`) CPIs via zero-data `series_auth_pda`, and
//! `Sysvar1nstructions` (`0xFFFF`) Ed25519 signature verification for `meridian-structured`.

use meridian_core::{
    payloads::{encode_instruction_with_opcode, CollateralArgs, ASSET_USDC},
    stage2_payloads::TradeOrSettleOptionSeriesArgs,
    InstructionOpcode,
};
use meridian_structured_core::{
    read_packed, validate_rfq_quote_msg, MeridianAccountPod, StructuredError,
    StructuredRfqQuoteMsg, CLN_DCR_COMMITTEE_SIZE, CLN_DCR_QUORUM_REQUIRED, SEED_AUCTION_AUTH,
    SEED_FAIR_GENESIS, SEED_GENESIS_BID, SEED_GENESIS_TOKEN_VAULT, SEED_GENESIS_USDC_VAULT,
    SEED_NOTE_RECEIPT, SEED_NOTE_SERIES, SEED_OP_AMM_POOL, SEED_SERIES_AUTH, SEED_SERIES_POOL,
    SEED_SERIES_RECEIPT_MINT, SEED_SERIES_USDC_VAULT,
};
use meridian_svm::{
    cpi::{
        ensure_pda_allocated, ensure_spl_token_pda_initialized, transfer_tokens_from_user,
        verify_token_program, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    },
    ed25519::{
        extract_ed25519_ix_data, verify_ed25519_entry, verify_pyth_lazer_batch_ed25519,
        VerifiedLazerBatch, SYSVAR_INSTRUCTIONS_ID,
    },
    loader::{create_pda, derive_pda, require_signer, require_writable},
};
#[cfg(not(target_os = "solana"))]
use meridian_svm::{
    cpi::{SPL_TOKEN_ACCOUNT_LEN, SPL_TOKEN_AMOUNT_OFFSET},
    loader::{read_spl_token_mint_and_owner, RawSvmAccountHeader},
};
#[cfg(target_os = "solana")]
use pinocchio::instruction::{AccountMeta, Instruction};
use pinocchio::{
    account_info::{AccountInfo, Ref, RefMut},
    instruction::{Seed, Signer},
    program_error::ProgramError,
    pubkey::Pubkey,
    ProgramResult,
};

/// Canonical `Tokenkeg` SPL Mint byte length (`82 B`).
pub const SPL_TOKEN_MINT_LEN: usize = 82;

/// Domain prefix for Fair-Genesis 3-of-5 TEE VRF close attestations (`16 B`).
pub const GENESIS_VRF_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_FGVRF1\0";

/// Exact byte length of a Fair-Genesis TEE VRF close attestation message (`176 B`):
/// `16B domain || 32B auction_pda || 8B vrf_close_slot || 32B sum_tree_root ||
///  32B histogram_hash || 32B commit_chain_hash || 8B root_bid_count ||
///  8B root_total_escrow_micro || 8B below_floor_escrow_micro`.
pub const GENESIS_VRF_MSG_LEN: usize = 176;

/// Domain prefix for CLN 3-of-5 TEE DCR credit-event attestations (`16 B`).
pub const CLN_DCR_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_CLN_DCR";

/// Exact byte length of a CLN TEE DCR credit-event attestation message (`89 B`):
/// `16B domain ("MERIDIAN_CLN_DCR") || 32B program_id || 32B series_pda || 8B event_ts_s (i64 LE) || 1B default_flag`.
pub const CLN_DCR_MSG_LEN: usize = 89;

/// Maximum accepted Pyth Lazer payload age in seconds (`[P0-3]`).
pub const MAX_LAZER_STALENESS_S: i64 = 60;

/// Maximum accepted Pyth Lazer future clock skew in seconds (`[P0-3]`).
pub const MAX_LAZER_FUTURE_SKEW_S: i64 = 30;

/// Convert a [`StructuredError`] into a `ProgramError::Custom`.
#[inline(always)]
pub const fn to_program_error(err: StructuredError) -> ProgramError {
    ProgramError::Custom(err as u32)
}

/// Safely decode a `#[repr(C, packed)]` Copy payload struct.
#[inline(always)]
pub fn decode_packed_structured<T: Copy>(payload: &[u8]) -> Result<T, ProgramError> {
    read_packed::<T>(payload).map_err(to_program_error)
}

// ============================================================================
// ZERO-COPY `align(8)` POD LOADERS (6-CHECK)
// ============================================================================

#[inline(never)]
fn load_structured_mut_raw<'a>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> Result<RefMut<'a, [u8]>, ProgramError> {
    if !account.is_owned_by(program_id) {
        return Err(ProgramError::IncorrectProgramId);
    }
    if !account.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    let data = account
        .try_borrow_mut_data()
        .map_err(|_| to_program_error(StructuredError::DuplicateAccountAlias))?;
    if data.len() != exact_size {
        return Err(to_program_error(StructuredError::InvalidAccountSize));
    }
    let ptr = data.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(to_program_error(StructuredError::InvalidAlignment));
    }
    let disc = unsafe { *(ptr as *const u64) };
    if disc != expected_disc {
        return Err(to_program_error(StructuredError::InvalidDiscriminator));
    }
    Ok(data)
}

#[inline(never)]
fn load_structured_ref_raw<'a>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> Result<Ref<'a, [u8]>, ProgramError> {
    if !account.is_owned_by(program_id) {
        return Err(ProgramError::IncorrectProgramId);
    }
    let data = account
        .try_borrow_data()
        .map_err(|_| to_program_error(StructuredError::DuplicateAccountAlias))?;
    if data.len() != exact_size {
        return Err(to_program_error(StructuredError::InvalidAccountSize));
    }
    let ptr = data.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(to_program_error(StructuredError::InvalidAlignment));
    }
    let disc = unsafe { *(ptr as *const u64) };
    if disc != expected_disc {
        return Err(to_program_error(StructuredError::InvalidDiscriminator));
    }
    Ok(data)
}

#[inline(never)]
fn init_structured_raw<'a>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> Result<RefMut<'a, [u8]>, ProgramError> {
    if !account.is_owned_by(program_id) {
        return Err(ProgramError::IncorrectProgramId);
    }
    if !account.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut data = account
        .try_borrow_mut_data()
        .map_err(|_| to_program_error(StructuredError::DuplicateAccountAlias))?;
    if data.len() != exact_size || exact_size < 8 {
        return Err(to_program_error(StructuredError::InvalidAccountSize));
    }
    let ptr = data.as_mut_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(to_program_error(StructuredError::InvalidAlignment));
    }
    let existing_disc = unsafe { *(ptr as *const u64) };
    if existing_disc != 0 && existing_disc != expected_disc {
        return Err(to_program_error(StructuredError::InvalidDiscriminator));
    }
    if existing_disc == 0 {
        if let Some(clear) = data.get_mut(..exact_size) {
            clear.fill(0);
        }
        if let Some(disc_dst) = data.get_mut(..8) {
            disc_dst.copy_from_slice(&expected_disc.to_le_bytes());
        }
    }
    Ok(data)
}

/// Zero-copy mutable loader for `meridian-structured-core` POD accounts.
#[inline(never)]
pub fn load_structured_mut<'a, T: MeridianAccountPod>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, T>, ProgramError> {
    let data = load_structured_mut_raw(
        account,
        program_id,
        T::EXACT_SIZE,
        core::mem::align_of::<T>().saturating_sub(1),
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_structured_mut_raw` verified exact size, `align(8)`, and discriminator.
    Ok(RefMut::map(data, |slice| unsafe {
        &mut *slice.as_mut_ptr().cast::<T>()
    }))
}

/// Zero-copy immutable loader for `meridian-structured-core` POD accounts.
#[inline(never)]
pub fn load_structured_ref<'a, T: MeridianAccountPod>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<Ref<'a, T>, ProgramError> {
    let data = load_structured_ref_raw(
        account,
        program_id,
        T::EXACT_SIZE,
        core::mem::align_of::<T>().saturating_sub(1),
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_structured_ref_raw` verified exact size, `align(8)`, and discriminator.
    Ok(Ref::map(data, |slice| unsafe {
        &*slice.as_ptr().cast::<T>()
    }))
}

/// Zero-copy in-place initializer (no stack temporary for `T`).
#[inline(never)]
pub fn init_structured_zero_copy<'a, T: MeridianAccountPod>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, T>, ProgramError> {
    let data = init_structured_raw(
        account,
        program_id,
        T::EXACT_SIZE,
        core::mem::align_of::<T>().saturating_sub(1),
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `init_structured_raw` verified exact size, `align(8)`, and initialized discriminator.
    Ok(RefMut::map(data, |slice| unsafe {
        &mut *slice.as_mut_ptr().cast::<T>()
    }))
}

// ============================================================================
// PDA VERIFICATION HELPERS
// ============================================================================

#[inline(never)]
pub fn verify_structured_pda_with_bump(
    expected_key: &Pubkey,
    seeds_with_bump: &[&[u8]],
    program_id: &Pubkey,
) -> ProgramResult {
    let derived = create_pda(seeds_with_bump, program_id)
        .ok_or_else(|| to_program_error(StructuredError::UnauthorizedCaller))?;
    if &derived != expected_key {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    Ok(())
}

#[inline(never)]
pub fn verify_structured_pda_find(
    expected_key: &Pubkey,
    seeds: &[&[u8]],
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let (derived, bump) = derive_pda(seeds, program_id)
        .ok_or_else(|| to_program_error(StructuredError::UnauthorizedCaller))?;
    if &derived != expected_key {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    Ok(bump)
}

#[inline(never)]
pub fn derive_series_pool_binding_pda(
    series_key: &Pubkey,
    program_id: &Pubkey,
) -> Result<(Pubkey, u8), ProgramError> {
    derive_pda(&[SEED_SERIES_POOL, series_key.as_slice()], program_id)
        .ok_or_else(|| to_program_error(StructuredError::UnauthorizedCaller))
}

#[inline(never)]
pub fn verify_op_amm_pool_pda(
    pool_acct: &AccountInfo,
    pool_id: u16,
    bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    let id_le = pool_id.to_le_bytes();
    let b = [bump];
    verify_structured_pda_with_bump(
        pool_acct.key(),
        &[SEED_OP_AMM_POOL, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_series_pda(
    series_acct: &AccountInfo,
    series_id: u64,
    bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    let id_le = series_id.to_le_bytes();
    let b = [bump];
    verify_structured_pda_with_bump(
        series_acct.key(),
        &[SEED_NOTE_SERIES, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_series_auth_pda(
    auth_acct: &AccountInfo,
    series_id: u64,
    auth_bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    if auth_acct.data_len() != 0 {
        return Err(to_program_error(StructuredError::InvalidAccountSize));
    }
    let id_le = series_id.to_le_bytes();
    let b = [auth_bump];
    verify_structured_pda_with_bump(
        auth_acct.key(),
        &[SEED_SERIES_AUTH, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_note_receipt_pda(
    receipt_acct: &AccountInfo,
    series_key: &Pubkey,
    owner_key: &Pubkey,
    bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    let b = [bump];
    verify_structured_pda_with_bump(
        receipt_acct.key(),
        &[
            SEED_NOTE_RECEIPT,
            series_key.as_slice(),
            owner_key.as_slice(),
            b.as_slice(),
        ],
        program_id,
    )
}

#[inline(never)]
pub fn verify_series_mint_pda(
    mint_acct: &AccountInfo,
    series_id: u64,
    mint_bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    let id_le = series_id.to_le_bytes();
    let b = [mint_bump];
    verify_structured_pda_with_bump(
        mint_acct.key(),
        &[SEED_SERIES_RECEIPT_MINT, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_series_usdc_vault_pda(
    vault_acct: &AccountInfo,
    series_id: u64,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = series_id.to_le_bytes();
    verify_structured_pda_find(
        vault_acct.key(),
        &[SEED_SERIES_USDC_VAULT, id_le.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_fair_genesis_pda(
    auction_acct: &AccountInfo,
    auction_id: u64,
    bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    let id_le = auction_id.to_le_bytes();
    let b = [bump];
    verify_structured_pda_with_bump(
        auction_acct.key(),
        &[SEED_FAIR_GENESIS, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_auction_auth_pda(
    auth_acct: &AccountInfo,
    auction_id: u64,
    auth_bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    if auth_acct.data_len() != 0 {
        return Err(to_program_error(StructuredError::InvalidAccountSize));
    }
    let id_le = auction_id.to_le_bytes();
    let b = [auth_bump];
    verify_structured_pda_with_bump(
        auth_acct.key(),
        &[SEED_AUCTION_AUTH, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_genesis_bid_pda(
    bid_acct: &AccountInfo,
    auction_key: &Pubkey,
    bidder_key: &Pubkey,
    bid_seq: u32,
    bump: u8,
    program_id: &Pubkey,
) -> ProgramResult {
    let seq_le = bid_seq.to_le_bytes();
    let b = [bump];
    verify_structured_pda_with_bump(
        bid_acct.key(),
        &[
            SEED_GENESIS_BID,
            auction_key.as_slice(),
            bidder_key.as_slice(),
            seq_le.as_slice(),
            b.as_slice(),
        ],
        program_id,
    )
}

#[inline(never)]
pub fn verify_genesis_usdc_vault_pda(
    vault_acct: &AccountInfo,
    auction_id: u64,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = auction_id.to_le_bytes();
    verify_structured_pda_find(
        vault_acct.key(),
        &[SEED_GENESIS_USDC_VAULT, id_le.as_slice()],
        program_id,
    )
}

#[inline(never)]
pub fn verify_genesis_token_vault_pda(
    vault_acct: &AccountInfo,
    auction_id: u64,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = auction_id.to_le_bytes();
    verify_structured_pda_find(
        vault_acct.key(),
        &[SEED_GENESIS_TOKEN_VAULT, id_le.as_slice()],
        program_id,
    )
}

// ============================================================================
// SYSTEM PROGRAM & CLASSIC SPL (`Tokenkeg`) CPI WRAPPERS
// ============================================================================

/// Allocates a program-owned PDA (`<= 10_240 B`, including `8,192 B` `FairGenesisAuction`).
#[inline(never)]
pub fn allocate_structured_pda<'a>(
    payer: &'a AccountInfo,
    target_pda: &'a AccountInfo,
    system_program: &'a AccountInfo,
    program_id: &Pubkey,
    space: usize,
    signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    ensure_pda_allocated(
        payer,
        target_pda,
        system_program,
        program_id,
        space,
        signer_seeds,
    )
}

/// Ensures `series_auth_pda` (`0 B` data, `SystemProgram`-owned) holds sufficient lamports
/// to pay rent for downstream `meridian-clearing` `0x42` `MarginAccount` allocation on SBF.
#[inline(never)]
pub fn ensure_zero_data_auth_funded<'a>(
    payer: &'a AccountInfo,
    auth_pda: &'a AccountInfo,
    system_program: &'a AccountInfo,
    min_lamports: u64,
) -> ProgramResult {
    if auth_pda.data_len() != 0 {
        return Err(to_program_error(StructuredError::InvalidAccountSize));
    }
    #[cfg(target_os = "solana")]
    {
        if !auth_pda.is_owned_by(&SYSTEM_PROGRAM_ID) {
            return Err(ProgramError::IncorrectProgramId);
        }
        if system_program.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let cur = auth_pda.lamports();
        if cur < min_lamports {
            require_signer(payer)?;
            require_writable(payer)?;
            require_writable(auth_pda)?;
            let shortfall = min_lamports.saturating_sub(cur);
            pinocchio_system::instructions::Transfer {
                from: payer,
                to: auth_pda,
                lamports: shortfall,
            }
            .invoke()?;
        }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (payer, system_program, min_lamports);
        if !auth_pda.is_owned_by(&SYSTEM_PROGRAM_ID) {
            return Err(ProgramError::IncorrectProgramId);
        }
    }
    Ok(())
}

/// Computes the exact Solana rent-exempt minimum balance in pure integer arithmetic (`0` float ops,
/// `0` soft-float ELF symbols) from the live `Rent` sysvar (on SBF) or standard 2-year rent on host.
#[inline(never)]
pub fn rent_minimum_balance_integer(space: usize) -> Result<u64, ProgramError> {
    #[cfg(target_os = "solana")]
    {
        use pinocchio::sysvars::{
            rent::{Rent, ACCOUNT_STORAGE_OVERHEAD},
            Sysvar,
        };
        let rent = Rent::get()?;
        let bytes = ACCOUNT_STORAGE_OVERHEAD
            .checked_add(space as u64)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        let per_year = bytes
            .checked_mul(rent.lamports_per_byte_year)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        let threshold_bits = u64::from_le_bytes(rent.exemption_threshold.to_le_bytes());
        if threshold_bits == 0x4000_0000_0000_0000 {
            return per_year
                .checked_mul(2)
                .ok_or(ProgramError::ArithmeticOverflow);
        }
        let exp_biased = ((threshold_bits >> 52) & 0x7FF) as i32;
        let mantissa = (1u128 << 52) | ((threshold_bits & ((1u64 << 52) - 1)) as u128);
        let shift = exp_biased - 1023 - 52;
        let prod = (per_year as u128)
            .checked_mul(mantissa)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        let val = if shift >= 0 {
            prod.checked_shl(shift as u32)
                .ok_or(ProgramError::ArithmeticOverflow)?
        } else {
            let rshift = (-shift) as u32;
            if rshift >= 128 {
                0
            } else {
                prod >> rshift
            }
        };
        u64::try_from(val).map_err(|_| ProgramError::ArithmeticOverflow)
    }
    #[cfg(not(target_os = "solana"))]
    {
        let bytes = 128u64.saturating_add(space as u64);
        Ok(bytes.saturating_mul(3_480 * 2))
    }
}

/// Allocates (`82 B`) and initializes a Classic SPL (`Tokenkeg`) Mint PDA (`InitializeMint2`).
#[inline(never)]
pub fn ensure_spl_mint_initialized<'a>(
    payer: &'a AccountInfo,
    mint_pda: &'a AccountInfo,
    mint_authority: &Pubkey,
    decimals: u8,
    token_program: &'a AccountInfo,
    system_program: &'a AccountInfo,
    mint_signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    if mint_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) && mint_pda.data_len() >= SPL_TOKEN_MINT_LEN {
        let data = mint_pda.try_borrow_data()?;
        if data.get(45).copied() == Some(1) {
            return Ok(());
        }
    }
    #[cfg(target_os = "solana")]
    {
        require_signer(payer)?;
        require_writable(payer)?;
        require_writable(mint_pda)?;
        if system_program.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let rent = rent_minimum_balance_integer(SPL_TOKEN_MINT_LEN)?;
        let cur_lamports = mint_pda.lamports();
        let signer = [Signer::from(mint_signer_seeds)];
        if cur_lamports == 0 && mint_pda.data_len() == 0 {
            pinocchio_system::instructions::CreateAccount {
                from: payer,
                to: mint_pda,
                lamports: rent,
                space: SPL_TOKEN_MINT_LEN as u64,
                owner: &SPL_TOKEN_PROGRAM_ID,
            }
            .invoke_signed(&signer)?;
        } else if !mint_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) {
            if !mint_pda.is_owned_by(&SYSTEM_PROGRAM_ID) {
                return Err(ProgramError::IncorrectProgramId);
            }
            let shortfall = rent.saturating_sub(cur_lamports);
            if shortfall > 0 {
                pinocchio_system::instructions::Transfer {
                    from: payer,
                    to: mint_pda,
                    lamports: shortfall,
                }
                .invoke()?;
            }
            pinocchio_system::instructions::Allocate {
                account: mint_pda,
                space: SPL_TOKEN_MINT_LEN as u64,
            }
            .invoke_signed(&signer)?;
            pinocchio_system::instructions::Assign {
                account: mint_pda,
                owner: &SPL_TOKEN_PROGRAM_ID,
            }
            .invoke_signed(&signer)?;
        }
        pinocchio_token::instructions::InitializeMint2 {
            mint: mint_pda,
            decimals,
            mint_authority,
            freeze_authority: None,
        }
        .invoke()
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (payer, system_program, mint_signer_seeds);
        if !mint_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) || mint_pda.data_len() < SPL_TOKEN_MINT_LEN
        {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut data = mint_pda.try_borrow_mut_data()?;
        data[0..4].copy_from_slice(&1u32.to_le_bytes());
        data[4..36].copy_from_slice(mint_authority);
        data[36..44].copy_from_slice(&0u64.to_le_bytes());
        data[44] = decimals;
        data[45] = 1;
        Ok(())
    }
}

/// Allocates (`165 B`) and initializes a Classic SPL (`Tokenkeg`) Token Account PDA (`InitializeAccount3`).
#[inline(never)]
pub fn init_spl_token_pda<'a>(
    payer: &'a AccountInfo,
    vault_pda: &'a AccountInfo,
    mint: &'a AccountInfo,
    authority_key: &Pubkey,
    token_program: &'a AccountInfo,
    system_program: &'a AccountInfo,
    signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    ensure_spl_token_pda_initialized(
        payer,
        vault_pda,
        mint,
        authority_key,
        token_program,
        system_program,
        signer_seeds,
    )?;
    #[cfg(not(target_os = "solana"))]
    {
        verify_token_program(token_program)?;
        if !vault_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID)
            || vault_pda.data_len() < SPL_TOKEN_ACCOUNT_LEN
        {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut data = vault_pda.try_borrow_mut_data()?;
        if data[108] == 0 {
            data[0..32].copy_from_slice(mint.key());
            data[32..64].copy_from_slice(authority_key);
            data[64..72].copy_from_slice(&0u64.to_le_bytes());
            data[108] = 1;
        }
    }
    Ok(())
}

#[cfg(not(target_os = "solana"))]
#[inline(always)]
fn host_spl_delta_transfer(from: &AccountInfo, to: &AccountInfo, amount: u64) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    if !from.is_writable() || !to.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if from.key() == to.key() {
        return Err(ProgramError::AccountBorrowFailed);
    }
    {
        let mut from_data = from.try_borrow_mut_data()?;
        if from_data.len() >= SPL_TOKEN_AMOUNT_OFFSET + 8 {
            let s = &from_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8];
            let bal = u64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
            let next = bal
                .checked_sub(amount)
                .ok_or(ProgramError::InsufficientFunds)?;
            from_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8]
                .copy_from_slice(&next.to_le_bytes());
        }
    }
    {
        let mut to_data = to.try_borrow_mut_data()?;
        if to_data.len() >= SPL_TOKEN_AMOUNT_OFFSET + 8 {
            let s = &to_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8];
            let bal = u64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
            let next = bal
                .checked_add(amount)
                .ok_or(ProgramError::ArithmeticOverflow)?;
            to_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8]
                .copy_from_slice(&next.to_le_bytes());
        }
    }
    Ok(())
}

/// Transfers `amount` SPL tokens from a user wallet (`authority` must sign).
#[inline(never)]
pub fn spl_transfer_from_user<'a>(
    user_token: &'a AccountInfo,
    vault_token: &'a AccountInfo,
    user_authority: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
) -> ProgramResult {
    transfer_tokens_from_user(
        user_token,
        vault_token,
        user_authority,
        token_program,
        amount,
    )
}

/// Transfers `amount` SPL tokens from a vault owned by a PDA (`signer_seeds`).
#[inline(never)]
pub fn spl_transfer_signed<'a>(
    from_vault: &'a AccountInfo,
    to_token: &'a AccountInfo,
    authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    require_writable(from_vault)?;
    require_writable(to_token)?;
    if amount == 0 {
        return Ok(());
    }
    let signer = [Signer::from(signer_seeds)];
    pinocchio_token::instructions::Transfer {
        from: from_vault,
        to: to_token,
        authority: authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    {
        let (f_mint, f_owner) = read_spl_token_mint_and_owner(from_vault)?;
        let (t_mint, _) = read_spl_token_mint_and_owner(to_token)?;
        if f_mint != t_mint || &f_owner != authority_pda.key() {
            return Err(ProgramError::InvalidAccountData);
        }
        host_spl_delta_transfer(from_vault, to_token, amount)?;
    }
    Ok(())
}

/// Mints `amount` Classic SPL receipt tokens to `dest_ata` signed by `mint_authority_pda`.
#[inline(never)]
pub fn spl_mint_to_signed<'a>(
    mint: &'a AccountInfo,
    dest_ata: &'a AccountInfo,
    mint_authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    require_writable(mint)?;
    require_writable(dest_ata)?;
    if amount == 0 {
        return Ok(());
    }
    let signer = [Signer::from(signer_seeds)];
    pinocchio_token::instructions::MintTo {
        mint,
        account: dest_ata,
        mint_authority: mint_authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    {
        if !mint.is_owned_by(&SPL_TOKEN_PROGRAM_ID) || mint.data_len() < SPL_TOKEN_MINT_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        let (ata_mint, _) = read_spl_token_mint_and_owner(dest_ata)?;
        if &ata_mint != mint.key() {
            return Err(ProgramError::InvalidAccountData);
        }
        {
            let mut m_data = mint.try_borrow_mut_data()?;
            if m_data[0] != 1 || &m_data[4..36] != mint_authority_pda.key() {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            let sup = u64::from_le_bytes([
                m_data[36], m_data[37], m_data[38], m_data[39], m_data[40], m_data[41], m_data[42],
                m_data[43],
            ]);
            let next_sup = sup
                .checked_add(amount)
                .ok_or(ProgramError::ArithmeticOverflow)?;
            m_data[36..44].copy_from_slice(&next_sup.to_le_bytes());
        }
        {
            let mut a_data = dest_ata.try_borrow_mut_data()?;
            let s = &a_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8];
            let bal = u64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
            let next_bal = bal
                .checked_add(amount)
                .ok_or(ProgramError::ArithmeticOverflow)?;
            a_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8]
                .copy_from_slice(&next_bal.to_le_bytes());
        }
    }
    Ok(())
}

/// Burns `amount` Classic SPL receipt tokens from `user_ata` (`user_authority` signs).
#[inline(never)]
pub fn spl_burn_user<'a>(
    user_ata: &'a AccountInfo,
    mint: &'a AccountInfo,
    user_authority: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
) -> ProgramResult {
    verify_token_program(token_program)?;
    require_signer(user_authority)?;
    require_writable(user_ata)?;
    require_writable(mint)?;
    if amount == 0 {
        return Ok(());
    }
    pinocchio_token::instructions::Burn {
        account: user_ata,
        mint,
        authority: user_authority,
        amount,
    }
    .invoke()?;

    #[cfg(not(target_os = "solana"))]
    {
        if !mint.is_owned_by(&SPL_TOKEN_PROGRAM_ID) || mint.data_len() < SPL_TOKEN_MINT_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(user_ata)?;
        if &ata_mint != mint.key() || &ata_owner != user_authority.key() {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        {
            let mut a_data = user_ata.try_borrow_mut_data()?;
            let s = &a_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8];
            let bal = u64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
            let next_bal = bal
                .checked_sub(amount)
                .ok_or(ProgramError::InsufficientFunds)?;
            a_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8]
                .copy_from_slice(&next_bal.to_le_bytes());
        }
        {
            let mut m_data = mint.try_borrow_mut_data()?;
            let sup = u64::from_le_bytes([
                m_data[36], m_data[37], m_data[38], m_data[39], m_data[40], m_data[41], m_data[42],
                m_data[43],
            ]);
            let next_sup = sup
                .checked_sub(amount)
                .ok_or(ProgramError::InsufficientFunds)?;
            m_data[36..44].copy_from_slice(&next_sup.to_le_bytes());
        }
    }
    Ok(())
}

// ============================================================================
// `meridian-clearing` (`meridian-program`) CPI HELPERS VIA `series_auth_pda`
// ============================================================================

#[cfg(not(target_os = "solana"))]
struct HostSignerOverride {
    hdr: *mut RawSvmAccountHeader,
    prev_signer: u8,
}

#[cfg(not(target_os = "solana"))]
impl HostSignerOverride {
    unsafe fn activate(acct: &AccountInfo) -> Self {
        let ptr =
            unsafe { core::mem::transmute_copy::<AccountInfo, *mut RawSvmAccountHeader>(acct) };
        let prev = unsafe { (*ptr).is_signer };
        unsafe { (*ptr).is_signer = 1 };
        Self {
            hdr: ptr,
            prev_signer: prev,
        }
    }
}

#[cfg(not(target_os = "solana"))]
impl Drop for HostSignerOverride {
    fn drop(&mut self) {
        unsafe {
            (*self.hdr).is_signer = self.prev_signer;
        }
    }
}

/// Invokes `meridian-clearing` `0x42 DepositOrWithdrawMargin` signed by zero-data `series_auth_pda`.
/// Note: `amount >= 1` is enforced (`0x42` rejects `amount == 0`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn cpi_clearing_deposit_or_withdraw_margin<'a>(
    program_id: &Pubkey,
    clearing_program: &'a AccountInfo,
    series_auth_pda: &'a AccountInfo,
    global_config: &'a AccountInfo,
    series_margin_pda: &'a AccountInfo,
    series_usdc_vault: &'a AccountInfo,
    insurance_vault: &'a AccountInfo,
    token_program: &'a AccountInfo,
    system_program_opt: Option<&'a AccountInfo>,
    series_id: u64,
    auth_bump: u8,
    is_deposit: bool,
    amount: u64,
) -> ProgramResult {
    if clearing_program.key() != &meridian_svm::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if amount == 0 {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    verify_series_auth_pda(series_auth_pda, series_id, auth_bump, program_id)?;

    let args = CollateralArgs {
        is_deposit: u8::from(is_deposit),
        asset_id: ASSET_USDC,
        amount,
    };
    let mut ix_data = [0u8; 13];
    let n = encode_instruction_with_opcode(
        InstructionOpcode::DepositOrWithdrawMargin,
        &args,
        &mut ix_data[..11],
    )
    .map_err(|e| ProgramError::Custom(e as u32))?;
    // Trailing subaccount_id = 0u16 LE
    ix_data[n] = 0;
    ix_data[n + 1] = 0;

    #[cfg(target_os = "solana")]
    {
        let id_le = series_id.to_le_bytes();
        let bump_b = [auth_bump];
        let auth_seeds = [
            Seed::from(SEED_SERIES_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(bump_b.as_slice()),
        ];
        let signer = [Signer::from(&auth_seeds)];
        if let Some(sys_prog) = system_program_opt {
            let metas = [
                AccountMeta::writable_signer(series_auth_pda.key()),
                AccountMeta::writable(global_config.key()),
                AccountMeta::writable(series_margin_pda.key()),
                AccountMeta::writable(series_usdc_vault.key()),
                AccountMeta::writable(insurance_vault.key()),
                AccountMeta::readonly(token_program.key()),
                AccountMeta::readonly(sys_prog.key()),
            ];
            let ix = Instruction {
                program_id: clearing_program.key(),
                accounts: &metas,
                data: &ix_data,
            };
            pinocchio::cpi::invoke_signed(
                &ix,
                &[
                    series_auth_pda,
                    global_config,
                    series_margin_pda,
                    series_usdc_vault,
                    insurance_vault,
                    token_program,
                    sys_prog,
                ],
                &signer,
            )
        } else {
            let metas = [
                AccountMeta::readonly_signer(series_auth_pda.key()),
                AccountMeta::from(global_config),
                AccountMeta::writable(series_margin_pda.key()),
                AccountMeta::writable(series_usdc_vault.key()),
                AccountMeta::writable(insurance_vault.key()),
                AccountMeta::readonly(token_program.key()),
            ];
            let ix = Instruction {
                program_id: clearing_program.key(),
                accounts: &metas,
                data: &ix_data,
            };
            pinocchio::cpi::invoke_signed(
                &ix,
                &[
                    series_auth_pda,
                    global_config,
                    series_margin_pda,
                    series_usdc_vault,
                    insurance_vault,
                    token_program,
                ],
                &signer,
            )
        }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = system_program_opt;
        let _guard = unsafe { HostSignerOverride::activate(series_auth_pda) };
        let accts = [
            series_auth_pda.clone(),
            global_config.clone(),
            series_margin_pda.clone(),
            series_usdc_vault.clone(),
            insurance_vault.clone(),
            token_program.clone(),
        ];
        meridian_svm::process_instruction(clearing_program.key(), &accts, &ix_data)
    }
}

/// Invokes `meridian-clearing` `0x4C TradeOrSettleOptionSeries` signed by `series_auth_pda`.
///
/// Exact `0x4C` account layout:
/// `[0] GlobalConfig (R)`, `[1] series_auth_pda (S)`, `[2] OptionSeriesState (W)`,
/// `[3] MarketRiskLedger (R)`, `[4] CorrelationClusterState (W)`, followed by optional `extra_accounts`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn cpi_clearing_trade_or_settle_option_series<'a>(
    program_id: &Pubkey,
    clearing_program: &'a AccountInfo,
    global_config: &'a AccountInfo,
    series_auth_pda: &'a AccountInfo,
    option_series_pda: &'a AccountInfo,
    market_risk_ledger_pda: &'a AccountInfo,
    correlation_cluster_pda: &'a AccountInfo,
    extra_accounts: &[&'a AccountInfo],
    series_id: u64,
    auth_bump: u8,
    args: &TradeOrSettleOptionSeriesArgs,
) -> ProgramResult {
    if clearing_program.key() != &meridian_svm::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    verify_series_auth_pda(series_auth_pda, series_id, auth_bump, program_id)?;

    let mut ix_data = [0u8; 33];
    let n = encode_instruction_with_opcode(
        InstructionOpcode::TradeOrSettleOptionSeries,
        args,
        &mut ix_data,
    )
    .map_err(|e| ProgramError::Custom(e as u32))?;

    #[cfg(target_os = "solana")]
    {
        const UNINIT_META: core::mem::MaybeUninit<AccountMeta<'_>> =
            core::mem::MaybeUninit::uninit();
        let mut metas = [UNINIT_META; 16];
        let mut infos: [&AccountInfo; 16] = [series_auth_pda; 16];
        let mut count = 0usize;

        let base = [
            (global_config, AccountMeta::readonly(global_config.key())),
            (
                series_auth_pda,
                AccountMeta::readonly_signer(series_auth_pda.key()),
            ),
            (
                option_series_pda,
                AccountMeta::writable(option_series_pda.key()),
            ),
            (
                market_risk_ledger_pda,
                AccountMeta::readonly(market_risk_ledger_pda.key()),
            ),
            (
                correlation_cluster_pda,
                AccountMeta::writable(correlation_cluster_pda.key()),
            ),
        ];
        for (info, meta) in base {
            metas[count].write(meta);
            infos[count] = info;
            count += 1;
        }
        for &ext in extra_accounts {
            if count >= 16 {
                return Err(ProgramError::InvalidArgument);
            }
            metas[count].write(AccountMeta::from(ext));
            infos[count] = ext;
            count += 1;
        }
        let meta_slice =
            unsafe { core::slice::from_raw_parts(metas.as_ptr() as *const AccountMeta<'_>, count) };
        let ix = Instruction {
            program_id: clearing_program.key(),
            accounts: meta_slice,
            data: &ix_data[..n],
        };
        let id_le = series_id.to_le_bytes();
        let bump_b = [auth_bump];
        let auth_seeds = [
            Seed::from(SEED_SERIES_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(bump_b.as_slice()),
        ];
        let signer = [Signer::from(&auth_seeds)];
        pinocchio::cpi::slice_invoke_signed(&ix, &infos[..count], &signer)
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _guard = unsafe { HostSignerOverride::activate(series_auth_pda) };
        let mut accts = [
            global_config.clone(),
            series_auth_pda.clone(),
            option_series_pda.clone(),
            market_risk_ledger_pda.clone(),
            correlation_cluster_pda.clone(),
            series_auth_pda.clone(),
            series_auth_pda.clone(),
            series_auth_pda.clone(),
        ];
        let mut count = 5usize;
        for &ext in extra_accounts {
            if count >= 8 {
                return Err(ProgramError::InvalidArgument);
            }
            accts[count] = ext.clone();
            count += 1;
        }
        meridian_svm::process_instruction(clearing_program.key(), &accts[..count], &ix_data[..n])
    }
}

// ============================================================================
// ED25519 SIGNATURE & PYTH LAZER VERIFICATION HELPERS (`0xFFFF`)
// ============================================================================

/// Verifies a Pyth Lazer feed update via `Sysvar1nstructions` (`0xFFFF`) and enforces
/// `[P0-3]` freshness bounds (`[now_ts_s - 60, now_ts_s + 30]`).
#[inline(never)]
pub fn verify_lazer_oracle_batch(
    sysvar_ix_account: &AccountInfo,
    lazer_storage_account: &AccountInfo,
    ed25519_ix_idx: u8,
    expected_storage_key: &[u8; 32],
    now_ts_s: i64,
) -> Result<VerifiedLazerBatch, ProgramError> {
    let batch = verify_pyth_lazer_batch_ed25519(
        sysvar_ix_account,
        lazer_storage_account,
        ed25519_ix_idx,
        expected_storage_key,
        now_ts_s,
    )?;
    let feed_ts_s = i64::try_from(batch.timestamp_us / 1_000_000)
        .map_err(|_| to_program_error(StructuredError::InvalidOracleAttestation))?;
    if feed_ts_s <= 0
        || feed_ts_s > now_ts_s.saturating_add(MAX_LAZER_FUTURE_SKEW_S)
        || now_ts_s.saturating_sub(feed_ts_s) > MAX_LAZER_STALENESS_S
    {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    Ok(batch)
}

/// Verifies a bilateral Ed25519 Maker RFQ quote (`StructuredRfqQuoteMsg`, 184 B)
/// inside `Ed25519SigVerify` via `Sysvar1nstructions` (`0xFFFF`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn verify_maker_rfq_ed25519(
    sysvar_ix_account: &AccountInfo,
    rfq_ed25519_ix: u8,
    expected_program_id: &[u8; 32],
    expected_series: &[u8; 32],
    expected_taker: &[u8; 32],
    expected_side: u8,
    requested_shares: u64,
    now_ts_s: i64,
    min_replay_nonce: u64,
) -> Result<(Pubkey, StructuredRfqQuoteMsg), ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(to_program_error(StructuredError::InvalidRfqQuote));
    }
    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, rfq_ed25519_ix as u16)?;
    let (signer_pubkey, message, _sig) = verify_ed25519_entry(ed_ix_data, 0)?;

    let msg = StructuredRfqQuoteMsg::decode(message).map_err(to_program_error)?;
    if &msg.maker_pubkey != signer_pubkey {
        return Err(to_program_error(StructuredError::InvalidRfqQuote));
    }
    let _spread = validate_rfq_quote_msg(
        &msg,
        expected_program_id,
        expected_series,
        expected_taker,
        expected_side,
        requested_shares,
        now_ts_s,
        min_replay_nonce,
    )
    .map_err(to_program_error)?;

    Ok((*signer_pubkey, msg))
}

/// Build the canonical 176-byte Fair-Genesis TEE VRF close attestation message binding
/// `(auction_pda, vrf_close_slot, sum_tree_root, histogram_hash, commit_chain_hash,
///   root_bid_count, root_total_escrow_micro, below_floor_escrow_micro)`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn build_genesis_vrf_close_msg(
    auction_key: &[u8; 32],
    vrf_close_slot: u64,
    sum_tree_root: &[u8; 32],
    histogram_hash: &[u8; 32],
    commit_chain_hash: &[u8; 32],
    root_bid_count: u64,
    root_total_escrow_micro: u64,
    below_floor_escrow_micro: u64,
) -> [u8; GENESIS_VRF_MSG_LEN] {
    let mut msg = [0u8; GENESIS_VRF_MSG_LEN];
    msg[0..16].copy_from_slice(GENESIS_VRF_DOMAIN_PREFIX);
    msg[16..48].copy_from_slice(auction_key);
    msg[48..56].copy_from_slice(&vrf_close_slot.to_le_bytes());
    msg[56..88].copy_from_slice(sum_tree_root);
    msg[88..120].copy_from_slice(histogram_hash);
    msg[120..152].copy_from_slice(commit_chain_hash);
    msg[152..160].copy_from_slice(&root_bid_count.to_le_bytes());
    msg[160..168].copy_from_slice(&root_total_escrow_micro.to_le_bytes());
    msg[168..176].copy_from_slice(&below_floor_escrow_micro.to_le_bytes());
    msg
}

/// Verifies an M-of-5 TEE VRF close attestation (`176 B`) inside `Ed25519SigVerify` (`0xFFFF`) for `0x8B`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn verify_tee_vrf_close_ed25519(
    sysvar_ix_account: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    quorum_threshold: u8,
    expected_auction_key: &[u8; 32],
    expected_vrf_close_slot: u64,
    expected_sum_tree_root: &[u8; 32],
    expected_histogram_hash: &[u8; 32],
    expected_commit_chain_hash: &[u8; 32],
    expected_root_bid_count: u64,
    expected_root_total_escrow_micro: u64,
    expected_below_floor_escrow_micro: u64,
) -> Result<u8, ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    if ed_ix_data.len() < 2 {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    let num_sigs = ed_ix_data[0];
    let req_quorum = quorum_threshold.clamp(1, 5);
    if num_sigs < req_quorum || num_sigs > 5 {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    let mut signer_mask = 0u8;
    let mut s_i = 0u8;
    while s_i < num_sigs {
        let (pk, msg, _sig) = verify_ed25519_entry(ed_ix_data, s_i)?;
        if msg.len() != GENESIS_VRF_MSG_LEN
            || &msg[0..16] != GENESIS_VRF_DOMAIN_PREFIX
            || &msg[16..48] != expected_auction_key
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let msg_slot = u64::from_le_bytes([
            msg[48], msg[49], msg[50], msg[51], msg[52], msg[53], msg[54], msg[55],
        ]);
        let msg_bid_count = u64::from_le_bytes([
            msg[152], msg[153], msg[154], msg[155], msg[156], msg[157], msg[158], msg[159],
        ]);
        let msg_escrow = u64::from_le_bytes([
            msg[160], msg[161], msg[162], msg[163], msg[164], msg[165], msg[166], msg[167],
        ]);
        let msg_below_floor = u64::from_le_bytes([
            msg[168], msg[169], msg[170], msg[171], msg[172], msg[173], msg[174], msg[175],
        ]);
        if msg_slot != expected_vrf_close_slot
            || &msg[56..88] != expected_sum_tree_root
            || &msg[88..120] != expected_histogram_hash
            || &msg[120..152] != expected_commit_chain_hash
            || msg_bid_count != expected_root_bid_count
            || msg_escrow != expected_root_total_escrow_micro
            || msg_below_floor != expected_below_floor_escrow_micro
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }

        let mut found_bit: Option<u8> = None;
        let mut t = 0usize;
        while t < 5 {
            if &tee_enclave_signers[t] == pk && *pk != [0u8; 32] {
                found_bit = Some(t as u8);
                break;
            }
            t += 1;
        }
        let bit = found_bit.ok_or_else(|| to_program_error(StructuredError::UnauthorizedCaller))?;
        let flag = 1u8 << bit;
        if (signer_mask & flag) != 0 {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        signer_mask |= flag;
        s_i += 1;
    }

    if (signer_mask.count_ones() as u8) < req_quorum {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }
    Ok(signer_mask)
}

/// Verifies a 3-of-5 TEE DCR credit-event Ed25519 quorum attestation inside
/// `Ed25519SigVerify` (`0xFFFF`) via `Sysvar1nstructions` for `0x83 action == 3` (`TEMPLATE_CLN`).
///
/// Message layout (`89 B` exact):
/// `b"MERIDIAN_CLN_DCR" (16 B) || program_id (32 B) || series_pda (32 B) || event_ts_s (i64 LE, 8 B) || default_flag (u8, 1 B)`.
///
/// Returns `(verified_signer_count, event_ts_s, default_flag)`.
#[inline(never)]
pub fn verify_cln_dcr_ed25519(
    sysvar_ix_account: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    quorum_threshold: u8,
    expected_program_id: &[u8; 32],
    expected_series_key: &[u8; 32],
    now_ts_s: i64,
) -> Result<(u8, i64, u8), ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(to_program_error(StructuredError::InvalidOracleAttestation));
    }
    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    if ed_ix_data.len() < 2 {
        return Err(to_program_error(StructuredError::QuorumNotMet));
    }
    let num_sigs = ed_ix_data[0];
    let req_quorum = quorum_threshold.clamp(CLN_DCR_QUORUM_REQUIRED, CLN_DCR_COMMITTEE_SIZE);
    if num_sigs < req_quorum || num_sigs > CLN_DCR_COMMITTEE_SIZE {
        return Err(to_program_error(StructuredError::QuorumNotMet));
    }

    let mut signer_mask = 0u8;
    let mut attested_ts_s = 0i64;
    let mut attested_default_flag = 0u8;
    let mut s_i = 0u8;
    while s_i < num_sigs {
        let (pk, msg, _sig) = verify_ed25519_entry(ed_ix_data, s_i)?;
        if msg.len() != CLN_DCR_MSG_LEN
            || &msg[0..16] != CLN_DCR_DOMAIN_PREFIX
            || &msg[16..48] != expected_program_id
            || &msg[48..80] != expected_series_key
        {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        let msg_ts_s = i64::from_le_bytes([
            msg[80], msg[81], msg[82], msg[83], msg[84], msg[85], msg[86], msg[87],
        ]);
        let msg_default_flag = msg[88];
        if msg_default_flag > 1 || msg_ts_s <= 0 || msg_ts_s > now_ts_s.saturating_add(300) {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }
        if s_i == 0 {
            attested_ts_s = msg_ts_s;
            attested_default_flag = msg_default_flag;
        } else if msg_ts_s != attested_ts_s || msg_default_flag != attested_default_flag {
            return Err(to_program_error(StructuredError::InvalidOracleAttestation));
        }

        let mut found_bit: Option<u8> = None;
        let mut t = 0usize;
        while t < 5 {
            if &tee_enclave_signers[t] == pk && *pk != [0u8; 32] {
                found_bit = Some(t as u8);
                break;
            }
            t += 1;
        }
        let bit = found_bit.ok_or_else(|| to_program_error(StructuredError::UnauthorizedCaller))?;
        let flag = 1u8 << bit;
        if (signer_mask & flag) != 0 {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        signer_mask |= flag;
        s_i += 1;
    }

    let verified_count = signer_mask.count_ones() as u8;
    if verified_count < req_quorum {
        return Err(to_program_error(StructuredError::QuorumNotMet));
    }
    Ok((verified_count, attested_ts_s, attested_default_flag))
}
