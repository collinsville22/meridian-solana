//! Zero-Copy `#[repr(C, align(8))]` Account Loader & Non-Aliasing Borrow Guard for Project MERIDIAN.
//!
//! Enforces the 6 hardware-level invariants from `protocol specification Section 1.3.2 & 3.1.1:
//! 1. Program ownership verification (`account.is_owned_by(program_id)`)
//! 2. Transaction writable privilege verification (`account.is_writable()`)
//! 3. Runtime single-byte borrow flag check (`try_borrow_mut_data()`, defeating duplicate account aliasing)
//! 4. Exact byte length check (`data.len() == T::EXACT_SIZE`)
//! 5. 8-byte pointer alignment check (`(ptr as usize) & 7 == 0`)
//! 6. 8-byte ASCII+version discriminator check (`*(ptr as *const u64) == T::DISCRIMINATOR`)

use meridian_core::{
    error::MeridianError,
    state::{GlobalConfig, MarginAccount, MarketState, OrderbookSlab},
    MeridianAccountPod, SEED_GLOBAL_CONFIG, SEED_MARGIN, SEED_MARKET_STATE, SEED_SLAB,
};
#[cfg(target_os = "solana")]
use pinocchio::sysvars::{clock::Clock, Sysvar};
use pinocchio::{
    account_info::{AccountInfo, Ref, RefMut},
    program_error::ProgramError,
    pubkey::Pubkey,
};

/// Reads the authoritative Solana `Clock` sysvar `unix_timestamp` on SBF (`target_os = "solana"`),
/// falling back to `fallback_ts_s` on host or if `unix_timestamp <= 0`.
#[inline(never)]
pub fn read_clock_unix_timestamp(fallback_ts_s: i64) -> i64 {
    #[cfg(target_os = "solana")]
    {
        if let Ok(clock) = Clock::get() {
            if clock.unix_timestamp > 0 {
                return clock.unix_timestamp;
            }
        }
        fallback_ts_s
    }
    #[cfg(not(target_os = "solana"))]
    {
        fallback_ts_s
    }
}

/// Reads the authoritative Solana `Clock` sysvar `slot` on SBF (`target_os = "solana"`),
/// falling back to `fallback_slot` on host.
#[inline(never)]
pub fn read_clock_slot(fallback_slot: u64) -> u64 {
    #[cfg(target_os = "solana")]
    {
        if let Ok(clock) = Clock::get() {
            return clock.slot;
        }
        fallback_slot
    }
    #[cfg(not(target_os = "solana"))]
    {
        fallback_slot
    }
}

/// Derives a deterministic PDA `(address, bump)` on both SBF (`sol_try_find_program_address`)
/// and host `x86_64` (`solana_pubkey::Pubkey::try_find_program_address`).
#[inline(never)]
pub fn derive_pda(seeds: &[&[u8]], program_id: &Pubkey) -> Option<(Pubkey, u8)> {
    #[cfg(target_os = "solana")]
    {
        pinocchio::pubkey::try_find_program_address(seeds, program_id)
    }
    #[cfg(not(target_os = "solana"))]
    {
        let pid = solana_pubkey::Pubkey::new_from_array(*program_id);
        solana_pubkey::Pubkey::try_find_program_address(seeds, &pid)
            .map(|(pk, bump)| (pk.to_bytes(), bump))
    }
}

/// Creates a deterministic PDA from `seeds_with_bump` on both SBF (`sol_create_program_address`)
/// and host `x86_64` (`solana_pubkey::Pubkey::create_program_address`).
#[inline(never)]
pub fn create_pda(seeds_with_bump: &[&[u8]], program_id: &Pubkey) -> Option<Pubkey> {
    #[cfg(target_os = "solana")]
    {
        pinocchio::pubkey::create_program_address(seeds_with_bump, program_id).ok()
    }
    #[cfg(not(target_os = "solana"))]
    {
        let pid = solana_pubkey::Pubkey::new_from_array(*program_id);
        solana_pubkey::Pubkey::create_program_address(seeds_with_bump, &pid)
            .ok()
            .map(|pk| pk.to_bytes())
    }
}

/// Verifies in `O(1)` (`1` SHA-256 syscall on SBF) that `expected_key` matches `seeds_with_bump`.
#[inline(never)]
pub fn verify_pda_with_bump(
    expected_key: &Pubkey,
    seeds_with_bump: &[&[u8]],
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let derived = create_pda(seeds_with_bump, program_id)
        .ok_or_else(|| to_program_error(MeridianError::UnauthorizedCaller))?;
    if &derived != expected_key {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    Ok(())
}

/// Verifies that `expected_key` matches the canonical highest-bump PDA for `seeds` and returns `bump`.
#[inline(never)]
pub fn verify_pda_find(
    expected_key: &Pubkey,
    seeds: &[&[u8]],
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let (derived, bump) = derive_pda(seeds, program_id)
        .ok_or_else(|| to_program_error(MeridianError::UnauthorizedCaller))?;
    if &derived != expected_key {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    Ok(bump)
}

/// Non-generic payload length check emitted once in SBF `.text` to de-inline `decode_packed` error paths.
#[inline(never)]
pub fn check_payload_min_len(payload: &[u8], min_len: usize) -> Result<*const u8, ProgramError> {
    if payload.len() < min_len {
        return Err(to_program_error(MeridianError::PayloadTooShort));
    }
    Ok(payload.as_ptr())
}

/// Safely decode a `#[repr(C, packed)]` Copy payload struct with out-of-line length/error checking.
#[inline(always)]
pub fn decode_packed_svm<T: Copy>(payload: &[u8]) -> Result<T, ProgramError> {
    let ptr = check_payload_min_len(payload, core::mem::size_of::<T>())?;
    // SAFETY: `check_payload_min_len` verified `payload.len() >= size_of::<T>()`,
    // `T` is `#[repr(C, packed)]` + `Copy`, so `read_unaligned` is valid and alignment-safe.
    Ok(unsafe { core::ptr::read_unaligned(ptr as *const T) })
}

/// Reads both the 32-byte `mint` (`0..32`) and 32-byte `owner` (`32..64`) of a standard 165-byte
/// SPL Token account in a single borrow, verifying ownership by SPL Token.
#[inline(never)]
pub fn read_spl_token_mint_and_owner(
    acct: &AccountInfo,
) -> Result<([u8; 32], [u8; 32]), ProgramError> {
    if !acct.is_owned_by(&crate::cpi::SPL_TOKEN_PROGRAM_ID) {
        return Err(ProgramError::IncorrectProgramId);
    }
    let data = acct.try_borrow_data()?;
    let Some(header) = data.get(0..64) else {
        return Err(ProgramError::InvalidAccountData);
    };
    if data.len() != crate::cpi::SPL_TOKEN_ACCOUNT_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut mint = [0u8; 32];
    let mut owner = [0u8; 32];
    if let (Some(m_src), Some(o_src)) = (header.get(0..32), header.get(32..64)) {
        mint.copy_from_slice(m_src);
        owner.copy_from_slice(o_src);
    }
    Ok((mint, owner))
}

/// Reads the 32-byte `mint` (`0..32`) of a standard 165-byte SPL Token account, verifying ownership by SPL Token.
#[inline(never)]
pub fn read_spl_token_mint(token_account: &AccountInfo) -> Result<Pubkey, ProgramError> {
    read_spl_token_mint_and_owner(token_account).map(|(mint, _)| mint)
}

/// Reads the 32-byte `owner` (`32..64`) of a standard 165-byte SPL Token account, verifying ownership by SPL Token.
#[inline(never)]
pub fn read_spl_token_owner(token_account: &AccountInfo) -> Result<Pubkey, ProgramError> {
    read_spl_token_mint_and_owner(token_account).map(|(_, owner)| owner)
}

/// Converts a `MeridianError` into a deterministic `ProgramError::Custom(u32)`.
#[inline(always)]
pub const fn to_program_error(err: MeridianError) -> ProgramError {
    ProgramError::Custom(err as u32)
}

/// Extracts the first 8 bytes (Little-Endian `u64`) of a 32-byte `Pubkey`.
#[inline(always)]
pub fn pubkey_prefix_u64(key: &Pubkey) -> u64 {
    u64::from_le_bytes([
        key[0], key[1], key[2], key[3], key[4], key[5], key[6], key[7],
    ])
}

/// Requires that `account` signed the transaction.
#[inline(always)]
pub fn require_signer(account: &AccountInfo) -> Result<(), ProgramError> {
    if !account.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    Ok(())
}

/// Requires that `account` is marked writable in the transaction message.
#[inline(always)]
pub fn require_writable(account: &AccountInfo) -> Result<(), ProgramError> {
    if !account.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

/// Verifies that `signer` is a transaction signer AND matches either `margin.owner`
/// or a non-zero `margin.delegate` session key.
#[inline(never)]
pub fn verify_trader_or_delegate(
    signer: &AccountInfo,
    margin: &MarginAccount,
) -> Result<(), ProgramError> {
    require_signer(signer)?;
    let key = signer.key();
    if key == &margin.owner {
        return Ok(());
    }
    if margin.delegate != [0u8; 32] && key == &margin.delegate {
        return Ok(());
    }
    Err(to_program_error(MeridianError::UnauthorizedCaller))
}

/// Verifies that `signer` is the strict `margin.owner` (used for withdrawals where session delegates
/// are forbidden).
#[inline(never)]
pub fn verify_strict_margin_owner(
    signer: &AccountInfo,
    margin: &MarginAccount,
) -> Result<(), ProgramError> {
    require_signer(signer)?;
    if signer.key() != &margin.owner {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    Ok(())
}

/// Non-generic 6-check mutable account validator emitted once in SBF `.text`.
#[inline(never)]
fn load_account_mut_raw<'a>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> Result<RefMut<'a, [u8]>, ProgramError> {
    // Check 1: Program ownership
    if !account.is_owned_by(program_id) {
        return Err(ProgramError::IncorrectProgramId);
    }
    // Check 2: Transaction writable privilege bit
    if !account.is_writable() {
        return Err(ProgramError::InvalidAccountData);
    }
    // Check 3: Runtime borrow flag (rejects duplicate mutable account aliasing!)
    let data = account
        .try_borrow_mut_data()
        .map_err(|_| to_program_error(MeridianError::DuplicateAccountAlias))?;
    // Check 4: Exact byte size
    if data.len() != exact_size {
        return Err(to_program_error(MeridianError::InvalidAccountSize));
    }
    // Check 5: 8-byte pointer alignment
    let ptr = data.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(to_program_error(MeridianError::InvalidAlignment));
    }
    // Check 6: 8-byte ASCII+version discriminator at offset +0x000
    let disc = unsafe { *(ptr as *const u64) };
    if disc != expected_disc {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    Ok(data)
}

/// Zero-copy, alignment-verified, owner-verified, borrow-checked mutable account loader.
/// Costs ~32 CUs per account on SBF.
#[inline(never)]
pub fn load_account_mut<'a, T: MeridianAccountPod>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, T>, ProgramError> {
    let data = load_account_mut_raw(
        account,
        program_id,
        T::EXACT_SIZE,
        core::mem::align_of::<T>() - 1,
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_account_mut_raw` verified `data.len() == T::EXACT_SIZE == size_of::<T>()`,
    // `align_of::<T>()` alignment, and `T: Pod` permits any initialized bit pattern.
    Ok(RefMut::map(data, |slice| unsafe {
        &mut *slice.as_mut_ptr().cast::<T>()
    }))
}

/// Non-generic 5-check read-only account validator emitted once in SBF `.text`.
#[inline(never)]
fn load_account_ref_raw<'a>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> Result<Ref<'a, [u8]>, ProgramError> {
    // Check 1: Program ownership
    if !account.is_owned_by(program_id) {
        return Err(ProgramError::IncorrectProgramId);
    }
    // Check 2: Runtime borrow flag (rejects reading while mutably borrowed!)
    let data = account
        .try_borrow_data()
        .map_err(|_| to_program_error(MeridianError::DuplicateAccountAlias))?;
    // Check 3: Exact byte size
    if data.len() != exact_size {
        return Err(to_program_error(MeridianError::InvalidAccountSize));
    }
    // Check 4: 8-byte pointer alignment
    let ptr = data.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(to_program_error(MeridianError::InvalidAlignment));
    }
    // Check 5: 8-byte ASCII+version discriminator at offset +0x000
    let disc = unsafe { *(ptr as *const u64) };
    if disc != expected_disc {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    Ok(data)
}

/// Zero-copy, alignment-verified, owner-verified, borrow-checked read-only account loader.
#[inline(never)]
pub fn load_account_ref<'a, T: MeridianAccountPod>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<Ref<'a, T>, ProgramError> {
    let data = load_account_ref_raw(
        account,
        program_id,
        T::EXACT_SIZE,
        core::mem::align_of::<T>() - 1,
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_account_ref_raw` verified `data.len() == T::EXACT_SIZE == size_of::<T>()`,
    // `align_of::<T>()` alignment, and `T: Pod` permits any initialized bit pattern.
    Ok(Ref::map(data, |slice| unsafe {
        &*slice.as_ptr().cast::<T>()
    }))
}

/// Non-generic zero-copy account initializer emitted once in SBF `.text`.
#[inline(never)]
fn init_account_raw<'a>(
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
        .map_err(|_| to_program_error(MeridianError::DuplicateAccountAlias))?;
    if data.len() != exact_size || exact_size < 8 {
        return Err(to_program_error(MeridianError::InvalidAccountSize));
    }
    let ptr = data.as_mut_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(to_program_error(MeridianError::InvalidAlignment));
    }
    let existing_disc = unsafe { *(ptr as *const u64) };
    if existing_disc != 0 && existing_disc != expected_disc {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    if existing_disc == 0 {
        if exact_size <= 2_048 {
            if let Some(clear) = data.get_mut(..exact_size) {
                clear.fill(0);
            }
        }
        if let Some(disc_dst) = data.get_mut(..8) {
            disc_dst.copy_from_slice(&expected_disc.to_le_bytes());
        }
    }
    Ok(data)
}

/// Zero-copy initializer for a fresh (`disc == 0`) or existing (`disc == T::DISCRIMINATOR`)
/// Meridian state account. Never allocates `T` on the stack (`0` stack bytes for `T`).
#[inline(never)]
pub fn init_account_zero_copy<'a, T: MeridianAccountPod>(
    account: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, T>, ProgramError> {
    let data = init_account_raw(
        account,
        program_id,
        T::EXACT_SIZE,
        core::mem::align_of::<T>() - 1,
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `init_account_raw` verified `data.len() == T::EXACT_SIZE == size_of::<T>()`,
    // `align_of::<T>()` alignment, and `T: Pod` permits any initialized bit pattern.
    Ok(RefMut::map(data, |slice| unsafe {
        &mut *slice.as_mut_ptr().cast::<T>()
    }))
}

/// Ensure a `MarginAccount` has a non-zero 8-byte key prefix stored in `_pad_header`.
#[inline(never)]
pub fn ensure_margin_prefix(margin: &mut MarginAccount, acct_key: &Pubkey) {
    if margin._pad_header == 0 {
        margin.set_margin_key_prefix(pubkey_prefix_u64(acct_key));
    }
}

/// Verifies `GlobalConfig` canonical PDA derivation in `O(1)`.
#[inline(never)]
pub fn verify_global_pda(
    global_acct: &AccountInfo,
    bump: u8,
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let b = [bump];
    verify_pda_with_bump(
        global_acct.key(),
        &[SEED_GLOBAL_CONFIG, b.as_slice()],
        program_id,
    )
}

/// Verifies `MarketState` canonical PDA derivation in `O(1)`.
#[inline(never)]
pub fn verify_market_pda(
    market_acct: &AccountInfo,
    market_id: u16,
    bump: u8,
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let id_le = market_id.to_le_bytes();
    let b = [bump];
    verify_pda_with_bump(
        market_acct.key(),
        &[SEED_MARKET_STATE, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

/// Verifies `OrderbookSlab` canonical PDA derivation in `O(1)`.
#[inline(never)]
pub fn verify_slab_pda(
    slab_acct: &AccountInfo,
    market_id: u16,
    bump: u8,
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let id_le = market_id.to_le_bytes();
    let b = [bump];
    verify_pda_with_bump(
        slab_acct.key(),
        &[SEED_SLAB, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

/// Verifies `MarginAccount` canonical PDA derivation (`O(1)` when `bump != 0`).
#[inline(never)]
pub fn verify_margin_pda(
    margin_acct: &AccountInfo,
    margin: &MarginAccount,
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let sub_le = margin.subaccount_id.to_le_bytes();
    if margin.bump != 0 {
        let b = [margin.bump];
        if verify_pda_with_bump(
            margin_acct.key(),
            &[
                SEED_MARGIN,
                margin.owner.as_slice(),
                sub_le.as_slice(),
                b.as_slice(),
            ],
            program_id,
        )
        .is_ok()
        {
            return Ok(());
        }
    }
    let _ = verify_pda_find(
        margin_acct.key(),
        &[SEED_MARGIN, margin.owner.as_slice(), sub_le.as_slice()],
        program_id,
    )?;
    Ok(())
}

/// Consolidated read-only `GlobalConfig` loader + PDA verification.
#[inline(never)]
pub fn load_verified_global_ref<'a>(
    acct: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<Ref<'a, GlobalConfig>, ProgramError> {
    let g = load_account_ref::<GlobalConfig>(acct, program_id)?;
    verify_global_pda(acct, g.bump, program_id)?;
    Ok(g)
}

/// Consolidated mutable `GlobalConfig` loader + PDA verification.
#[inline(never)]
pub fn load_verified_global_mut<'a>(
    acct: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, GlobalConfig>, ProgramError> {
    let g = load_account_mut::<GlobalConfig>(acct, program_id)?;
    verify_global_pda(acct, g.bump, program_id)?;
    Ok(g)
}

/// Consolidated read-only `MarketState` loader + PDA verification.
#[inline(never)]
pub fn load_verified_market_ref<'a>(
    acct: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<Ref<'a, MarketState>, ProgramError> {
    let m = load_account_ref::<MarketState>(acct, program_id)?;
    verify_market_pda(acct, m.market_id, m.bump, program_id)?;
    Ok(m)
}

/// Consolidated mutable `MarketState` loader + PDA verification.
#[inline(never)]
pub fn load_verified_market_mut<'a>(
    acct: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, MarketState>, ProgramError> {
    let m = load_account_mut::<MarketState>(acct, program_id)?;
    verify_market_pda(acct, m.market_id, m.bump, program_id)?;
    Ok(m)
}

/// Consolidated mutable `OrderbookSlab` loader + optional `market_id` match + PDA verification.
#[inline(never)]
pub fn load_verified_slab_mut<'a>(
    acct: &'a AccountInfo,
    expected_market_id: Option<u16>,
    program_id: &Pubkey,
) -> Result<RefMut<'a, OrderbookSlab>, ProgramError> {
    let slab = load_account_mut::<OrderbookSlab>(acct, program_id)?;
    let market_id = match expected_market_id {
        Some(id) => {
            if slab.header.market_id != id {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            }
            id
        }
        None => slab.header.market_id,
    };
    verify_slab_pda(acct, market_id, slab.header.bump, program_id)?;
    Ok(slab)
}

/// Consolidated mutable `MarginAccount` loader + PDA verification + key-prefix initialization.
#[inline(never)]
pub fn load_verified_margin_mut<'a>(
    acct: &'a AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, MarginAccount>, ProgramError> {
    let mut m = load_account_mut::<MarginAccount>(acct, program_id)?;
    verify_margin_pda(acct, &m, program_id)?;
    ensure_margin_prefix(&mut m, acct.key());
    Ok(m)
}

/// Consolidated mutable `MarginAccount` loader + trader/delegate signer check + PDA verification + key-prefix initialization.
#[inline(never)]
pub fn load_verified_margin_signer_mut<'a>(
    acct: &'a AccountInfo,
    signer: &AccountInfo,
    program_id: &Pubkey,
) -> Result<RefMut<'a, MarginAccount>, ProgramError> {
    let mut m = load_account_mut::<MarginAccount>(acct, program_id)?;
    verify_trader_or_delegate(signer, &m)?;
    verify_margin_pda(acct, &m, program_id)?;
    ensure_margin_prefix(&mut m, acct.key());
    Ok(m)
}

/// Resolves and validates a crossing maker's `MarginAccount` from trailing `maker_accounts` (`accounts[5..K]`)
/// in `ExecuteHybridTrade (0x40)` (`03-svm-kernel-spec.md` Section 3.1.1 & `04-redteam-elimination-audit.md` security invariant).
///
/// Enforces:
/// 1. `pubkey_prefix_u64(acct.key()) == expected_prefix` (or stored `margin_key_prefix() == expected_prefix`)
/// 2. Full 6-check `load_account_mut::<MarginAccount>(acct, program_id)`
/// 3. `margin_ref.has_active_order_in_market(market_id)` (defeating 8-byte vanity PDA prefix collisions)
/// 4. Returns `ProgramError::Custom(6008)` (`MeridianError::MissingMakerMarginAccount`) if not present.
#[inline(never)]
pub fn resolve_maker_margin_mut<'a>(
    maker_accounts: &'a [AccountInfo],
    program_id: &Pubkey,
    expected_prefix: u64,
    market_id: u16,
) -> Result<RefMut<'a, MarginAccount>, ProgramError> {
    for acct in maker_accounts {
        let key_prefix = pubkey_prefix_u64(acct.key());
        if !acct.is_owned_by(program_id) || !acct.is_writable() {
            continue;
        }
        if acct.data_len() != core::mem::size_of::<MarginAccount>() {
            continue;
        }
        // Skip accounts currently mutably borrowed (e.g. TakerMargin if accidentally duplicated)
        let Ok(margin_ref) = load_account_mut::<MarginAccount>(acct, program_id) else {
            continue;
        };
        if (key_prefix == expected_prefix || margin_ref.margin_key_prefix() == expected_prefix)
            && margin_ref.has_active_order_in_market(market_id)
        {
            return Ok(margin_ref);
        }
    }
    Err(to_program_error(MeridianError::MissingMakerMarginAccount))
}

// ============================================================================
// HOST-NATIVE ZERO-COPY SVM ACCOUNT HARNESS (`#[cfg(not(target_os = "solana"))]`)
// ============================================================================

/// Exact 88-byte (`0x58`) SVM loader account header layout used by `pinocchio::account_info::Account`.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug)]
pub struct RawSvmAccountHeader {
    pub borrow_state: u8,       // +0x00 (1 B): 0x00 = unborrowed
    pub is_signer: u8,          // +0x01 (1 B)
    pub is_writable: u8,        // +0x02 (1 B)
    pub executable: u8,         // +0x03 (1 B)
    pub original_data_len: u32, // +0x04 (4 B)
    pub key: Pubkey,            // +0x08 (32 B)
    pub owner: Pubkey,          // +0x28 (32 B)
    pub lamports: u64,          // +0x48 (8 B)
    pub data_len: u64,          // +0x50 (8 B)
}

const _: () = {
    assert!(core::mem::size_of::<RawSvmAccountHeader>() == 88);
    assert!(core::mem::align_of::<RawSvmAccountHeader>() == 8);
    assert!(core::mem::size_of::<AccountInfo>() == core::mem::size_of::<*mut u8>());
};

/// Host-testable SVM account backing buffer (`88-byte` header + `8-byte` aligned data payload).
///
/// Produces genuine `pinocchio::account_info::AccountInfo` handles pointing into the aligned
/// buffer so all 18 instructions, `Ref`/`RefMut` borrow tracking, and duplicate-account aliasing
/// protections execute identically on `x86_64` and `sbpf-solana-solana`.
#[cfg(not(target_os = "solana"))]
pub struct SvmTestAccount {
    words: std::cell::UnsafeCell<std::vec::Vec<u64>>,
}

#[cfg(not(target_os = "solana"))]
impl SvmTestAccount {
    /// Allocates an 8-byte aligned SVM account with `data_len` zeroed bytes.
    pub fn new(
        key: Pubkey,
        owner: Pubkey,
        is_signer: bool,
        is_writable: bool,
        lamports: u64,
        data_len: usize,
    ) -> Self {
        let total_bytes = 88usize.saturating_add(data_len);
        let word_count = total_bytes.div_ceil(8);
        let mut words = std::vec![0u64; word_count];
        let header = RawSvmAccountHeader {
            borrow_state: 0,
            is_signer: u8::from(is_signer),
            is_writable: u8::from(is_writable),
            executable: 0,
            original_data_len: data_len as u32,
            key,
            owner,
            lamports,
            data_len: data_len as u64,
        };
        unsafe {
            core::ptr::write(words.as_mut_ptr() as *mut RawSvmAccountHeader, header);
        }
        Self {
            words: std::cell::UnsafeCell::new(words),
        }
    }

    /// Creates a standard 165-byte SPL Token account initialized with `mint`, `owner`, and `amount`.
    pub fn new_spl_token(
        key: Pubkey,
        mint: Pubkey,
        token_owner: Pubkey,
        amount: u64,
        is_writable: bool,
    ) -> Self {
        let acct = Self::new(
            key,
            crate::cpi::SPL_TOKEN_PROGRAM_ID,
            false,
            is_writable,
            2_039_280,
            crate::cpi::SPL_TOKEN_ACCOUNT_LEN,
        );
        {
            let data = acct.data_mut();
            data[0..32].copy_from_slice(&mint);
            data[32..64].copy_from_slice(&token_owner);
            data[64..72].copy_from_slice(&amount.to_le_bytes());
            data[108] = 1; // AccountState::Initialized
        }
        acct
    }

    /// Creates a `Pinocchio` `AccountInfo` handle pointing to this account's raw SVM buffer.
    /// Calling `as_account_info()` twice on the same `SvmTestAccount` and passing both into an
    /// instruction accurately simulates a duplicate account in a Solana transaction.
    #[inline]
    pub fn as_account_info(&self) -> AccountInfo {
        unsafe {
            let ptr = (*self.words.get()).as_mut_ptr() as *mut u8;
            core::mem::transmute::<*mut u8, AccountInfo>(ptr)
        }
    }

    #[inline]
    pub fn key(&self) -> Pubkey {
        unsafe { (*((*self.words.get()).as_ptr() as *const RawSvmAccountHeader)).key }
    }

    #[inline]
    pub fn set_signer(&self, is_signer: bool) {
        unsafe {
            let hdr = (*self.words.get()).as_mut_ptr() as *mut RawSvmAccountHeader;
            (*hdr).is_signer = u8::from(is_signer);
        }
    }

    #[inline]
    pub fn set_writable(&self, is_writable: bool) {
        unsafe {
            let hdr = (*self.words.get()).as_mut_ptr() as *mut RawSvmAccountHeader;
            (*hdr).is_writable = u8::from(is_writable);
        }
    }

    #[inline]
    pub fn set_owner(&self, owner: Pubkey) {
        unsafe {
            let hdr = (*self.words.get()).as_mut_ptr() as *mut RawSvmAccountHeader;
            (*hdr).owner = owner;
        }
    }

    #[inline]
    pub fn lamports(&self) -> u64 {
        unsafe {
            let hdr = (*self.words.get()).as_ptr() as *const RawSvmAccountHeader;
            (*hdr).lamports
        }
    }

    #[inline]
    pub fn data(&self) -> &[u8] {
        unsafe {
            let base = (*self.words.get()).as_ptr() as *const u8;
            let hdr = base as *const RawSvmAccountHeader;
            core::slice::from_raw_parts(base.add(88), (*hdr).data_len as usize)
        }
    }

    #[inline]
    #[allow(clippy::mut_from_ref)]
    pub fn data_mut(&self) -> &mut [u8] {
        unsafe {
            let base = (*self.words.get()).as_mut_ptr() as *mut u8;
            let hdr = base as *const RawSvmAccountHeader;
            core::slice::from_raw_parts_mut(base.add(88), (*hdr).data_len as usize)
        }
    }

    #[inline]
    pub fn read_pod<T: MeridianAccountPod>(&self) -> &T {
        bytemuck::from_bytes::<T>(&self.data()[..T::EXACT_SIZE])
    }

    #[inline]
    #[allow(clippy::mut_from_ref)]
    pub fn write_pod_mut<T: MeridianAccountPod>(&self) -> &mut T {
        let slice = self.data_mut();
        if u64::from_le_bytes([
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ]) == 0
        {
            slice[0..8].copy_from_slice(&T::DISCRIMINATOR.to_le_bytes());
        }
        bytemuck::from_bytes_mut::<T>(&mut slice[..T::EXACT_SIZE])
    }
}
