//! Stack-allocated SPL Token (`pinocchio-token`) and System Program (`pinocchio-system`)
//! Cross-Program Invocation (CPI) wrappers for Project MERIDIAN.
//!
//! Zero heap allocations (`0` bytes heap). On SBF (`target_os = "solana"`), executes
//! `sol_invoke_signed_c` via `pinocchio-token`. On host `x86_64` (`not(target_os = "solana")`),
//! validates `pinocchio` borrow flags & account keys via `Transfer::invoke_signed` AND
//! atomically updates the 165-byte SPL `TokenAccount` balance (`offset 64..72`) in-place so
//! host E2E tests verify exact token conservation to 1 micro-unit.

#[cfg(target_os = "solana")]
use meridian_core::SEED_SOL_VAULT;
use meridian_core::{SEED_GLOBAL_CONFIG, SEED_MARKET_STATE, SEED_MARKET_VAULT, SEED_VAULT_POOL};
use pinocchio::{
    account_info::AccountInfo,
    instruction::{Seed, Signer},
    program_error::ProgramError,
    pubkey::Pubkey,
    ProgramResult,
};
use pinocchio_token::instructions::{Burn, MintTo, Transfer};

/// Minimum rent-exempt lamports floor (`890,880` lamports for a 0-byte account) to prevent rent-drain attacks (`[P0-10]`).
pub const RENT_EXEMPT_LAMPORTS_FLOOR: u64 = 890_880;

/// Reclaim 100% of rent lamports from a drained `program_id`-owned PDA back to `recipient`,
/// zeroing its 8-byte discriminator (and reallocating to 0 bytes on SBF) to defeat revival attacks (`[P0-7]`).
#[inline(never)]
pub fn close_pda_account(
    target_pda: &AccountInfo,
    recipient: &AccountInfo,
    program_id: &Pubkey,
) -> ProgramResult {
    if !target_pda.is_owned_by(program_id) || !target_pda.is_writable() || !recipient.is_writable()
    {
        return Err(ProgramError::InvalidAccountData);
    }
    if target_pda.key() == recipient.key() {
        return Err(ProgramError::InvalidArgument);
    }
    // Zero the discriminator (and full small buffer) before draining lamports to prevent same-tx revival
    {
        let mut data = target_pda.try_borrow_mut_data()?;
        let clear_len = data.len().min(64);
        if let Some(dst) = data.get_mut(..clear_len) {
            dst.fill(0);
        }
    }
    let lamports = target_pda.lamports();
    if lamports > 0 {
        let mut dst = recipient.try_borrow_mut_lamports()?;
        let mut src = target_pda.try_borrow_mut_lamports()?;
        *dst = dst
            .checked_add(lamports)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        *src = 0;
    }
    #[cfg(target_os = "solana")]
    {
        let _ = target_pda.realloc(0, false);
        unsafe { target_pda.assign(&SYSTEM_PROGRAM_ID) };
    }
    Ok(())
}

/// Canonical SPL Token Program ID (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`).
pub const SPL_TOKEN_PROGRAM_ID: Pubkey = pinocchio_token::ID;

/// Canonical System Program ID (`11111111111111111111111111111111`).
pub const SYSTEM_PROGRAM_ID: Pubkey = pinocchio_system::ID;

/// Byte size of a standard SPL Token account (`165 bytes`).
pub const SPL_TOKEN_ACCOUNT_LEN: usize = 165;

/// Byte offset of `amount: u64` inside a standard 165-byte SPL Token account.
pub const SPL_TOKEN_AMOUNT_OFFSET: usize = 64;

/// Byte size of a standard SPL Token Mint (`82 bytes`).
pub const SPL_MINT_LEN: usize = 82;

/// Byte offset of `supply: u64` inside an 82-byte SPL Token Mint.
pub const SPL_MINT_SUPPLY_OFFSET: usize = 36;

/// Byte offset of `decimals: u8` inside an 82-byte SPL Token Mint.
pub const SPL_MINT_DECIMALS_OFFSET: usize = 44;

/// Byte offset of `is_initialized: u8` inside an 82-byte SPL Token Mint.
pub const SPL_MINT_INITIALIZED_OFFSET: usize = 45;

/// Maximum per-transaction account data growth permitted by Solana SVM (`10 KB`).
#[cfg(target_os = "solana")]
const MAX_PERMITTED_REALLOC_STEP: usize = 10_240;

/// Linearly scans `accounts` for the first `AccountInfo` matching `key` (`0` heap allocations).
#[inline(always)]
pub fn find_account_by_key<'a>(
    accounts: &'a [AccountInfo],
    key: &Pubkey,
) -> Option<&'a AccountInfo> {
    accounts.iter().find(|a| a.key() == key)
}

/// Computes the exact Solana rent-exempt minimum balance in pure integer arithmetic (`0` float ops,
/// `0` soft-float ELF symbols) from the live `Rent` sysvar.
#[cfg(target_os = "solana")]
#[inline(never)]
fn rent_minimum_balance_integer(space: usize) -> Result<u64, ProgramError> {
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
    // Canonical Solana exemption_threshold == 2.0 (IEEE-754 f64 bits `0x4000_0000_0000_0000`)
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

/// Allocates and assigns a `program_id`-owned PDA of `space` bytes via `SystemProgram` CPI on SBF,
/// handling both fresh (`lamports == 0`) and pre-funded (anti-griefing `Transfer + Allocate + Assign`)
/// PDAs. Returns `Ok(())` immediately if already owned by `program_id` with exact `space`.
#[inline(never)]
pub fn ensure_pda_allocated<'a>(
    payer: &'a AccountInfo,
    target_pda: &'a AccountInfo,
    system_program: &'a AccountInfo,
    program_id: &Pubkey,
    space: usize,
    signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    if target_pda.is_owned_by(program_id) && target_pda.data_len() == space {
        return Ok(());
    }
    #[cfg(target_os = "solana")]
    {
        if !payer.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
        if !payer.is_writable() || !target_pda.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        if system_program.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let rent = rent_minimum_balance_integer(space)?;
        let current_lamports = target_pda.lamports();
        let current_len = target_pda.data_len();
        let signer = [Signer::from(signer_seeds)];
        if current_lamports == 0 && current_len == 0 {
            pinocchio_system::instructions::CreateAccount {
                from: payer,
                to: target_pda,
                lamports: rent,
                space: space as u64,
                owner: program_id,
            }
            .invoke_signed(&signer)?;
            return Ok(());
        }
        if !target_pda.is_owned_by(program_id) {
            if !target_pda.is_owned_by(&SYSTEM_PROGRAM_ID) {
                return Err(ProgramError::IncorrectProgramId);
            }
            let shortfall = rent.saturating_sub(current_lamports);
            if shortfall > 0 {
                pinocchio_system::instructions::Transfer {
                    from: payer,
                    to: target_pda,
                    lamports: shortfall,
                }
                .invoke()?;
            }
            pinocchio_system::instructions::Allocate {
                account: target_pda,
                space: space as u64,
            }
            .invoke_signed(&signer)?;
            pinocchio_system::instructions::Assign {
                account: target_pda,
                owner: program_id,
            }
            .invoke_signed(&signer)?;
            return Ok(());
        }
        Err(ProgramError::InvalidAccountData)
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (payer, system_program, signer_seeds);
        Ok(())
    }
}

/// Incrementally allocates and grows a large `program_id`-owned PDA (such as `OrderbookSlab` at
/// `131,072 B`) in `10,240 B` SVM-permitted `realloc` steps.
///
/// Returns `Ok(true)` once `slab_pda` is owned by `program_id` and has reached `target_size`,
/// or `Ok(false)` after advancing one `10 KB` step so the caller can return `Ok(())` cleanly.
#[inline(never)]
pub fn ensure_slab_allocated_step<'a>(
    payer: &'a AccountInfo,
    slab_pda: &'a AccountInfo,
    system_program: &'a AccountInfo,
    program_id: &Pubkey,
    target_size: usize,
    signer_seeds: &[Seed<'_>],
) -> Result<bool, ProgramError> {
    if slab_pda.is_owned_by(program_id) && slab_pda.data_len() == target_size {
        // `[P0-11]`: If slab is still uninitialized (`disc == 0`) with a pinned step-1 payer in
        // `[8..40]`, enforce that ONLY the original payer can finalize initialization!
        let data = unsafe { slab_pda.borrow_data_unchecked() };
        if let (Some(disc), Some(pinned)) = (data.get(0..8), data.get(8..40)) {
            if disc == [0u8; 8] && pinned != [0u8; 32] && pinned != payer.key().as_slice() {
                return Err(ProgramError::Custom(
                    meridian_core::error::MeridianError::UnauthorizedCaller as u32,
                ));
            }
        }
        return Ok(true);
    }
    #[cfg(target_os = "solana")]
    {
        if !payer.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
        if !payer.is_writable() || !slab_pda.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        if system_program.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let full_rent = rent_minimum_balance_integer(target_size)?;
        if !slab_pda.is_owned_by(program_id) {
            if !slab_pda.is_owned_by(&SYSTEM_PROGRAM_ID) {
                return Err(ProgramError::IncorrectProgramId);
            }
            let initial_space = target_size.min(MAX_PERMITTED_REALLOC_STEP);
            let current_lamports = slab_pda.lamports();
            let signer = [Signer::from(signer_seeds)];
            if current_lamports == 0 && slab_pda.data_len() == 0 {
                pinocchio_system::instructions::CreateAccount {
                    from: payer,
                    to: slab_pda,
                    lamports: full_rent,
                    space: initial_space as u64,
                    owner: program_id,
                }
                .invoke_signed(&signer)?;
            } else {
                let shortfall = full_rent.saturating_sub(current_lamports);
                if shortfall > 0 {
                    pinocchio_system::instructions::Transfer {
                        from: payer,
                        to: slab_pda,
                        lamports: shortfall,
                    }
                    .invoke()?;
                }
                pinocchio_system::instructions::Allocate {
                    account: slab_pda,
                    space: initial_space as u64,
                }
                .invoke_signed(&signer)?;
                pinocchio_system::instructions::Assign {
                    account: slab_pda,
                    owner: program_id,
                }
                .invoke_signed(&signer)?;
            }
            // `[P0-11]`: Pin step-1 rent payer in `slab_pda[8..40]` (leaving `disc == 0` in `[0..8]`)
            // so no attacker can hijack steps 2..13 or steal rent!
            if initial_space >= 40 {
                let mut data = slab_pda.try_borrow_mut_data()?;
                if let Some(slot) = data.get_mut(8..40) {
                    slot.copy_from_slice(payer.key().as_slice());
                }
            }
            return Ok(initial_space == target_size);
        }

        let current_len = slab_pda.data_len();
        if current_len < target_size {
            // `[P0-11]`: Verify uninitialized slab belongs to the step-1 rent payer!
            {
                let data = slab_pda.try_borrow_data()?;
                let (Some(disc), Some(pinned)) = (data.get(0..8), data.get(8..40)) else {
                    return Err(ProgramError::Custom(
                        meridian_core::error::MeridianError::UnauthorizedCaller as u32,
                    ));
                };
                if disc != [0u8; 8] || pinned != payer.key().as_slice() {
                    return Err(ProgramError::Custom(
                        meridian_core::error::MeridianError::UnauthorizedCaller as u32,
                    ));
                }
            }
            let shortfall = full_rent.saturating_sub(slab_pda.lamports());
            if shortfall > 0 {
                pinocchio_system::instructions::Transfer {
                    from: payer,
                    to: slab_pda,
                    lamports: shortfall,
                }
                .invoke()?;
            }
            let next = current_len
                .saturating_add(MAX_PERMITTED_REALLOC_STEP)
                .min(target_size);
            slab_pda.realloc(next, false)?;
            return Ok(next == target_size);
        }
        Err(ProgramError::InvalidAccountData)
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (payer, system_program, signer_seeds);
        Ok(true)
    }
}

/// Allocates (`165 B`) and initializes an SPL Token Account PDA (`InitializeAccount3`) owned by
/// `authority_key` for `mint`. Returns `Ok(())` immediately if already owned by `SPL_TOKEN_PROGRAM_ID`
/// with `>= 165 B`.
#[inline(never)]
pub fn ensure_spl_token_pda_initialized<'a>(
    payer: &'a AccountInfo,
    vault_pda: &'a AccountInfo,
    mint: &'a AccountInfo,
    authority_key: &Pubkey,
    token_program: &'a AccountInfo,
    system_program: &'a AccountInfo,
    signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    if vault_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) && vault_pda.data_len() >= SPL_TOKEN_ACCOUNT_LEN
    {
        return Ok(());
    }
    #[cfg(target_os = "solana")]
    {
        verify_token_program(token_program)?;
        if !payer.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
        if !payer.is_writable() || !vault_pda.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        if system_program.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let rent = rent_minimum_balance_integer(SPL_TOKEN_ACCOUNT_LEN)?;
        let current_lamports = vault_pda.lamports();
        let signer = [Signer::from(signer_seeds)];
        if current_lamports == 0 && vault_pda.data_len() == 0 {
            pinocchio_system::instructions::CreateAccount {
                from: payer,
                to: vault_pda,
                lamports: rent,
                space: SPL_TOKEN_ACCOUNT_LEN as u64,
                owner: &SPL_TOKEN_PROGRAM_ID,
            }
            .invoke_signed(&signer)?;
        } else if !vault_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) {
            if !vault_pda.is_owned_by(&SYSTEM_PROGRAM_ID) {
                return Err(ProgramError::IncorrectProgramId);
            }
            let shortfall = rent.saturating_sub(current_lamports);
            if shortfall > 0 {
                pinocchio_system::instructions::Transfer {
                    from: payer,
                    to: vault_pda,
                    lamports: shortfall,
                }
                .invoke()?;
            }
            pinocchio_system::instructions::Allocate {
                account: vault_pda,
                space: SPL_TOKEN_ACCOUNT_LEN as u64,
            }
            .invoke_signed(&signer)?;
            pinocchio_system::instructions::Assign {
                account: vault_pda,
                owner: &SPL_TOKEN_PROGRAM_ID,
            }
            .invoke_signed(&signer)?;
        }
        pinocchio_token::instructions::InitializeAccount3 {
            account: vault_pda,
            mint,
            owner: authority_key,
        }
        .invoke()
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (
            payer,
            mint,
            authority_key,
            token_program,
            system_program,
            signer_seeds,
        );
        Ok(())
    }
}

/// Reads `(decimals, supply, mint_authority)` from an initialized 82-byte Classic SPL Mint (`Tokenkeg`).
#[inline(never)]
pub fn read_spl_mint_info(
    mint_acct: &AccountInfo,
) -> Result<(u8, u64, Option<Pubkey>), ProgramError> {
    if !mint_acct.is_owned_by(&SPL_TOKEN_PROGRAM_ID) {
        return Err(ProgramError::IncorrectProgramId);
    }
    let data = mint_acct.try_borrow_data()?;
    if data.len() != SPL_MINT_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let Some(&is_init) = data.get(SPL_MINT_INITIALIZED_OFFSET) else {
        return Err(ProgramError::InvalidAccountData);
    };
    if is_init != 1 {
        return Err(ProgramError::UninitializedAccount);
    }
    let Some(&decimals) = data.get(SPL_MINT_DECIMALS_OFFSET) else {
        return Err(ProgramError::InvalidAccountData);
    };
    let Some(sup_slice) = data.get(SPL_MINT_SUPPLY_OFFSET..SPL_MINT_SUPPLY_OFFSET + 8) else {
        return Err(ProgramError::InvalidAccountData);
    };
    let sup_arr: [u8; 8] = sup_slice
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    let supply = u64::from_le_bytes(sup_arr);
    let auth_flag = data
        .get(0..4)
        .and_then(|s| <[u8; 4]>::try_from(s).ok())
        .unwrap_or([0; 4]);
    let mint_auth = if u32::from_le_bytes(auth_flag) == 1 {
        let mut pk = [0u8; 32];
        if let Some(src) = data.get(4..36) {
            pk.copy_from_slice(src);
        }
        Some(pk)
    } else {
        None
    };
    Ok((decimals, supply, mint_auth))
}

/// Allocates (`82 B`) and initializes a Classic SPL Mint PDA (`InitializeMint2`) with `decimals`
/// and `mint_authority = authority_key`. On host, initializes the 82-byte mint buffer in-place if
/// `is_initialized == 0`.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub fn ensure_spl_mint_pda_initialized<'a>(
    payer: &'a AccountInfo,
    mint_pda: &'a AccountInfo,
    authority_key: &Pubkey,
    decimals: u8,
    token_program: &'a AccountInfo,
    system_program: &'a AccountInfo,
    mint_signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    if mint_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) && mint_pda.data_len() == SPL_MINT_LEN {
        let (is_init, existing_dec, existing_auth) = {
            let data = mint_pda.try_borrow_data()?;
            let init_b = data.get(SPL_MINT_INITIALIZED_OFFSET).copied().unwrap_or(0);
            let dec_b = data.get(SPL_MINT_DECIMALS_OFFSET).copied().unwrap_or(0);
            let mut auth = [0u8; 32];
            if let Some(src) = data.get(4..36) {
                auth.copy_from_slice(src);
            }
            (init_b, dec_b, auth)
        };
        if is_init == 1 {
            if existing_dec != decimals || &existing_auth != authority_key {
                return Err(ProgramError::InvalidAccountData);
            }
            return Ok(());
        }
    }
    #[cfg(target_os = "solana")]
    {
        if !payer.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
        if !payer.is_writable() || !mint_pda.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        if system_program.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let rent = rent_minimum_balance_integer(SPL_MINT_LEN)?;
        let current_lamports = mint_pda.lamports();
        let signer = [Signer::from(mint_signer_seeds)];
        if current_lamports == 0 && mint_pda.data_len() == 0 {
            pinocchio_system::instructions::CreateAccount {
                from: payer,
                to: mint_pda,
                lamports: rent,
                space: SPL_MINT_LEN as u64,
                owner: &SPL_TOKEN_PROGRAM_ID,
            }
            .invoke_signed(&signer)?;
        } else if !mint_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) {
            if !mint_pda.is_owned_by(&SYSTEM_PROGRAM_ID) {
                return Err(ProgramError::IncorrectProgramId);
            }
            let shortfall = rent.saturating_sub(current_lamports);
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
                space: SPL_MINT_LEN as u64,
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
            mint_authority: authority_key,
            freeze_authority: None,
        }
        .invoke()
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (payer, system_program, mint_signer_seeds);
        if !mint_pda.is_writable() || !mint_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut data = mint_pda.try_borrow_mut_data()?;
        if data.len() != SPL_MINT_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        if let Some(flag_dst) = data.get_mut(0..4) {
            flag_dst.copy_from_slice(&1u32.to_le_bytes());
        }
        if let Some(auth_dst) = data.get_mut(4..36) {
            auth_dst.copy_from_slice(authority_key);
        }
        if let Some(sup_dst) = data.get_mut(36..44) {
            sup_dst.copy_from_slice(&0u64.to_le_bytes());
        }
        if let Some(dec_dst) = data.get_mut(SPL_MINT_DECIMALS_OFFSET) {
            *dec_dst = decimals;
        }
        if let Some(init_dst) = data.get_mut(SPL_MINT_INITIALIZED_OFFSET) {
            *init_dst = 1;
        }
        Ok(())
    }
}

/// Allocates (`165 B`) and initializes an SPL Token Account PDA (`InitializeAccount3`) owned by
/// `authority_key` for `mint`, also validating `(mint, owner)` if already initialized.
#[inline(never)]
pub fn ensure_spl_account3_pda_initialized<'a>(
    payer: &'a AccountInfo,
    vault_pda: &'a AccountInfo,
    mint: &'a AccountInfo,
    authority_key: &Pubkey,
    token_program: &'a AccountInfo,
    system_program: &'a AccountInfo,
    signer_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    if vault_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) && vault_pda.data_len() >= SPL_TOKEN_ACCOUNT_LEN
    {
        let is_init = {
            let data = vault_pda.try_borrow_data()?;
            data.get(108).copied().unwrap_or(0)
        };
        if is_init == 1 {
            let (m, o) = crate::loader::read_spl_token_mint_and_owner(vault_pda)?;
            if &m != mint.key() || &o != authority_key {
                return Err(ProgramError::InvalidAccountData);
            }
            return Ok(());
        }
    }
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
        if !vault_pda.is_writable() || !vault_pda.is_owned_by(&SPL_TOKEN_PROGRAM_ID) {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut data = vault_pda.try_borrow_mut_data()?;
        if data.len() != SPL_TOKEN_ACCOUNT_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        if data.get(108).copied().unwrap_or(0) == 0 {
            if let Some(m_dst) = data.get_mut(0..32) {
                m_dst.copy_from_slice(mint.key());
            }
            if let Some(o_dst) = data.get_mut(32..64) {
                o_dst.copy_from_slice(authority_key);
            }
            if let Some(a_dst) = data.get_mut(64..72) {
                a_dst.copy_from_slice(&0u64.to_le_bytes());
            }
            if let Some(s_dst) = data.get_mut(108) {
                *s_dst = 1;
            }
        }
    }
    Ok(())
}

/// Initializes an already-allocated (`165 B`, `SPL_TOKEN_PROGRAM_ID`-owned, `state == 0`) SPL Token
/// account via `InitializeAccount3` for `(mint, owner_key)`. Used by `0x0B InitTrancheVault` so a
/// seeded non-SITG tranche can initialize `admin_receipt_ata` in the same transaction immediately
/// after `receipt_mint` is initialized on Solana SBF.
#[inline(never)]
pub fn initialize_spl_account3_existing<'a>(
    token_account: &'a AccountInfo,
    mint: &'a AccountInfo,
    owner_key: &Pubkey,
    token_program: &'a AccountInfo,
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !token_account.is_writable()
        || !token_account.is_owned_by(&SPL_TOKEN_PROGRAM_ID)
        || token_account.data_len() != SPL_TOKEN_ACCOUNT_LEN
    {
        return Err(ProgramError::InvalidAccountData);
    }
    let is_init = {
        let data = token_account.try_borrow_data()?;
        data.get(108).copied().unwrap_or(0)
    };
    if is_init != 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    #[cfg(target_os = "solana")]
    {
        pinocchio_token::instructions::InitializeAccount3 {
            account: token_account,
            mint,
            owner: owner_key,
        }
        .invoke()
    }
    #[cfg(not(target_os = "solana"))]
    {
        let mut data = token_account.try_borrow_mut_data()?;
        if let Some(m_dst) = data.get_mut(0..32) {
            m_dst.copy_from_slice(mint.key());
        }
        if let Some(o_dst) = data.get_mut(32..64) {
            o_dst.copy_from_slice(owner_key);
        }
        if let Some(a_dst) = data.get_mut(64..72) {
            a_dst.copy_from_slice(&0u64.to_le_bytes());
        }
        if let Some(s_dst) = data.get_mut(108) {
            *s_dst = 1;
        }
        Ok(())
    }
}

/// Verifies that `token_program` matches the canonical SPL Token Program ID.
#[inline(always)]
pub fn verify_token_program(token_program: &AccountInfo) -> ProgramResult {
    if token_program.key() != &SPL_TOKEN_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

/// Reads the `u64` token balance at offset `64..72` of an SPL Token account (returns `0` if buffer < 72B).
#[inline(always)]
pub fn read_token_balance(token_account: &AccountInfo) -> Result<u64, ProgramError> {
    let data = token_account.try_borrow_data()?;
    let Some(b) = data.get(SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8) else {
        return Ok(0);
    };
    let Ok(arr) = <[u8; 8]>::try_from(b) else {
        return Ok(0);
    };
    Ok(u64::from_le_bytes(arr))
}

/// Host-mode (`not(target_os = "solana")`) helper that debits `from` and credits `to` at SPL Token
/// offset `64..72` after `pinocchio_token::instructions::Transfer` validates borrow flags.
#[cfg(not(target_os = "solana"))]
#[inline(always)]
fn apply_host_spl_balance_delta(
    from: &AccountInfo,
    to: &AccountInfo,
    amount: u64,
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    if !from.is_writable() || !to.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    // Check for duplicate account aliasing before mutating
    if from.key() == to.key() {
        return Err(ProgramError::AccountBorrowFailed);
    }
    {
        let mut from_data = from.try_borrow_mut_data()?;
        if from_data.len() >= SPL_TOKEN_AMOUNT_OFFSET + 8 {
            let slice = &from_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8];
            let bal = u64::from_le_bytes([
                slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
            ]);
            let next_bal = bal
                .checked_sub(amount)
                .ok_or(ProgramError::InsufficientFunds)?;
            from_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8]
                .copy_from_slice(&next_bal.to_le_bytes());
        }
    }
    {
        let mut to_data = to.try_borrow_mut_data()?;
        if to_data.len() >= SPL_TOKEN_AMOUNT_OFFSET + 8 {
            let slice = &to_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8];
            let bal = u64::from_le_bytes([
                slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
            ]);
            let next_bal = bal
                .checked_add(amount)
                .ok_or(ProgramError::ArithmeticOverflow)?;
            to_data[SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8]
                .copy_from_slice(&next_bal.to_le_bytes());
        }
    }
    Ok(())
}

/// Transfers `amount` SPL tokens from a user/proposer/challenger token account to a protocol vault.
/// Requires `user_authority.is_signer() == true`.
#[inline(never)]
pub fn transfer_tokens_from_user<'a>(
    user_token: &'a AccountInfo,
    vault_token: &'a AccountInfo,
    user_authority: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !user_authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !user_token.is_writable() || !vault_token.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }

    Transfer {
        from: user_token,
        to: vault_token,
        authority: user_authority,
        amount,
    }
    .invoke()?;

    #[cfg(not(target_os = "solana"))]
    {
        if crate::loader::read_spl_token_owner(user_token)? != *user_authority.key() {
            return Err(ProgramError::InvalidAccountData);
        }
        let _ = crate::loader::read_spl_token_owner(vault_token)?;
        apply_host_spl_balance_delta(user_token, vault_token, amount)?;
    }

    Ok(())
}

#[cfg(not(target_os = "solana"))]
#[inline(never)]
fn apply_host_mint_or_burn_delta(
    mint_acct: &AccountInfo,
    token_acct: &AccountInfo,
    amount: u64,
    is_mint: bool,
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    if !mint_acct.is_writable()
        || !token_acct.is_writable()
        || !mint_acct.is_owned_by(&SPL_TOKEN_PROGRAM_ID)
    {
        return Err(ProgramError::InvalidAccountData);
    }
    let (tok_mint, _) = crate::loader::read_spl_token_mint_and_owner(token_acct)?;
    if &tok_mint != mint_acct.key() {
        return Err(ProgramError::InvalidAccountData);
    }
    {
        let mut mint_data = mint_acct.try_borrow_mut_data()?;
        if mint_data.len() != SPL_MINT_LEN
            || mint_data
                .get(SPL_MINT_INITIALIZED_OFFSET)
                .copied()
                .unwrap_or(0)
                != 1
        {
            return Err(ProgramError::InvalidAccountData);
        }
        let Some(sup_slice) = mint_data.get(SPL_MINT_SUPPLY_OFFSET..SPL_MINT_SUPPLY_OFFSET + 8)
        else {
            return Err(ProgramError::InvalidAccountData);
        };
        let sup_arr: [u8; 8] = sup_slice
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?;
        let cur_sup = u64::from_le_bytes(sup_arr);
        let next_sup = if is_mint {
            cur_sup
                .checked_add(amount)
                .ok_or(ProgramError::ArithmeticOverflow)?
        } else {
            cur_sup
                .checked_sub(amount)
                .ok_or(ProgramError::InsufficientFunds)?
        };
        if let Some(sup_dst) = mint_data.get_mut(SPL_MINT_SUPPLY_OFFSET..SPL_MINT_SUPPLY_OFFSET + 8)
        {
            sup_dst.copy_from_slice(&next_sup.to_le_bytes());
        }
    }
    {
        let mut tok_data = token_acct.try_borrow_mut_data()?;
        let Some(amt_slice) = tok_data.get(SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8)
        else {
            return Err(ProgramError::InvalidAccountData);
        };
        let amt_arr: [u8; 8] = amt_slice
            .try_into()
            .map_err(|_| ProgramError::InvalidAccountData)?;
        let cur_bal = u64::from_le_bytes(amt_arr);
        let next_bal = if is_mint {
            cur_bal
                .checked_add(amount)
                .ok_or(ProgramError::ArithmeticOverflow)?
        } else {
            cur_bal
                .checked_sub(amount)
                .ok_or(ProgramError::InsufficientFunds)?
        };
        if let Some(amt_dst) =
            tok_data.get_mut(SPL_TOKEN_AMOUNT_OFFSET..SPL_TOKEN_AMOUNT_OFFSET + 8)
        {
            amt_dst.copy_from_slice(&next_bal.to_le_bytes());
        }
    }
    Ok(())
}

/// Transfers `amount` SPL tokens from `from_token` to `to_token` signed by `authority_pda`
/// using `authority_seeds`.
#[inline(never)]
pub fn transfer_tokens_pda_signed<'a>(
    from_token: &'a AccountInfo,
    to_token: &'a AccountInfo,
    authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    authority_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !from_token.is_writable() || !to_token.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }
    let signer = [Signer::from(authority_seeds)];
    Transfer {
        from: from_token,
        to: to_token,
        authority: authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    {
        let (from_mint, from_owner) = crate::loader::read_spl_token_mint_and_owner(from_token)?;
        let (to_mint, _) = crate::loader::read_spl_token_mint_and_owner(to_token)?;
        if &from_owner != authority_pda.key() || from_mint != to_mint {
            return Err(ProgramError::InvalidAccountData);
        }
        apply_host_spl_balance_delta(from_token, to_token, amount)?;
    }
    Ok(())
}

/// Mints `amount` SPL receipt tokens into `dest_token` signed by `mint_authority_pda`.
#[inline(never)]
pub fn mint_tokens_pda_signed<'a>(
    mint_acct: &'a AccountInfo,
    dest_token: &'a AccountInfo,
    mint_authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    authority_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !mint_acct.is_writable() || !dest_token.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }
    let signer = [Signer::from(authority_seeds)];
    MintTo {
        mint: mint_acct,
        account: dest_token,
        mint_authority: mint_authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    {
        let (_, _, opt_auth) = read_spl_mint_info(mint_acct)?;
        if opt_auth.as_ref() != Some(mint_authority_pda.key()) {
            return Err(ProgramError::InvalidAccountData);
        }
        apply_host_mint_or_burn_delta(mint_acct, dest_token, amount, true)?;
    }
    Ok(())
}

/// Burns `amount` SPL receipt tokens from `source_token` signed by `owner_authority_pda`.
#[inline(never)]
pub fn burn_tokens_pda_signed<'a>(
    source_token: &'a AccountInfo,
    mint_acct: &'a AccountInfo,
    owner_authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    authority_seeds: &[Seed<'_>],
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !source_token.is_writable() || !mint_acct.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }
    let signer = [Signer::from(authority_seeds)];
    Burn {
        account: source_token,
        mint: mint_acct,
        authority: owner_authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    {
        if &crate::loader::read_spl_token_owner(source_token)? != owner_authority_pda.key() {
            return Err(ProgramError::InvalidAccountData);
        }
        apply_host_mint_or_burn_delta(mint_acct, source_token, amount, false)?;
    }
    Ok(())
}

/// Transfers `amount` SPL tokens from a Global Config / Margin Collateral Vault PDA
/// (`[b"meridian_global_config", &[global_bump]]`) to `recipient_token`.
#[inline(never)]
pub fn transfer_from_global_vault_signed<'a>(
    vault_token: &'a AccountInfo,
    recipient_token: &'a AccountInfo,
    global_authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    global_bump: u8,
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !vault_token.is_writable() || !recipient_token.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }

    let bump_slice = [global_bump];
    let seeds = [
        Seed::from(SEED_GLOBAL_CONFIG),
        Seed::from(bump_slice.as_slice()),
    ];
    let signer = [Signer::from(&seeds)];

    Transfer {
        from: vault_token,
        to: recipient_token,
        authority: global_authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    apply_host_spl_balance_delta(vault_token, recipient_token, amount)?;

    Ok(())
}

/// Transfers `amount` SPL tokens from a Market USDC Vault PDA (`[b"meridian_market_vault", market_id_le, &[vault_bump]]`)
/// to `recipient_token`.
#[inline(never)]
pub fn transfer_from_market_vault_signed<'a>(
    vault_token: &'a AccountInfo,
    recipient_token: &'a AccountInfo,
    vault_authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    market_id: u16,
    vault_bump: u8,
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !vault_token.is_writable() || !recipient_token.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }

    let market_id_le = market_id.to_le_bytes();
    let bump_slice = [vault_bump];
    let seeds = [
        Seed::from(SEED_MARKET_VAULT),
        Seed::from(market_id_le.as_slice()),
        Seed::from(bump_slice.as_slice()),
    ];
    let signer = [Signer::from(&seeds)];

    Transfer {
        from: vault_token,
        to: recipient_token,
        authority: vault_authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    apply_host_spl_balance_delta(vault_token, recipient_token, amount)?;

    Ok(())
}

/// Transfers `amount` SPL tokens from a Margin/Global Vault PDA (`[b"meridian_vault_pool", &[vault_kind], market_id_le, &[bump]]`)
/// to `recipient_token`.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub fn transfer_from_pool_vault_signed<'a>(
    vault_token: &'a AccountInfo,
    recipient_token: &'a AccountInfo,
    vault_authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    vault_kind: u8,
    market_id: u16,
    bump: u8,
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !vault_token.is_writable() || !recipient_token.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }

    let kind_slice = [vault_kind];
    let market_id_le = market_id.to_le_bytes();
    let bump_slice = [bump];
    let seeds = [
        Seed::from(SEED_VAULT_POOL),
        Seed::from(kind_slice.as_slice()),
        Seed::from(market_id_le.as_slice()),
        Seed::from(bump_slice.as_slice()),
    ];
    let signer = [Signer::from(&seeds)];

    Transfer {
        from: vault_token,
        to: recipient_token,
        authority: vault_authority_pda,
        amount,
    }
    .invoke_signed(&signer)?;

    #[cfg(not(target_os = "solana"))]
    apply_host_spl_balance_delta(vault_token, recipient_token, amount)?;

    Ok(())
}

/// Transfers `amount` SPL tokens from `vault_token` to `recipient_token`, automatically signing
/// with the canonical PDA authority (`GlobalConfig`, `MarketState`, or `MarketUsdcVault`) that
/// owns `vault_token` (`[P0-09]`).
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub fn transfer_from_market_or_global_vault_signed<'a>(
    vault_token: &'a AccountInfo,
    recipient_token: &'a AccountInfo,
    global_authority_pda: &'a AccountInfo,
    market_authority_pda: &'a AccountInfo,
    token_program: &'a AccountInfo,
    amount: u64,
    global_bump: u8,
    market_id: u16,
    market_bump: u8,
    vault_bump: u8,
) -> ProgramResult {
    verify_token_program(token_program)?;
    if !vault_token.is_writable() || !recipient_token.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if amount == 0 {
        return Ok(());
    }

    let token_owner = crate::loader::read_spl_token_owner(vault_token)?;
    if &token_owner == global_authority_pda.key() {
        return transfer_from_global_vault_signed(
            vault_token,
            recipient_token,
            global_authority_pda,
            token_program,
            amount,
            global_bump,
        );
    }
    if &token_owner == market_authority_pda.key() {
        let market_id_le = market_id.to_le_bytes();
        let bump_slice = [market_bump];
        let seeds = [
            Seed::from(SEED_MARKET_STATE),
            Seed::from(market_id_le.as_slice()),
            Seed::from(bump_slice.as_slice()),
        ];
        let signer = [Signer::from(&seeds)];
        Transfer {
            from: vault_token,
            to: recipient_token,
            authority: market_authority_pda,
            amount,
        }
        .invoke_signed(&signer)?;

        #[cfg(not(target_os = "solana"))]
        apply_host_spl_balance_delta(vault_token, recipient_token, amount)?;

        return Ok(());
    }
    if &token_owner == vault_token.key() {
        return transfer_from_market_vault_signed(
            vault_token,
            recipient_token,
            vault_token,
            token_program,
            amount,
            market_id,
            vault_bump,
        );
    }

    Err(ProgramError::InvalidAccountData)
}

/// Transfers native `SOL` lamports between two writable accounts (`asset_id == ASSET_SOL`).
/// Enforces:
/// 1. Non-aliasing (`from.key() != to.key()`),
/// 2. `from` must retain `>= RENT_EXEMPT_LAMPORTS_FLOOR` (`890_880` lamports) so accounts cannot be rent-drained (`[P0-10]`),
/// 3. `from` cannot be a non-empty state account (`from.data_len() == 0`).
#[inline(never)]
pub fn transfer_lamports_checked(
    from: &AccountInfo,
    to: &AccountInfo,
    lamports: u64,
) -> ProgramResult {
    if lamports == 0 {
        return Ok(());
    }
    if !from.is_writable() || !to.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if from.key() == to.key() || from.data_len() != 0 || to.data_len() != 0 {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut from_l = from.try_borrow_mut_lamports()?;
    let mut to_l = to.try_borrow_mut_lamports()?;
    let next_from = (*from_l)
        .checked_sub(lamports)
        .ok_or(ProgramError::InsufficientFunds)?;
    if next_from < RENT_EXEMPT_LAMPORTS_FLOOR {
        return Err(ProgramError::InsufficientFunds);
    }
    let next_to = (*to_l)
        .checked_add(lamports)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    *from_l = next_from;
    *to_l = next_to;
    Ok(())
}

/// Deposits native `SOL` lamports from `user` (`SystemProgram` wallet) into canonical `sol_vault` (`[SEED_SOL_VAULT]`)
/// (`[P0-5]`). On SBF (`target_os = "solana"`), invokes `pinocchio_system::instructions::Transfer` CPI so
/// SVM runtime never faults with `ExternalAccountLamportSpend`.
#[inline(never)]
pub fn deposit_sol_to_vault<'a>(
    user: &'a AccountInfo,
    sol_vault: &'a AccountInfo,
    opt_system_program: Option<&'a AccountInfo>,
    lamports: u64,
) -> ProgramResult {
    if lamports == 0 {
        return Ok(());
    }
    if !user.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !user.is_writable() || !sol_vault.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if user.key() == sol_vault.key() || user.data_len() != 0 || sol_vault.data_len() != 0 {
        return Err(ProgramError::InvalidAccountData);
    }
    if let Some(sp) = opt_system_program {
        if sp.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
    }
    {
        let user_l = user.try_borrow_lamports()?;
        let next_user = (*user_l)
            .checked_sub(lamports)
            .ok_or(ProgramError::InsufficientFunds)?;
        if next_user < RENT_EXEMPT_LAMPORTS_FLOOR {
            return Err(ProgramError::InsufficientFunds);
        }
    }

    #[cfg(target_os = "solana")]
    {
        if opt_system_program.is_none() {
            return Err(ProgramError::NotEnoughAccountKeys);
        }
        pinocchio_system::instructions::Transfer {
            from: user,
            to: sol_vault,
            lamports,
        }
        .invoke()
    }
    #[cfg(not(target_os = "solana"))]
    {
        transfer_lamports_checked(user, sol_vault, lamports)
    }
}

/// Withdraws native `SOL` lamports from canonical `sol_vault` (`[SEED_SOL_VAULT, &[sol_vault_bump]]`)
/// to `user` (`[P0-5]`), enforcing `>= RENT_EXEMPT_LAMPORTS_FLOOR` on `sol_vault`.
/// Supports both `program_id`-owned 0-byte `SolVault` (direct lamport debit) and `SystemProgram`-owned
/// 0-byte `SolVault` PDA (`SystemProgram::Transfer::invoke_signed` on SBF).
#[inline(never)]
pub fn withdraw_sol_from_vault<'a>(
    sol_vault: &'a AccountInfo,
    user: &'a AccountInfo,
    opt_system_program: Option<&'a AccountInfo>,
    program_id: &Pubkey,
    sol_vault_bump: u8,
    lamports: u64,
) -> ProgramResult {
    if lamports == 0 {
        return Ok(());
    }
    if !sol_vault.is_writable() || !user.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    if sol_vault.key() == user.key() || sol_vault.data_len() != 0 || user.data_len() != 0 {
        return Err(ProgramError::InvalidAccountData);
    }
    if let Some(sp) = opt_system_program {
        if sp.key() != &SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
    }
    {
        let vault_l = sol_vault.try_borrow_lamports()?;
        let next_vault = (*vault_l)
            .checked_sub(lamports)
            .ok_or(ProgramError::InsufficientFunds)?;
        if next_vault < RENT_EXEMPT_LAMPORTS_FLOOR {
            return Err(ProgramError::InsufficientFunds);
        }
    }

    if sol_vault.is_owned_by(program_id) {
        return transfer_lamports_checked(sol_vault, user, lamports);
    }
    if !sol_vault.is_owned_by(&SYSTEM_PROGRAM_ID) {
        return Err(ProgramError::IncorrectProgramId);
    }

    #[cfg(target_os = "solana")]
    {
        if opt_system_program.is_none() {
            return Err(ProgramError::NotEnoughAccountKeys);
        }
        let bump_slice = [sol_vault_bump];
        let seeds = [
            Seed::from(SEED_SOL_VAULT),
            Seed::from(bump_slice.as_slice()),
        ];
        let signer = [Signer::from(&seeds)];
        pinocchio_system::instructions::Transfer {
            from: sol_vault,
            to: user,
            lamports,
        }
        .invoke_signed(&signer)
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = sol_vault_bump;
        transfer_lamports_checked(sol_vault, user, lamports)
    }
}
