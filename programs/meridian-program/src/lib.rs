#![no_std]
#![deny(clippy::float_arithmetic)]
#![deny(unsafe_op_in_unsafe_fn)]
#![deny(non_snake_case)]

//! Minimal Pinocchio SBF `cdylib` entrypoint wrapper for Project MERIDIAN.

#[cfg(not(target_os = "solana"))]
extern crate std;

#[cfg(target_os = "solana")]
use pinocchio::no_allocator;
use pinocchio::{account_info::AccountInfo, program_entrypoint, pubkey::Pubkey, ProgramResult};

#[inline(always)]
fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    meridian_svm::process_instruction(program_id, accounts, instruction_data)
}

program_entrypoint!(process_instruction);

#[cfg(target_os = "solana")]
no_allocator!();

#[cfg(target_os = "solana")]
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
