#![no_std]
#![deny(clippy::float_arithmetic)]
#![deny(unsafe_op_in_unsafe_fn)]
#![deny(non_snake_case)]

//! Host-linkable `Pinocchio` zero-copy SVM kernel for `meridian-structured`:
//! - Note Factory & Intent-Aware OP-AMM + Bilateral Ed25519 Maker RFQ (`0x80..=0x86`)
//! - 2-Step Fair-Genesis Anti-Bundle Launch & POL Engine (`0x88..=0x8F`)

#[cfg(not(target_os = "solana"))]
extern crate std;

pub mod cpi;
pub mod genesis_handlers;
pub mod notes_handlers;
pub mod processor;

pub use cpi::*;
pub use genesis_handlers::*;
pub use meridian_structured_core::*;
pub use notes_handlers::*;
pub use pinocchio;
pub use processor::process_instruction;

use pinocchio_pubkey::declare_id;

/// Canonical MERIDIAN Structured Notes & Fair-Genesis Program ID (Base58 display string).
pub const PROGRAM_ID_STR: &str = MERIDIAN_STRUCTURED_PROGRAM_ID_STR;

#[cfg(not(feature = "devnet-ids"))]
declare_id!("MerdStruc1111111111111111111111111111111111");
#[cfg(feature = "devnet-ids")]
declare_id!("6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq");

/// Alias for `ID` (`pinocchio::pubkey::Pubkey`).
pub const PROGRAM_ID: pinocchio::pubkey::Pubkey = ID;

const _: () = {
    let mut i = 0usize;
    while i < 32 {
        assert!(ID[i] == MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES[i]);
        i += 1;
    }
};
