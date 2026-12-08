#![no_std]
#![deny(clippy::float_arithmetic)]
#![deny(unsafe_op_in_unsafe_fn)]
#![deny(non_snake_case)]

//! Minimal Pinocchio SBF `cdylib` entrypoint wrapper for `meridian-structured`.

#[cfg(not(target_os = "solana"))]
extern crate std;

pub use meridian_structured_svm::{ID, PROGRAM_ID, PROGRAM_ID_STR};
#[cfg(all(target_os = "solana", not(feature = "no-entrypoint")))]
use pinocchio::no_allocator;
#[cfg(not(feature = "no-entrypoint"))]
use pinocchio::{account_info::AccountInfo, program_entrypoint, pubkey::Pubkey, ProgramResult};

#[cfg(not(feature = "no-entrypoint"))]
#[inline(always)]
pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    meridian_structured_svm::process_instruction(program_id, accounts, instruction_data)
}

#[cfg(not(feature = "no-entrypoint"))]
program_entrypoint!(process_instruction);

#[cfg(all(target_os = "solana", not(feature = "no-entrypoint")))]
no_allocator!();

#[cfg(all(target_os = "solana", not(feature = "no-entrypoint")))]
#[panic_handler]
fn sbf_panic_handler(info: &core::panic::PanicInfo<'_>) -> ! {
    if let Some(location) = info.location() {
        unsafe {
            pinocchio::syscalls::sol_panic_(
                location.file().as_ptr(),
                location.file().len() as u64,
                location.line() as u64,
                location.column() as u64,
            )
        }
    } else {
        unsafe { pinocchio::syscalls::abort() }
    }
}
