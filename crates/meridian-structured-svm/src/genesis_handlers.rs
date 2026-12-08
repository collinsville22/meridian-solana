//! Pinocchio instruction handlers for `meridian-structured` 2-Step Fair-Genesis (`0x88..=0x90`).
//!
//! Every handler is marked `#[inline(never)]` with zero heap allocations and small stack frames
//! (`< 4,096 B` SBF stack limit).

use meridian_structured_core::{
    advance_commit_chain_hash, apply_cancel_genesis_bid, checked_u128_to_u64,
    claim_unslashed_tee_bond_at_slot, compute_structured_bookbuild_allocation,
    derive_prediction_opening_prob_bps, div_u128_floor, div_u128_rem,
    evaluate_p1_quorum_and_supply_at_slot, evaluate_tee_omission_challenge_with_count,
    execute_pol_early_sell_with_min_out, find_bucket_idx_for_target, hash_price_histogram_usdc,
    init_bucket_tick_grid_for_target, is_valid_genesis_target_kind, lock_p2_global_clearing,
    mul_div_u128_ceil, mul_div_u128_floor, read_packed, refund_aborted_bid_receipt,
    refund_unrevealed_settled_bid_receipt, rollover_unspent_p1_to_p2,
    step_p2_cca_epoch_from_histogram, verify_reveal_preimage_and_delay, CancelBidArgs,
    ChallengeMisbucketReveal, ChallengeTeeArgs, ClaimGenesisArgs, CommitBidArgs, EarlySellArgs,
    FairGenesisAuction, FinalizeP1Args, FinalizeP1BucketEntry, GenesisBidReceipt, InitGenesisArgs,
    RevealBidItem, RevealClearArgs, StructuredError, SumTreeSibling, BID_PHASE_2,
    BID_PHASE_ROLLED_P2, BID_STATUS_CLAIMED, BID_STATUS_COMMITTED, BID_STATUS_CUSTODY_LOCKED,
    BID_STATUS_REFUNDED, BID_STATUS_REVEALED, DEFAULT_ANTI_SPAM_FEE_MICRO,
    DEFAULT_CHALLENGE_WINDOW_SLOTS, DEFAULT_REVEAL_GRACE_SLOTS, DEFAULT_W_MAX_SLOTS,
    DEFAULT_W_MIN_SLOTS, FAIR_GENESIS_AUCTION_SIZE, GENESIS_BID_RECEIPT_SIZE,
    GENESIS_HISTOGRAM_BUCKETS, GENESIS_P2_EPOCHS, GENESIS_PHASE_ABORTED, GENESIS_PHASE_INIT,
    GENESIS_PHASE_P1_CHALLENGE, GENESIS_PHASE_P1_OPEN, GENESIS_PHASE_P2_CCA, GENESIS_PHASE_SETTLED,
    GENESIS_PHASE_TEE_FALLBACK_REVEAL, GENESIS_TARGET_PREDICTION, GENESIS_TARGET_SPOT,
    GENESIS_TARGET_STRUCTURED_NOTE, MAX_MERKLE_DEPTH, MERIDIAN_CLEARING_PROGRAM_ID_BYTES,
    P1_DEFAULT_FEE_BPS, P2_DEFAULT_FEE_BPS, POL_RESERVE_BPS, PREDICTION_PROB_SCALE_MICRO,
    SEED_AUCTION_AUTH, SEED_FAIR_GENESIS, SEED_GENESIS_BID, SEED_GENESIS_TOKEN_VAULT,
    SEED_GENESIS_USDC_VAULT, SKIM_TIER1_DEFAULT_BPS, SKIM_TIER2_DEFAULT_BPS,
};

const _: () = {
    let mut i = 0usize;
    while i < 32 {
        assert!(MERIDIAN_CLEARING_PROGRAM_ID_BYTES[i] == meridian_svm::ID[i]);
        i += 1;
    }
};
use meridian_svm::{
    cpi::verify_token_program,
    loader::{
        load_verified_global_ref, read_clock_slot, read_spl_token_mint_and_owner, require_signer,
        require_writable,
    },
};
use pinocchio::{
    account_info::AccountInfo, instruction::Seed, program_error::ProgramError, pubkey::Pubkey,
    ProgramResult,
};

use crate::cpi::{
    allocate_structured_pda, decode_packed_structured, init_spl_token_pda,
    init_structured_zero_copy, load_structured_mut, load_structured_ref, spl_transfer_from_user,
    spl_transfer_signed, to_program_error, verify_auction_auth_pda, verify_fair_genesis_pda,
    verify_genesis_bid_pda, verify_genesis_token_vault_pda, verify_genesis_usdc_vault_pda,
    verify_tee_vrf_close_ed25519,
};

/// Maximum revealed bids cleared per `0x8D RevealAndClearGenesisBatch` instruction (`<= 16`).
pub const MAX_REVEAL_BATCH: usize = 16;

/// Opcode `0x88`: `InitFairGenesisAuction`
/// Accounts:
/// `0: creator[S,W]`, `1: auction_pda[W]`, `2: auction_auth_pda[R]`, `3: usdc_vault[W]`,
/// `4: token_vault[W]`, `5: creator_token_ata[W]`, `6: creator_usdc_ata[W]`,
/// `7: launch_mint[R]`, `8: usdc_mint[R]`, `9: token_program[R]`, `10: system_program[R]`,
/// `11: global_config[R]` (REQUIRED; verified via `load_verified_global_ref` to enforce `usdc_mint`)
#[inline(never)]
pub fn process_init_fair_genesis_auction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [creator, auction_acct, auction_auth_acct, usdc_vault, token_vault, creator_token_ata, creator_usdc_ata, launch_mint, usdc_mint, token_prog, sys_prog, global_acct, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(creator)?;
    require_writable(auction_acct)?;
    require_writable(usdc_vault)?;
    require_writable(token_vault)?;
    require_writable(creator_token_ata)?;
    require_writable(creator_usdc_ata)?;
    verify_token_program(token_prog)?;

    let args: InitGenesisArgs = decode_packed_structured(payload)?;
    if args.total_supply_lots == 0
        || args.anchor_floor_price_micro == 0
        || args.organic_quorum_micro == 0
        || args.max_bid_usdc_micro == 0
        || !is_valid_genesis_target_kind(args.target_kind)
        || args.vest_slots == 0
        || args.min_slot_delay > args.vest_slots
        || args.min_slot_delay > 250
    {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    if args.target_kind == GENESIS_TARGET_PREDICTION
        && args.anchor_floor_price_micro > PREDICTION_PROB_SCALE_MICRO
    {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }

    // `[P1-1]`: Unconditionally verify canonical `GlobalConfig`, canonical `usdc_mint`,
    // `launch_mint != usdc_mint`, and `target_mint_or_market == launch_mint` for Spot launches.
    let clearing_id = MERIDIAN_CLEARING_PROGRAM_ID_BYTES;
    {
        let global = load_verified_global_ref(global_acct, &clearing_id)?;
        if usdc_mint.key() != &global.usdc_mint || launch_mint.key() == usdc_mint.key() {
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
    }
    if args.target_kind == GENESIS_TARGET_SPOT && &args.target_mint_or_market != launch_mint.key() {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }

    let pol_reserve_lots = checked_u128_to_u64(mul_div_u128_floor(
        args.total_supply_lots as u128,
        POL_RESERVE_BPS as u128,
        10_000,
    ))
    .map_err(to_program_error)?;
    let auctionable_supply = args.total_supply_lots.saturating_sub(pol_reserve_lots);
    if pol_reserve_lots == 0 || auctionable_supply == 0 {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }

    verify_fair_genesis_pda(auction_acct, args.auction_id, args.bump, program_id)?;
    verify_auction_auth_pda(
        auction_auth_acct,
        args.auction_id,
        args.auth_bump,
        program_id,
    )?;
    let usdc_vbump = verify_genesis_usdc_vault_pda(usdc_vault, args.auction_id, program_id)?;
    let tok_vbump = verify_genesis_token_vault_pda(token_vault, args.auction_id, program_id)?;

    let (ct_mint, ct_owner) = read_spl_token_mint_and_owner(creator_token_ata)?;
    let (cu_mint, cu_owner) = read_spl_token_mint_and_owner(creator_usdc_ata)?;
    if &ct_mint != launch_mint.key() || &cu_mint != usdc_mint.key() {
        return Err(ProgramError::InvalidAccountData);
    }
    if &ct_owner != creator.key() || &cu_owner != creator.key() {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    let id_le = args.auction_id.to_le_bytes();
    let bump_b = [args.bump];
    let auction_seeds = [
        Seed::from(SEED_FAIR_GENESIS),
        Seed::from(id_le.as_slice()),
        Seed::from(bump_b.as_slice()),
    ];
    allocate_structured_pda(
        creator,
        auction_acct,
        sys_prog,
        program_id,
        FAIR_GENESIS_AUCTION_SIZE,
        &auction_seeds,
    )?;

    let uvb_b = [usdc_vbump];
    let u_seeds = [
        Seed::from(SEED_GENESIS_USDC_VAULT),
        Seed::from(id_le.as_slice()),
        Seed::from(uvb_b.as_slice()),
    ];
    init_spl_token_pda(
        creator,
        usdc_vault,
        usdc_mint,
        auction_auth_acct.key(),
        token_prog,
        sys_prog,
        &u_seeds,
    )?;

    let tvb_b = [tok_vbump];
    let t_seeds = [
        Seed::from(SEED_GENESIS_TOKEN_VAULT),
        Seed::from(id_le.as_slice()),
        Seed::from(tvb_b.as_slice()),
    ];
    init_spl_token_pda(
        creator,
        token_vault,
        launch_mint,
        auction_auth_acct.key(),
        token_prog,
        sys_prog,
        &t_seeds,
    )?;

    // Escrow 100% launch token supply + optional TEE bond
    spl_transfer_from_user(
        creator_token_ata,
        token_vault,
        creator,
        token_prog,
        args.total_supply_lots,
    )?;
    if args.tee_bond_micro > 0 {
        spl_transfer_from_user(
            creator_usdc_ata,
            usdc_vault,
            creator,
            token_prog,
            args.tee_bond_micro,
        )?;
    }

    let current_slot = read_clock_slot(1_000);
    let w_min_slot = current_slot
        .checked_add(DEFAULT_W_MIN_SLOTS)
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    let w_max_slot = current_slot
        .checked_add(DEFAULT_W_MAX_SLOTS)
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    let extra_p1_delay = args
        .min_slot_delay
        .saturating_sub(DEFAULT_CHALLENGE_WINDOW_SLOTS);
    let p2_end_slot = w_max_slot
        .checked_add(DEFAULT_CHALLENGE_WINDOW_SLOTS)
        .and_then(|v| v.checked_add(extra_p1_delay))
        .and_then(|v| v.checked_add(400))
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    let p2_reveal_end_slot = p2_end_slot
        .checked_add(args.min_slot_delay)
        .and_then(|v| v.checked_add(DEFAULT_REVEAL_GRACE_SLOTS))
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    let vest_end_slot = p2_reveal_end_slot
        .checked_add(args.vest_slots)
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;

    let mut auction = init_structured_zero_copy::<FairGenesisAuction>(auction_acct, program_id)?;
    if auction.creator != [0u8; 32] {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    auction.auction_id = args.auction_id;
    auction.creator = *creator.key();
    auction.target_mint_or_market = args.target_mint_or_market;
    auction.usdc_vault = *usdc_vault.key();
    auction.token_vault = *token_vault.key();
    auction.total_supply_lots = args.total_supply_lots;
    auction.pol_reserve_lots = pol_reserve_lots;
    auction.p2_supply_lots = auctionable_supply;
    auction.vest_slots = args.vest_slots;
    auction.anchor_floor_price_micro = args.anchor_floor_price_micro;
    auction.organic_quorum_micro = args.organic_quorum_micro;
    auction.max_bid_usdc_micro = args.max_bid_usdc_micro;
    auction.anti_spam_fee_micro = DEFAULT_ANTI_SPAM_FEE_MICRO;
    auction.tee_bond_micro = args.tee_bond_micro;
    auction.start_slot = current_slot;
    auction.w_min_slot = w_min_slot;
    auction.w_max_slot = w_max_slot;
    auction.p2_end_slot = p2_end_slot;
    auction.p2_reveal_end_slot = p2_reveal_end_slot;
    auction.vest_end_slot = vest_end_slot;
    auction.min_slot_delay = args.min_slot_delay;
    auction.p1_fee_bps = P1_DEFAULT_FEE_BPS;
    auction.p2_fee_bps = P2_DEFAULT_FEE_BPS;
    auction.skim_tier1_bps = SKIM_TIER1_DEFAULT_BPS;
    auction.skim_tier2_bps = SKIM_TIER2_DEFAULT_BPS;
    auction.phase = GENESIS_PHASE_P1_OPEN;
    auction.target_kind = args.target_kind;
    auction.bump = args.bump;
    auction.auth_bump = args.auth_bump;
    let tick_step_bps = if args.target_kind == GENESIS_TARGET_PREDICTION
        && args.anchor_floor_price_micro < 50_000
    {
        375
    } else {
        250
    };
    init_bucket_tick_grid_for_target(
        &mut auction.bucket_tick_prices_micro,
        args.anchor_floor_price_micro,
        tick_step_bps,
        args.target_kind,
    );

    Ok(())
}

/// Opcode `0x89`: `CommitGenesisBid`
/// Accounts:
/// `0: bidder[S,W]`, `1: bidder_usdc_ata[W]`, `2: auction_pda[W]`, `3: bid_receipt_pda[W]`,
/// `4: usdc_vault[W]`, `5: token_program[R]`, `6: system_program[R]`
#[inline(never)]
pub fn process_commit_genesis_bid(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [bidder, bidder_usdc_ata, auction_acct, bid_receipt_acct, usdc_vault, token_prog, sys_prog, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(bidder)?;
    require_writable(bidder_usdc_ata)?;
    require_writable(auction_acct)?;
    require_writable(bid_receipt_acct)?;
    require_writable(usdc_vault)?;
    verify_token_program(token_prog)?;

    let args: CommitBidArgs = decode_packed_structured(payload)?;
    if args.bid_commit == [0u8; 32] {
        return Err(to_program_error(StructuredError::InvalidCommitPreimage));
    }
    verify_genesis_bid_pda(
        bid_receipt_acct,
        auction_acct.key(),
        bidder.key(),
        args.bid_seq,
        args.receipt_bump,
        program_id,
    )?;

    // Pre-validate auction phase, slot cutoffs, bid cap, and bidder USDC ATA mint/owner
    // before allocating `bid_receipt_acct`.
    let current_slot = {
        let auction = load_structured_ref::<FairGenesisAuction>(auction_acct, program_id)?;
        verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
        if usdc_vault.key() != &auction.usdc_vault {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_usdc_ata)?;
        if bidder_usdc_ata.key() == usdc_vault.key()
            || ata_mint != vault_mint
            || &ata_owner != bidder.key()
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let fallback_slot = match auction.phase {
            GENESIS_PHASE_P2_CCA | GENESIS_PHASE_TEE_FALLBACK_REVEAL => {
                auction.challenge_end_slot.max(auction.start_slot)
            }
            _ => auction.start_slot,
        };
        let slot = read_clock_slot(fallback_slot);
        match auction.phase {
            GENESIS_PHASE_P1_OPEN => {
                if slot > auction.w_max_slot
                    || auction.bid_count >= (1u32 << MAX_MERKLE_DEPTH)
                {
                    return Err(to_program_error(StructuredError::InvalidGenesisPhase));
                }
            }
            GENESIS_PHASE_P2_CCA | GENESIS_PHASE_TEE_FALLBACK_REVEAL => {
                if slot >= auction.p2_end_slot {
                    return Err(to_program_error(StructuredError::InvalidGenesisPhase));
                }
            }
            _ => return Err(to_program_error(StructuredError::InvalidGenesisPhase)),
        }
        // `[P0-3]`: Globally unique monotonic `bid_seq == auction.bid_count` (`0, 1, 2, ...`).
        if args.bid_seq != auction.bid_count {
            return Err(to_program_error(StructuredError::InvalidCommitPreimage));
        }
        if args.escrow_usdc_micro == 0 || args.escrow_usdc_micro > auction.max_bid_usdc_micro {
            return Err(to_program_error(StructuredError::BidCapExceeded));
        }
        slot
    };

    let seq_le = args.bid_seq.to_le_bytes();
    let bump_b = [args.receipt_bump];
    let bid_seeds = [
        Seed::from(SEED_GENESIS_BID),
        Seed::from(auction_acct.key().as_slice()),
        Seed::from(bidder.key().as_slice()),
        Seed::from(seq_le.as_slice()),
        Seed::from(bump_b.as_slice()),
    ];
    allocate_structured_pda(
        bidder,
        bid_receipt_acct,
        sys_prog,
        program_id,
        GENESIS_BID_RECEIPT_SIZE,
        &bid_seeds,
    )?;

    let total_transfer = {
        let mut auction = load_structured_mut::<FairGenesisAuction>(auction_acct, program_id)?;
        let mut receipt =
            init_structured_zero_copy::<GenesisBidReceipt>(bid_receipt_acct, program_id)?;
        if receipt.bidder != [0u8; 32] {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }

        receipt.bidder = *bidder.key();
        receipt.bid_commit = args.bid_commit;
        receipt.auction_id = auction.auction_id;
        receipt.escrow_usdc_micro = args.escrow_usdc_micro;
        receipt.commit_slot = current_slot;
        receipt.bid_seq = args.bid_seq;
        receipt.status = BID_STATUS_COMMITTED;
        receipt.bump = args.receipt_bump;

        auction.bid_count = auction
            .bid_count
            .checked_add(1)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        auction.total_escrowed_usdc_micro = auction
            .total_escrowed_usdc_micro
            .checked_add(args.escrow_usdc_micro)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        auction.pol_usdc_micro = auction
            .pol_usdc_micro
            .checked_add(auction.anti_spam_fee_micro)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        auction.commit_chain_hash = advance_commit_chain_hash(
            &auction.commit_chain_hash,
            args.bid_seq,
            args.escrow_usdc_micro,
            &args.bid_commit,
        );

        args.escrow_usdc_micro
            .checked_add(auction.anti_spam_fee_micro)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?
    };

    spl_transfer_from_user(
        bidder_usdc_ata,
        usdc_vault,
        bidder,
        token_prog,
        total_transfer,
    )?;
    Ok(())
}

/// Opcode `0x8A`: `CancelGenesisBid`
/// Accounts:
/// `0: bidder[S,W]`, `1: bidder_usdc_ata[W]`, `2: auction_pda[W]`, `3: auction_auth_pda[R]`,
/// `4: bid_receipt_pda[W]`, `5: usdc_vault[W]`, `6: token_program[R]`
#[inline(never)]
pub fn process_cancel_genesis_bid(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [bidder, bidder_usdc_ata, auction_acct, auction_auth_acct, bid_receipt_acct, usdc_vault, token_prog, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(bidder)?;
    require_writable(bidder_usdc_ata)?;
    require_writable(auction_acct)?;
    require_writable(bid_receipt_acct)?;
    require_writable(usdc_vault)?;
    verify_token_program(token_prog)?;

    let args: CancelBidArgs = decode_packed_structured(payload)?;

    let (auction_id, auth_bump, refund_micro) = {
        let mut auction = load_structured_mut::<FairGenesisAuction>(auction_acct, program_id)?;
        verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
        verify_auction_auth_pda(
            auction_auth_acct,
            auction.auction_id,
            auction.auth_bump,
            program_id,
        )?;
        if usdc_vault.key() != &auction.usdc_vault {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }

        let mut receipt = load_structured_mut::<GenesisBidReceipt>(bid_receipt_acct, program_id)?;
        verify_genesis_bid_pda(
            bid_receipt_acct,
            auction_acct.key(),
            bidder.key(),
            args.bid_seq,
            receipt.bump,
            program_id,
        )?;
        if &receipt.bidder != bidder.key()
            || receipt.auction_id != auction.auction_id
            || receipt.bid_seq != args.bid_seq
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_usdc_ata)?;
        if bidder_usdc_ata.key() == usdc_vault.key()
            || ata_mint != vault_mint
            || ata_owner != receipt.bidder
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }

        let current_slot = read_clock_slot(auction.start_slot);
        let (refund, _penalty) = apply_cancel_genesis_bid(&mut auction, &mut receipt, current_slot)
            .map_err(to_program_error)?;
        (auction.auction_id, auction.auth_bump, refund)
    };

    if refund_micro > 0 {
        let id_le = auction_id.to_le_bytes();
        let auth_bump_b = [auth_bump];
        let auth_seeds = [
            Seed::from(SEED_AUCTION_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(auth_bump_b.as_slice()),
        ];
        spl_transfer_signed(
            usdc_vault,
            bidder_usdc_ata,
            auction_auth_acct,
            token_prog,
            refund_micro,
            &auth_seeds,
        )?;
    }

    Ok(())
}

/// Opcode `0x8B`: `FinalizeP1VrfClose`
/// Accounts: `0: relayer[S]`, `1: auction_pda[W]`, `2: global_config[R]`, `3: sysvar_ix[R]`,
/// optional `4: clearing_program[R]`
#[inline(never)]
pub fn process_finalize_p1_vrf_close(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [relayer, auction_acct, global_acct, sysvar_ix, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(relayer)?;
    require_writable(auction_acct)?;

    let args: FinalizeP1Args = decode_packed_structured(payload)?;
    let hdr_sz = core::mem::size_of::<FinalizeP1Args>();
    let entry_sz = core::mem::size_of::<FinalizeP1BucketEntry>();
    let n_buckets = args.num_nonzero_buckets as usize;
    if n_buckets > GENESIS_HISTOGRAM_BUCKETS {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    if payload.len() < hdr_sz.saturating_add(n_buckets.saturating_mul(entry_sz)) {
        return Err(to_program_error(StructuredError::PayloadTooShort));
    }

    if let Some(clearing_prog) = rest.first() {
        if clearing_prog.key() != &MERIDIAN_CLEARING_PROGRAM_ID_BYTES {
            return Err(ProgramError::IncorrectProgramId);
        }
    }
    let clearing_id = MERIDIAN_CLEARING_PROGRAM_ID_BYTES;
    let (tee_signers, tee_threshold) = {
        let global = load_verified_global_ref(global_acct, &clearing_id)?;
        (global.tee_enclave_signers, global.tee_quorum_threshold)
    };

    let mut auction = load_structured_mut::<FairGenesisAuction>(auction_acct, program_id)?;
    verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
    if auction.phase != GENESIS_PHASE_P1_OPEN {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    if auction.bid_count > (1u32 << MAX_MERKLE_DEPTH) {
        return Err(to_program_error(StructuredError::InvalidTemplateConfig));
    }
    let vrf_close_slot = args.vrf_close_slot;
    if !(auction.w_min_slot..=auction.w_max_slot).contains(&vrf_close_slot) {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    // `[P0-2]`: Enforce live `Clock::slot >= args.vrf_close_slot` (defeating slot-1 early close!).
    let current_slot = read_clock_slot(vrf_close_slot);
    if current_slot < vrf_close_slot {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    let active_bids = auction.bid_count.saturating_sub(auction.cancelled_count);
    if args.root_bid_count != active_bids
        || args.root_total_escrow_micro != auction.total_escrowed_usdc_micro
    {
        return Err(to_program_error(StructuredError::InvalidMerkleChallenge));
    }

    // `[P2-3]`: In-place `.fill(0)` avoids a 1,024-byte stack temporary on SBF.
    auction.price_histogram_usdc.fill(0);

    let mut seen_buckets = [0u8; 16];
    let mut bucket_sum_micro: u64 = 0;
    let mut i = 0usize;
    while i < n_buckets {
        let off = hdr_sz + i * entry_sz;
        let entry: FinalizeP1BucketEntry =
            read_packed(&payload[off..off + entry_sz]).map_err(to_program_error)?;
        let idx = entry.bucket_idx as usize;
        if idx >= GENESIS_HISTOGRAM_BUCKETS {
            auction.price_histogram_usdc.fill(0);
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        // `[P2-1]`: Reject non-zero demand in zero-price upper Prediction buckets or any
        // bucket whose tick price is strictly below `anchor_floor_price_micro`.
        if entry.amount_usdc_micro > 0
            && auction.bucket_tick_prices_micro[idx] < auction.anchor_floor_price_micro
        {
            auction.price_histogram_usdc.fill(0);
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        let byte_idx = idx >> 3;
        let bit_mask = 1u8 << (idx & 7);
        if (seen_buckets[byte_idx] & bit_mask) != 0 {
            auction.price_histogram_usdc.fill(0);
            return Err(to_program_error(StructuredError::InvalidTemplateConfig));
        }
        seen_buckets[byte_idx] |= bit_mask;
        bucket_sum_micro = match bucket_sum_micro.checked_add(entry.amount_usdc_micro) {
            Some(v) => v,
            None => {
                auction.price_histogram_usdc.fill(0);
                return Err(to_program_error(StructuredError::MathOverflow));
            }
        };
        auction.price_histogram_usdc[idx] = entry.amount_usdc_micro;
        i += 1;
    }
    let accounted_escrow_micro = match bucket_sum_micro.checked_add(args.below_floor_escrow_micro) {
        Some(v) => v,
        None => {
            auction.price_histogram_usdc.fill(0);
            return Err(to_program_error(StructuredError::MathOverflow));
        }
    };
    if accounted_escrow_micro != args.root_total_escrow_micro {
        auction.price_histogram_usdc.fill(0);
        return Err(to_program_error(StructuredError::InvalidMerkleChallenge));
    }

    // `[P0-1 / P0-2 / P0-6]`: Bind `sha256(price_histogram_usdc)`, `commit_chain_hash`,
    // `root_bid_count`, `root_total_escrow_micro`, and `below_floor_escrow_micro` into the
    // 3-of-5 TEE Ed25519 signature!
    let histogram_hash = hash_price_histogram_usdc(&auction.price_histogram_usdc);
    if let Err(err) = verify_tee_vrf_close_ed25519(
        sysvar_ix,
        args.ed25519_ix,
        &tee_signers,
        tee_threshold.max(3),
        auction_acct.key(),
        args.vrf_close_slot,
        &args.sum_tree_root,
        &histogram_hash,
        &auction.commit_chain_hash,
        args.root_bid_count as u64,
        args.root_total_escrow_micro,
        args.below_floor_escrow_micro,
    ) {
        auction.price_histogram_usdc.fill(0);
        return Err(err);
    }

    auction.sum_tree_root = args.sum_tree_root;
    auction.root_total_escrow_micro = args.root_total_escrow_micro;
    auction.root_bid_count = args.root_bid_count;
    auction.p1_end_bid_seq = auction.bid_count;

    let _summary =
        evaluate_p1_quorum_and_supply_at_slot(&mut auction, args.vrf_close_slot, current_slot)
            .map_err(to_program_error)?;
    Ok(())
}

/// Opcode `0x8C`: `ChallengeTeeSettlement`
/// Accounts:
/// `0: challenger[S,W]`, `1: challenger_usdc_ata[W]`, `2: auction_pda[W]`,
/// `3: auction_auth_pda[R]`, `4: bid_receipt_pda[R]`, `5: usdc_vault[W]`, `6: token_program[R]`
#[inline(never)]
pub fn process_challenge_tee_settlement(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [challenger, challenger_usdc_ata, auction_acct, auction_auth_acct, bid_receipt_acct, usdc_vault, token_prog, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(challenger)?;
    require_writable(challenger_usdc_ata)?;
    require_writable(auction_acct)?;
    require_writable(usdc_vault)?;
    verify_token_program(token_prog)?;

    let args: ChallengeTeeArgs = decode_packed_structured(payload)?;
    let hdr_sz = core::mem::size_of::<ChallengeTeeArgs>();
    let sib_sz = core::mem::size_of::<SumTreeSibling>();
    let depth = args.proof_depth as usize;
    if depth > MAX_MERKLE_DEPTH {
        return Err(to_program_error(StructuredError::InvalidMerkleChallenge));
    }
    let sibs_end = hdr_sz.saturating_add(depth.saturating_mul(sib_sz));
    if payload.len() < sibs_end {
        return Err(to_program_error(StructuredError::PayloadTooShort));
    }

    let mut siblings = [SumTreeSibling {
        hash: [0u8; 32],
        count: 0,
        _pad: 0,
        sum_usdc_micro: 0,
    }; MAX_MERKLE_DEPTH];
    let mut i = 0usize;
    while i < depth {
        let off = hdr_sz + i * sib_sz;
        siblings[i] = read_packed(&payload[off..off + sib_sz]).map_err(to_program_error)?;
        i += 1;
    }

    let (auction_id, auth_bump, bounty_micro) = {
        let mut auction = load_structured_mut::<FairGenesisAuction>(auction_acct, program_id)?;
        verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
        verify_auction_auth_pda(
            auction_auth_acct,
            auction.auction_id,
            auction.auth_bump,
            program_id,
        )?;
        if usdc_vault.key() != &auction.usdc_vault {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(challenger_usdc_ata)?;
        if challenger_usdc_ata.key() == usdc_vault.key()
            || ata_mint != vault_mint
            || &ata_owner != challenger.key()
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }

        let p1_bound = if auction.p1_end_bid_seq > 0 {
            auction.p1_end_bid_seq
        } else {
            auction.bid_count
        };
        let need_receipt = !(args.mode == 3 && args.leaf_index >= p1_bound);
        let receipt_ref = if need_receipt {
            let receipt = load_structured_ref::<GenesisBidReceipt>(bid_receipt_acct, program_id)?;
            verify_genesis_bid_pda(
                bid_receipt_acct,
                auction_acct.key(),
                &receipt.bidder,
                args.bid_seq,
                receipt.bump,
                program_id,
            )?;
            if receipt.auction_id != auction.auction_id || receipt.bid_seq != args.bid_seq {
                return Err(to_program_error(StructuredError::InvalidMerkleChallenge));
            }
            Some(receipt)
        } else {
            None
        };

        let (claimed_bidder, claimed_bid_seq, claimed_commit, reveal_storage) = if args.mode == 2 {
            let Some(receipt) = receipt_ref.as_deref() else {
                return Err(to_program_error(StructuredError::InvalidMerkleChallenge));
            };
            let rev: ChallengeMisbucketReveal =
                read_packed(&payload[sibs_end..]).map_err(to_program_error)?;
            let rev_px = rev.max_price_micro;
            let rev_salt = rev.salt;
            let rev_end = sibs_end.saturating_add(core::mem::size_of::<ChallengeMisbucketReveal>());
            let raw_leaf_hash: [u8; 32] = if payload.len() >= rev_end.saturating_add(32) {
                let mut h = [0u8; 32];
                h.copy_from_slice(&payload[rev_end..rev_end + 32]);
                h
            } else {
                [0u8; 32]
            };
            (
                receipt.bidder,
                receipt.bid_seq,
                raw_leaf_hash,
                Some((rev_px, rev_salt)),
            )
        } else {
            let is_raw_leaf_mode =
                args.mode == 3 || (args.mode == 1 && args.claimed_leaf_count != 1);
            let claimed_commit: [u8; 32] = if payload.len() >= sibs_end + 32 {
                let mut c = [0u8; 32];
                c.copy_from_slice(&payload[sibs_end..sibs_end + 32]);
                c
            } else if is_raw_leaf_mode || args.claimed_escrow_micro == 0 {
                [0u8; 32]
            } else {
                receipt_ref
                    .as_deref()
                    .map(|r| r.bid_commit)
                    .unwrap_or([0u8; 32])
            };
            let claimed_bidder: [u8; 32] = if payload.len() >= sibs_end + 64 {
                let mut b = [0u8; 32];
                b.copy_from_slice(&payload[sibs_end + 32..sibs_end + 64]);
                b
            } else if is_raw_leaf_mode || args.claimed_escrow_micro == 0 {
                [0u8; 32]
            } else {
                receipt_ref
                    .as_deref()
                    .map(|r| r.bidder)
                    .unwrap_or([0u8; 32])
            };
            let claimed_bid_seq: u32 = if payload.len() >= sibs_end + 68 {
                u32::from_le_bytes([
                    payload[sibs_end + 64],
                    payload[sibs_end + 65],
                    payload[sibs_end + 66],
                    payload[sibs_end + 67],
                ])
            } else {
                receipt_ref.as_deref().map(|r| r.bid_seq).unwrap_or(0)
            };
            (claimed_bidder, claimed_bid_seq, claimed_commit, None)
        };
        let reveal_preimage = reveal_storage.as_ref().map(|(px, s)| (*px, s));

        let current_slot = read_clock_slot(auction.p1_close_slot.saturating_add(1));
        let outcome = evaluate_tee_omission_challenge_with_count(
            &mut auction,
            auction_acct.key(),
            receipt_ref.as_deref(),
            current_slot,
            args.mode,
            &claimed_bidder,
            claimed_bid_seq,
            args.claimed_bucket_idx,
            args.claimed_leaf_count,
            args.claimed_escrow_micro,
            &claimed_commit,
            reveal_preimage,
            &siblings[..depth],
            args.leaf_index,
        )
        .map_err(to_program_error)?;

        (
            auction.auction_id,
            auction.auth_bump,
            outcome.challenger_bounty_micro,
        )
    };

    if bounty_micro > 0 {
        let id_le = auction_id.to_le_bytes();
        let auth_bump_b = [auth_bump];
        let auth_seeds = [
            Seed::from(SEED_AUCTION_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(auth_bump_b.as_slice()),
        ];
        spl_transfer_signed(
            usdc_vault,
            challenger_usdc_ata,
            auction_auth_acct,
            token_prog,
            bounty_micro,
            &auth_seeds,
        )?;
    }

    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn run_dispose_unrevealed_settled_batch(
    program_id: &Pubkey,
    auction: &mut FairGenesisAuction,
    auction_acct: &AccountInfo,
    auction_auth_acct: &AccountInfo,
    usdc_vault: &AccountInfo,
    token_prog: &AccountInfo,
    trailing: &[AccountInfo],
    items: &[RevealBidItem],
) -> ProgramResult {
    if auction.phase != GENESIS_PHASE_SETTLED {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    if items.is_empty() {
        return Err(to_program_error(StructuredError::InvalidLegCount));
    }
    let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;

    let id_le = auction.auction_id.to_le_bytes();
    let auth_bump_b = [auction.auth_bump];
    let auth_seeds = [
        Seed::from(SEED_AUCTION_AUTH),
        Seed::from(id_le.as_slice()),
        Seed::from(auth_bump_b.as_slice()),
    ];

    let mut i = 0usize;
    while i < items.len() {
        let receipt_acct = &trailing[i * 2];
        let bidder_ata = &trailing[i * 2 + 1];
        require_writable(receipt_acct)?;
        require_writable(bidder_ata)?;

        let refund = {
            let mut receipt = load_structured_mut::<GenesisBidReceipt>(receipt_acct, program_id)?;
            verify_genesis_bid_pda(
                receipt_acct,
                auction_acct.key(),
                &receipt.bidder,
                items[i].bid_seq,
                receipt.bump,
                program_id,
            )?;
            if receipt.auction_id != auction.auction_id || receipt.bid_seq != items[i].bid_seq {
                return Err(to_program_error(StructuredError::InvalidCommitPreimage));
            }
            let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_ata)?;
            if bidder_ata.key() == usdc_vault.key()
                || ata_mint != vault_mint
                || ata_owner != receipt.bidder
            {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            let (refund_micro, _penalty) =
                refund_unrevealed_settled_bid_receipt(auction, &mut receipt)
                    .map_err(to_program_error)?;
            refund_micro
        };

        if refund > 0 {
            spl_transfer_signed(
                usdc_vault,
                bidder_ata,
                auction_auth_acct,
                token_prog,
                refund,
                &auth_seeds,
            )?;
        }
        i += 1;
    }
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn run_abort_unmet_batch(
    program_id: &Pubkey,
    auction: &mut FairGenesisAuction,
    auction_acct: &AccountInfo,
    auction_auth_acct: &AccountInfo,
    usdc_vault: &AccountInfo,
    token_prog: &AccountInfo,
    trailing: &[AccountInfo],
    items: &[RevealBidItem],
) -> ProgramResult {
    if items.is_empty() && auction.phase == GENESIS_PHASE_ABORTED {
        return Err(to_program_error(StructuredError::InvalidLegCount));
    }
    // `[P1-2]`: Reject `GENESIS_PHASE_P1_OPEN` so an offline TEE MUST go through `0x8D:5`
    // (`run_tee_offline_timeout`), which slashes `tee_bond_micro`, and cannot bypass slashing via `0xFF`.
    if auction.phase == GENESIS_PHASE_INIT
        || auction.phase == GENESIS_PHASE_P1_OPEN
        || auction.phase == GENESIS_PHASE_SETTLED
    {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    let current_slot = read_clock_slot(auction.effective_p2_reveal_end_slot());
    if current_slot < auction.p2_end_slot {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    if auction.phase != GENESIS_PHASE_ABORTED
        && auction.unrevealed_committed_count() > 0
        && current_slot < auction.effective_p2_reveal_end_slot()
    {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    if auction.phase != GENESIS_PHASE_ABORTED && auction.p2_revealed_pending_settle > 0 {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    if auction.total_cleared_usdc_micro >= auction.organic_quorum_micro {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;

    let id_le = auction.auction_id.to_le_bytes();
    let auth_bump_b = [auction.auth_bump];
    let auth_seeds = [
        Seed::from(SEED_AUCTION_AUTH),
        Seed::from(id_le.as_slice()),
        Seed::from(auth_bump_b.as_slice()),
    ];

    let mut i = 0usize;
    while i < items.len() {
        let receipt_acct = &trailing[i * 2];
        let bidder_ata = &trailing[i * 2 + 1];
        require_writable(receipt_acct)?;
        require_writable(bidder_ata)?;

        let refund = {
            let mut receipt = load_structured_mut::<GenesisBidReceipt>(receipt_acct, program_id)?;
            verify_genesis_bid_pda(
                receipt_acct,
                auction_acct.key(),
                &receipt.bidder,
                items[i].bid_seq,
                receipt.bump,
                program_id,
            )?;
            if receipt.auction_id != auction.auction_id || receipt.bid_seq != items[i].bid_seq {
                return Err(to_program_error(StructuredError::InvalidCommitPreimage));
            }
            let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_ata)?;
            if bidder_ata.key() == usdc_vault.key()
                || ata_mint != vault_mint
                || ata_owner != receipt.bidder
            {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            refund_aborted_bid_receipt(auction, &mut receipt).map_err(to_program_error)?
        };

        if refund > 0 {
            spl_transfer_signed(
                usdc_vault,
                bidder_ata,
                auction_auth_acct,
                token_prog,
                refund,
                &auth_seeds,
            )?;
        }
        i += 1;
    }
    auction.phase = GENESIS_PHASE_ABORTED;
    Ok(())
}

/// Permissionless TEE offline timeout (`0x8D`, `phase == GENESIS_PHASE_P1_OPEN`,
/// `current_slot > w_max_slot + DEFAULT_CHALLENGE_WINDOW_SLOTS`): slashes offline TEE bond
/// (`50%` caller bounty if `caller_usdc_ata` passed / remainder to POL) and transitions
/// directly into `GENESIS_PHASE_TEE_FALLBACK_REVEAL` with 100% of auctionable supply.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn run_tee_offline_timeout(
    caller: &AccountInfo,
    auction: &mut FairGenesisAuction,
    auction_auth_acct: &AccountInfo,
    usdc_vault: &AccountInfo,
    token_prog: &AccountInfo,
    trailing: &[AccountInfo],
) -> ProgramResult {
    let timeout_slot = auction
        .w_max_slot
        .checked_add(DEFAULT_CHALLENGE_WINDOW_SLOTS)
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    let current_slot = read_clock_slot(timeout_slot.saturating_add(1));
    if current_slot <= timeout_slot {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }

    let bond = auction.tee_bond_micro;
    let mut bounty_micro = 0u64;
    let mut pol_add = bond;
    let mut bounty_ata_opt: Option<&AccountInfo> = None;
    if bond > 0 && !trailing.is_empty() {
        let caller_ata = &trailing[0];
        require_writable(caller_ata)?;
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(caller_ata)?;
        if caller_ata.key() == usdc_vault.key()
            || ata_mint != vault_mint
            || &ata_owner != caller.key()
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        bounty_micro = bond / 2;
        pol_add = bond.saturating_sub(bounty_micro);
        bounty_ata_opt = Some(caller_ata);
    }

    let p2_end_slot = current_slot
        .checked_add(400)
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    let p2_reveal_end_slot = p2_end_slot
        .checked_add(auction.min_slot_delay)
        .and_then(|v| v.checked_add(DEFAULT_REVEAL_GRACE_SLOTS))
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    let orig_vest_slots = if auction.vest_slots > 0 {
        auction.vest_slots
    } else {
        auction
            .vest_end_slot
            .saturating_sub(auction.effective_p2_reveal_end_slot())
    };
    let vest_end_slot = p2_reveal_end_slot
        .checked_add(orig_vest_slots)
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;

    auction.tee_bond_micro = 0;
    auction.tee_slashed = 1;
    auction.pol_usdc_micro = auction
        .pol_usdc_micro
        .checked_add(pol_add)
        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
    auction.p1_quorum_met = 0;
    auction.p1_supply_lots = 0;
    auction.p1_clearing_price_micro = 0;
    auction.p1_strict_fill_bps = 0;
    auction.p1_marginal_fill_bps = 0;
    auction.p2_supply_lots = auction.auctionable_supply_lots();
    auction.p2_end_slot = p2_end_slot;
    auction.p2_reveal_end_slot = p2_reveal_end_slot;
    auction.vest_end_slot = vest_end_slot;
    auction.p2_clearing_locked = 0;
    auction.p2_clearing_price_micro = 0;
    auction.p2_strict_fill_bps = 0;
    auction.p2_marginal_fill_bps = 0;
    auction.price_histogram_usdc.fill(0);
    auction.phase = GENESIS_PHASE_TEE_FALLBACK_REVEAL;

    if let Some(caller_ata) = bounty_ata_opt.filter(|_| bounty_micro > 0) {
        let id_le = auction.auction_id.to_le_bytes();
        let auth_bump_b = [auction.auth_bump];
        let auth_seeds = [
            Seed::from(SEED_AUCTION_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(auth_bump_b.as_slice()),
        ];
        spl_transfer_signed(
            usdc_vault,
            caller_ata,
            auction_auth_acct,
            token_prog,
            bounty_micro,
            &auth_seeds,
        )?;
    }
    Ok(())
}

/// Deterministic Phase 1 locked-price clearing (`[P0-4]`): strictly gated behind
/// `current_slot >= auction.challenge_end_slot`, settles every revealed P1 bid against the
/// global `(p1_clearing_price_micro, p1_strict_fill_bps, p1_marginal_fill_bps)` locked at `0x8B`
/// (NEVER re-solving per batch), and rolls unsold P1 supply into `p2_supply_lots` on `finalize_epoch == 1`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn run_p1_locked_clear_batch(
    program_id: &Pubkey,
    auction: &mut FairGenesisAuction,
    auction_acct: &AccountInfo,
    auction_auth_acct: &AccountInfo,
    usdc_vault: &AccountInfo,
    token_prog: &AccountInfo,
    trailing: &[AccountInfo],
    items: &[RevealBidItem],
    finalize_epoch: u8,
) -> ProgramResult {
    if finalize_epoch > 1 {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    let fallback_slot = auction
        .challenge_end_slot
        .max(auction.w_max_slot)
        .max(auction.start_slot)
        .saturating_add(auction.min_slot_delay);
    let current_slot = read_clock_slot(fallback_slot);
    // `[P0-4]`: Block ALL P1 clearing until the 50-slot challenge window has elapsed!
    if current_slot < auction.challenge_end_slot {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    if finalize_epoch == 0 && auction.p1_quorum_met == 0 {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }

    let n = items.len();
    if n > 0 {
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let mut i = 0usize;
        while i < n {
            let receipt_acct = &trailing[i * 2];
            let bidder_ata = &trailing[i * 2 + 1];
            require_writable(receipt_acct)?;
            require_writable(bidder_ata)?;
            let receipt = load_structured_ref::<GenesisBidReceipt>(receipt_acct, program_id)?;
            verify_genesis_bid_pda(
                receipt_acct,
                auction_acct.key(),
                &receipt.bidder,
                items[i].bid_seq,
                receipt.bump,
                program_id,
            )?;
            if receipt.auction_id != auction.auction_id || receipt.bid_seq != items[i].bid_seq {
                return Err(to_program_error(StructuredError::InvalidCommitPreimage));
            }
            if receipt.status != BID_STATUS_COMMITTED || receipt.phase_filled == BID_PHASE_ROLLED_P2
            {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
            verify_reveal_preimage_and_delay(
                auction,
                &receipt,
                current_slot,
                auction_acct.key(),
                items[i].max_price_micro,
                &items[i].salt,
            )
            .map_err(to_program_error)?;
            let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_ata)?;
            if bidder_ata.key() == usdc_vault.key()
                || ata_mint != vault_mint
                || ata_owner != receipt.bidder
            {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            i += 1;
        }
    }

    if finalize_epoch == 1 && auction.p1_quorum_met != 0 {
        let p1_unprocessed_after = auction
            .unrevealed_committed_count()
            .saturating_sub(auction._header_pad2)
            .saturating_sub(n as u32);
        let p1_delay_end = auction
            .challenge_end_slot
            .saturating_sub(DEFAULT_CHALLENGE_WINDOW_SLOTS)
            .saturating_add(auction.min_slot_delay);
        let p1_reveal_end_slot = auction
            .challenge_end_slot
            .max(p1_delay_end)
            .saturating_add(50);
        if p1_unprocessed_after > 0 && current_slot < p1_reveal_end_slot {
            return Err(to_program_error(StructuredError::InvalidGenesisPhase));
        }
    }

    if n > 0 {
        let id_le = auction.auction_id.to_le_bytes();
        let auth_bump_b = [auction.auth_bump];
        let auth_seeds = [
            Seed::from(SEED_AUCTION_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(auth_bump_b.as_slice()),
        ];

        let p1_clear = auction.p1_clearing_price_micro;
        let p1_strict_bps = auction.p1_strict_fill_bps as u64;
        let p1_marginal_bps = auction.p1_marginal_fill_bps as u64;

        let mut i = 0usize;
        while i < n {
            let receipt_acct = &trailing[i * 2];
            let bidder_ata = &trailing[i * 2 + 1];
            let refund_now = {
                let mut receipt =
                    load_structured_mut::<GenesisBidReceipt>(receipt_acct, program_id)?;
                let bucket_opt = find_bucket_idx_for_target(
                    &auction.bucket_tick_prices_micro,
                    items[i].max_price_micro,
                    auction.target_kind,
                );
                if let Some(b_idx) = bucket_opt {
                    let rem_p1_lots = auction.p1_supply_lots.saturating_sub(auction.p1_cleared_lots);
                    let (filled_lots, spent_usdc) = if auction.p1_quorum_met != 0
                        && p1_clear > 0
                        && rem_p1_lots > 0
                    {
                        let bucket_px = auction.bucket_tick_prices_micro[b_idx as usize];
                        let ratio_bps = if bucket_px > p1_clear {
                            p1_strict_bps
                        } else if bucket_px == p1_clear {
                            p1_marginal_bps
                        } else {
                            0u64
                        };
                        if ratio_bps > 0 {
                            let spent_cap = checked_u128_to_u64(mul_div_u128_floor(
                                receipt.escrow_usdc_micro as u128,
                                ratio_bps as u128,
                                10_000,
                            ))
                            .map_err(to_program_error)?;
                            let raw_lots = checked_u128_to_u64(div_u128_floor(
                                spent_cap as u128,
                                p1_clear as u128,
                            ))
                            .map_err(to_program_error)?;
                            let lots = raw_lots.min(rem_p1_lots);
                            let actual_spent = checked_u128_to_u64(
                                (lots as u128)
                                    .checked_mul(p1_clear as u128)
                                    .ok_or_else(|| {
                                        to_program_error(StructuredError::MathOverflow)
                                    })?,
                            )
                            .map_err(to_program_error)?;
                            (lots, actual_spent)
                        } else {
                            (0u64, 0u64)
                        }
                    } else {
                        (0u64, 0u64)
                    };

                    let refund = rollover_unspent_p1_to_p2(
                        auction,
                        &mut receipt,
                        filled_lots,
                        spent_usdc,
                        p1_clear,
                    );
                    if receipt.status != BID_STATUS_COMMITTED {
                        auction.revealed_count = auction.revealed_count.saturating_add(1);
                    } else if receipt.phase_filled == BID_PHASE_ROLLED_P2 {
                        auction._header_pad2 = auction._header_pad2.saturating_add(1);
                    }
                    refund
                } else {
                    // Below anchor floor (or > $1.00 on Prediction): 0-fill immediate full refund!
                    let escrow = receipt.escrow_usdc_micro;
                    auction.total_escrowed_usdc_micro =
                        auction.total_escrowed_usdc_micro.saturating_sub(escrow);
                    receipt.escrow_usdc_micro = 0;
                    receipt.entry_price_micro = 0;
                    receipt.refund_usdc_micro = receipt
                        .refund_usdc_micro
                        .checked_add(escrow)
                        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                    receipt.status = BID_STATUS_REFUNDED;
                    auction.revealed_count = auction.revealed_count.saturating_add(1);
                    escrow
                }
            };

            if refund_now > 0 {
                spl_transfer_signed(
                    usdc_vault,
                    bidder_ata,
                    auction_auth_acct,
                    token_prog,
                    refund_now,
                    &auth_seeds,
                )?;
            }
            i += 1;
        }
    }

    if finalize_epoch == 1 {
        // `[P1-2]`: Roll unsold P1 supply into `p2_supply_lots` and reset histogram for P2!
        let unsold_p1 = auction.p1_supply_lots.saturating_sub(auction.p1_cleared_lots);
        auction.p2_supply_lots = auction
            .p2_supply_lots
            .checked_add(unsold_p1)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        auction.p1_supply_lots = auction.p1_cleared_lots;
        auction.price_histogram_usdc.fill(0);
        auction.p2_clearing_locked = 0;
        auction.p2_clearing_price_micro = 0;
        auction.p2_strict_fill_bps = 0;
        auction.p2_marginal_fill_bps = 0;
        auction.phase = GENESIS_PHASE_P2_CCA;
    }

    Ok(())
}

/// Anti-cherry-picking Phase 2 CCA & TEE-Fallback reveal, global clearing lock, deterministic
/// batch settlement (with `p2_fee_bps = 50 bps` routed to POL), and exact `1.00x` parity POL
/// seeding on `finalize_epoch == 2`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn run_p2_reveal_and_settle_batch(
    program_id: &Pubkey,
    auction: &mut FairGenesisAuction,
    auction_acct: &AccountInfo,
    auction_auth_acct: &AccountInfo,
    usdc_vault: &AccountInfo,
    token_prog: &AccountInfo,
    trailing: &[AccountInfo],
    items: &[RevealBidItem],
    finalize_epoch: u8,
) -> ProgramResult {
    let fallback_slot = if finalize_epoch == 4 {
        auction
            .p2_end_slot
            .saturating_sub(1)
            .max(auction.start_slot.saturating_add(auction.min_slot_delay))
    } else {
        auction
            .effective_p2_reveal_end_slot()
            .max(auction.p2_end_slot)
            .max(auction.challenge_end_slot)
            .max(auction.w_max_slot)
            .max(auction.start_slot)
            .saturating_add(auction.min_slot_delay)
    };
    let current_slot = read_clock_slot(fallback_slot);

    match finalize_epoch {
        0 | 2 => {
            if current_slot < auction.p2_end_slot {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
        }
        3 => {
            if (auction.current_p2_epoch as usize) >= GENESIS_P2_EPOCHS {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
            let p2_start = auction.p2_end_slot.saturating_sub(400);
            let ep_close = p2_start
                .saturating_add((auction.current_p2_epoch as u64 + 1).saturating_mul(20))
                .min(auction.p2_end_slot);
            if current_slot < ep_close {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
            if !items.is_empty() && auction.p2_clearing_locked != 0 {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
        }
        4 => {
            if auction.p2_clearing_locked != 0
                || current_slot >= auction.effective_p2_reveal_end_slot()
            {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
        }
        _ => return Err(to_program_error(StructuredError::InvalidGenesisPhase)),
    }

    let n = items.len();
    let mut committed_in_batch = 0u32;
    let mut has_revealed_in_batch = false;

    if n > 0 {
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let mut i = 0usize;
        while i < n {
            let receipt_acct = &trailing[i * 2];
            let bidder_ata = &trailing[i * 2 + 1];
            require_writable(receipt_acct)?;
            require_writable(bidder_ata)?;
            let receipt = load_structured_ref::<GenesisBidReceipt>(receipt_acct, program_id)?;
            verify_genesis_bid_pda(
                receipt_acct,
                auction_acct.key(),
                &receipt.bidder,
                items[i].bid_seq,
                receipt.bump,
                program_id,
            )?;
            if receipt.auction_id != auction.auction_id || receipt.bid_seq != items[i].bid_seq {
                return Err(to_program_error(StructuredError::InvalidCommitPreimage));
            }
            let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_ata)?;
            if bidder_ata.key() == usdc_vault.key()
                || ata_mint != vault_mint
                || ata_owner != receipt.bidder
            {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            if receipt.status == BID_STATUS_COMMITTED {
                if auction.p2_clearing_locked != 0 {
                    return Err(to_program_error(StructuredError::InvalidGenesisPhase));
                }
                let p1_bound = auction.p1_end_bid_seq.max(auction.root_bid_count);
                if auction.phase == GENESIS_PHASE_P2_CCA
                    && auction.p1_quorum_met != 0
                    && receipt.phase_filled != BID_PHASE_ROLLED_P2
                    && (receipt.bid_seq < p1_bound
                        || (auction.challenge_end_slot > 0
                            && receipt.commit_slot < auction.challenge_end_slot))
                {
                    return Err(to_program_error(StructuredError::InvalidGenesisPhase));
                }
                verify_reveal_preimage_and_delay(
                    auction,
                    &receipt,
                    current_slot,
                    auction_acct.key(),
                    items[i].max_price_micro,
                    &items[i].salt,
                )
                .map_err(to_program_error)?;
                committed_in_batch = committed_in_batch.saturating_add(1);
            } else if receipt.status == BID_STATUS_REVEALED {
                if finalize_epoch != 0 && finalize_epoch != 2 {
                    return Err(to_program_error(StructuredError::InvalidGenesisPhase));
                }
                has_revealed_in_batch = true;
            } else {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
            i += 1;
        }
    }

    let unrevealed_after = auction
        .unrevealed_committed_count()
        .saturating_sub(committed_in_batch);
    let can_lock_after =
        unrevealed_after == 0 || current_slot >= auction.effective_p2_reveal_end_slot();
    if finalize_epoch == 2 && !can_lock_after {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }
    if finalize_epoch == 0 && has_revealed_in_batch && auction.p2_clearing_locked == 0 && !can_lock_after {
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }

    let id_le = auction.auction_id.to_le_bytes();
    let auth_bump_b = [auction.auth_bump];
    let auth_seeds = [
        Seed::from(SEED_AUCTION_AUTH),
        Seed::from(id_le.as_slice()),
        Seed::from(auth_bump_b.as_slice()),
    ];

    // Pass 1: Reveal all `BID_STATUS_COMMITTED` items in this batch into the global P2 histogram.
    if committed_in_batch > 0 {
        let mut i = 0usize;
        while i < n {
            let receipt_acct = &trailing[i * 2];
            let bidder_ata = &trailing[i * 2 + 1];
            let immediate_refund = {
                let mut receipt =
                    load_structured_mut::<GenesisBidReceipt>(receipt_acct, program_id)?;
                if receipt.status == BID_STATUS_COMMITTED {
                    let escrow = receipt.escrow_usdc_micro;
                    if let Some(b_idx) = find_bucket_idx_for_target(
                        &auction.bucket_tick_prices_micro,
                        items[i].max_price_micro,
                        auction.target_kind,
                    ) {
                        receipt.bucket_idx = b_idx;
                        receipt.entry_price_micro = items[i].max_price_micro;
                        receipt.status = BID_STATUS_REVEALED;
                        auction.price_histogram_usdc[b_idx as usize] = auction.price_histogram_usdc
                            [b_idx as usize]
                            .checked_add(escrow)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                        if receipt.phase_filled != BID_PHASE_ROLLED_P2 && escrow > 0 {
                            let start_ep =
                                (auction.current_p2_epoch as usize).min(GENESIS_P2_EPOCHS - 1);
                            let rem_eps = (GENESIS_P2_EPOCHS - start_ep) as u128;
                            let (per_ep_u128, rem_u128) = div_u128_rem(escrow as u128, rem_eps);
                            let per_ep = u64::try_from(per_ep_u128).unwrap_or(0);
                            let rem = u64::try_from(rem_u128).unwrap_or(0);
                            let mut e = start_ep;
                            while e < GENESIS_P2_EPOCHS {
                                auction.p2_epoch_demand_usdc[e] =
                                    auction.p2_epoch_demand_usdc[e].saturating_add(per_ep);
                                e += 1;
                            }
                            auction.p2_epoch_demand_usdc[start_ep] =
                                auction.p2_epoch_demand_usdc[start_ep].saturating_add(rem);
                        }
                        auction.revealed_count = auction.revealed_count.saturating_add(1);
                        auction.p2_revealed_pending_settle =
                            auction.p2_revealed_pending_settle.saturating_add(1);
                        0u64
                    } else {
                        // Below anchor floor: cannot win lots; refund 100% immediately!
                        auction.total_escrowed_usdc_micro =
                            auction.total_escrowed_usdc_micro.saturating_sub(escrow);
                        receipt.escrow_usdc_micro = 0;
                        receipt.entry_price_micro = 0;
                        receipt.refund_usdc_micro = receipt
                            .refund_usdc_micro
                            .checked_add(escrow)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                        receipt.status = BID_STATUS_REFUNDED;
                        auction.revealed_count = auction.revealed_count.saturating_add(1);
                        escrow
                    }
                } else {
                    0u64
                }
            };
            if immediate_refund > 0 {
                spl_transfer_signed(
                    usdc_vault,
                    bidder_ata,
                    auction_auth_acct,
                    token_prog,
                    immediate_refund,
                    &auth_seeds,
                )?;
            }
            i += 1;
        }
    }

    if finalize_epoch == 4 {
        return Ok(());
    }
    if finalize_epoch == 3 {
        let _ep = step_p2_cca_epoch_from_histogram(auction).map_err(to_program_error)?;
        return Ok(());
    }

    // Step 2: Lock global P2 uniform clearing once all bids revealed or reveal grace ended.
    if auction.p2_clearing_locked == 0 && can_lock_after {
        let _locked = lock_p2_global_clearing(auction).map_err(to_program_error)?;
    }

    // Step 3: Settle `BID_STATUS_REVEALED` receipts deterministically against locked global P2 clearing
    // with `p2_fee_bps` (`50 bps`) routed to POL.
    if auction.p2_clearing_locked != 0 && n > 0 {
        let p2_clear = auction.p2_clearing_price_micro;
        let p2_strict_bps = auction.p2_strict_fill_bps as u64;
        let p2_marginal_bps = auction.p2_marginal_fill_bps as u64;
        let fee_bps = auction.p2_fee_bps as u128;
        let ep_idx = (auction.current_p2_epoch as usize).min(GENESIS_P2_EPOCHS - 1);

        let mut i = 0usize;
        while i < n {
            let receipt_acct = &trailing[i * 2];
            let bidder_ata = &trailing[i * 2 + 1];
            let refund_now = {
                let mut receipt =
                    load_structured_mut::<GenesisBidReceipt>(receipt_acct, program_id)?;
                if receipt.status == BID_STATUS_REVEALED {
                    let escrow = receipt.escrow_usdc_micro;
                    let bucket_idx = receipt.bucket_idx as usize;
                    let bucket_px = if bucket_idx < GENESIS_HISTOGRAM_BUCKETS {
                        auction.bucket_tick_prices_micro[bucket_idx]
                    } else {
                        0
                    };
                    let p2_cleared = auction
                        .allocated_supply_lots
                        .saturating_sub(auction.p1_cleared_lots);
                    let rem_p2_lots = auction
                        .auctionable_supply_lots()
                        .saturating_sub(auction.allocated_supply_lots)
                        .min(auction.p2_supply_lots.saturating_sub(p2_cleared));
                    let ratio_bps = if bucket_px > p2_clear {
                        p2_strict_bps
                    } else if bucket_px == p2_clear {
                        p2_marginal_bps
                    } else {
                        0u64
                    };

                    let (lots, spent, p2_fee) = if ratio_bps > 0 && p2_clear > 0 && rem_p2_lots > 0
                    {
                        let ratio_budget = checked_u128_to_u64(mul_div_u128_floor(
                            escrow as u128,
                            ratio_bps as u128,
                            10_000,
                        ))
                        .map_err(to_program_error)?;
                        let net_token_budget = checked_u128_to_u64(mul_div_u128_floor(
                            ratio_budget as u128,
                            10_000,
                            10_000u128.saturating_add(fee_bps),
                        ))
                        .map_err(to_program_error)?;
                        let mut lots = checked_u128_to_u64(div_u128_floor(
                            net_token_budget as u128,
                            p2_clear as u128,
                        ))
                        .map_err(to_program_error)?
                        .min(rem_p2_lots);
                        let mut spent = checked_u128_to_u64(
                            (lots as u128)
                                .checked_mul(p2_clear as u128)
                                .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?,
                        )
                        .map_err(to_program_error)?;
                        let mut p2_fee =
                            checked_u128_to_u64(mul_div_u128_ceil(spent as u128, fee_bps, 10_000))
                                .map_err(to_program_error)?;
                        if spent.saturating_add(p2_fee) > escrow && lots > 0 {
                            lots -= 1;
                            spent = checked_u128_to_u64(
                                (lots as u128)
                                    .checked_mul(p2_clear as u128)
                                    .ok_or_else(|| {
                                        to_program_error(StructuredError::MathOverflow)
                                    })?,
                            )
                            .map_err(to_program_error)?;
                            p2_fee = checked_u128_to_u64(mul_div_u128_ceil(
                                spent as u128,
                                fee_bps,
                                10_000,
                            ))
                            .map_err(to_program_error)?;
                        }
                        (lots, spent, p2_fee)
                    } else {
                        (0u64, 0u64, 0u64)
                    };

                    let total_cost = spent
                        .checked_add(p2_fee)
                        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                    let refund = escrow.saturating_sub(total_cost);
                    if lots > 0 {
                        receipt.allocated_lots = receipt
                            .allocated_lots
                            .checked_add(lots)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                        receipt.entry_price_micro = p2_clear;
                        receipt.status = BID_STATUS_CUSTODY_LOCKED;
                        receipt.phase_filled = BID_PHASE_2;
                        auction.allocated_supply_lots = auction
                            .allocated_supply_lots
                            .checked_add(lots)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                        auction.total_cleared_usdc_micro = auction
                            .total_cleared_usdc_micro
                            .checked_add(spent)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                        auction.pol_usdc_micro = auction
                            .pol_usdc_micro
                            .checked_add(p2_fee)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                        auction.epoch_allocated_lots[ep_idx] = auction.epoch_allocated_lots[ep_idx]
                            .checked_add(lots)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                        auction.epoch_raised_usdc[ep_idx] = auction.epoch_raised_usdc[ep_idx]
                            .checked_add(spent)
                            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                    } else {
                        receipt.entry_price_micro = 0;
                        receipt.status = BID_STATUS_REFUNDED;
                    }
                    auction.total_escrowed_usdc_micro = auction
                        .total_escrowed_usdc_micro
                        .saturating_sub(refund.saturating_add(p2_fee));
                    receipt.escrow_usdc_micro = 0;
                    receipt.refund_usdc_micro = receipt
                        .refund_usdc_micro
                        .checked_add(refund)
                        .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
                    auction.p2_revealed_pending_settle =
                        auction.p2_revealed_pending_settle.saturating_sub(1);
                    refund
                } else {
                    0u64
                }
            };
            if refund_now > 0 {
                spl_transfer_signed(
                    usdc_vault,
                    bidder_ata,
                    auction_auth_acct,
                    token_prog,
                    refund_now,
                    &auth_seeds,
                )?;
            }
            i += 1;
        }
    }

    if finalize_epoch == 2 {
        if auction.p2_clearing_locked == 0 || auction.p2_revealed_pending_settle > 0 {
            return Err(to_program_error(StructuredError::InvalidGenesisPhase));
        }
        if auction.total_cleared_usdc_micro < auction.organic_quorum_micro {
            return Err(to_program_error(StructuredError::QuorumNotMet));
        }

        let p2_cleared = auction
            .allocated_supply_lots
            .saturating_sub(auction.p1_cleared_lots);
        let last_clear = if p2_cleared > 0 && auction.p2_clearing_price_micro > 0 {
            auction.p2_clearing_price_micro
        } else if auction.p1_cleared_lots > 0 && auction.p1_clearing_price_micro > 0 {
            auction.p1_clearing_price_micro
        } else if auction.last_clearing_price_micro > 0 {
            auction.last_clearing_price_micro
        } else {
            auction.anchor_floor_price_micro.max(1)
        };

        // `[P0-5]`: Seed POL AMM strictly at exact `1.00x * last_clear` using dedicated
        // `pol_reserve_lots` + unsold auction lots; route excess USDC to `treasury_usdc_micro`!
        let unsold_total_lots = auction
            .total_supply_lots
            .saturating_sub(auction.allocated_supply_lots);
        let total_avail_usdc = auction
            .pol_usdc_micro
            .checked_add(auction.total_cleared_usdc_micro)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        let max_tokens_by_usdc = checked_u128_to_u64(div_u128_floor(
            total_avail_usdc as u128,
            last_clear as u128,
        ))
        .map_err(to_program_error)?;
        let pol_token_seed = unsold_total_lots.min(max_tokens_by_usdc);
        let pol_usdc_seed = checked_u128_to_u64(
            (pol_token_seed as u128)
                .checked_mul(last_clear as u128)
                .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?,
        )
        .map_err(to_program_error)?;
        let treasury_add = total_avail_usdc.saturating_sub(pol_usdc_seed);

        auction.last_clearing_price_micro = last_clear;
        auction.pol_token_lots = pol_token_seed;
        auction.pol_usdc_micro = pol_usdc_seed;
        auction.treasury_usdc_micro = auction
            .treasury_usdc_micro
            .checked_add(treasury_add)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;
        auction.total_escrowed_usdc_micro = auction
            .total_escrowed_usdc_micro
            .saturating_sub(auction.total_cleared_usdc_micro);

        // `[P1-7]`: Persist derived Prediction opening probability or Structured Note bookbuild
        // allocation directly in `FairGenesisAuction` at settlement.
        if auction.target_kind == GENESIS_TARGET_PREDICTION {
            auction.settlement_derived_bps =
                derive_prediction_opening_prob_bps(last_clear, auction.anchor_floor_price_micro);
        } else if auction.target_kind == GENESIS_TARGET_STRUCTURED_NOTE {
            let (book_shares, spread_bps) = compute_structured_bookbuild_allocation(
                last_clear,
                auction.anchor_floor_price_micro,
                auction.total_cleared_usdc_micro,
            )
            .map_err(to_program_error)?;
            auction.settlement_bookbuild_shares = book_shares;
            auction.settlement_derived_bps = spread_bps;
        }

        auction.phase = GENESIS_PHASE_SETTLED;
    }

    Ok(())
}

/// Opcode `0x8D`: `RevealAndClearGenesisBatch`
/// Modes (`finalize_epoch`):
/// - `0`: Deterministic batch clear/reveal (P1 locked clear after `challenge_end_slot`; P2 reveal / locked batch settle)
/// - `1`: P1 clear + transition `P1_CHALLENGE -> P2_CCA` (rolling unsold P1 supply to P2), OR TEE offline timeout in `P1_OPEN`
/// - `2`: Lock global P2 clearing, settle revealed receipts, seed POL at exact `1.00x` parity -> `GENESIS_PHASE_SETTLED`
/// - `3`: `StepP2CcaEpoch` (accumulate reveals + advance 20-epoch P2 CCA schedule)
/// - `4`: Reveal-only accumulation during P2 / Fallback (zero lots allocated until global lock)
/// - `5`: Explicit permissionless TEE offline timeout (`P1_OPEN -> TEE_FALLBACK_REVEAL` after `w_max_slot + 50`)
/// - `0xFE`: `DisposeUnrevealedSettled` (`10%` non-reveal penalty -> POL, `90%` refund)
/// - `0xFF`: `AbortUnmetGenesis` (`100%` refund on unmet quorum)
#[inline(never)]
pub fn process_reveal_and_clear_genesis_batch(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [caller, auction_acct, auction_auth_acct, usdc_vault, token_prog, trailing @ ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(caller)?;
    require_writable(auction_acct)?;
    require_writable(usdc_vault)?;
    verify_token_program(token_prog)?;

    let args: RevealClearArgs = decode_packed_structured(payload)?;
    let n = args.item_count as usize;
    let allow_empty = args.finalize_epoch == 1
        || args.finalize_epoch == 2
        || args.finalize_epoch == 3
        || args.finalize_epoch == 5
        || args.finalize_epoch == 0xFF;
    if n > MAX_REVEAL_BATCH || (n == 0 && !allow_empty) {
        return Err(to_program_error(StructuredError::InvalidLegCount));
    }
    let hdr_sz = core::mem::size_of::<RevealClearArgs>();
    let item_sz = core::mem::size_of::<RevealBidItem>();
    if payload.len() < hdr_sz.saturating_add(n.saturating_mul(item_sz)) {
        return Err(to_program_error(StructuredError::PayloadTooShort));
    }
    if trailing.len() < n.saturating_mul(2) {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    // Reject duplicate GenesisBidReceipt accounts in trailing pairs
    let mut items = [RevealBidItem {
        bid_seq: 0,
        _pad: [0; 4],
        max_price_micro: 0,
        salt: [0; 32],
    }; MAX_REVEAL_BATCH];
    let mut i = 0usize;
    while i < n {
        let off = hdr_sz + i * item_sz;
        items[i] = read_packed(&payload[off..off + item_sz]).map_err(to_program_error)?;
        let cur_key = trailing[i * 2].key();
        let mut p = 0usize;
        while p < i {
            if trailing[p * 2].key() == cur_key {
                return Err(to_program_error(StructuredError::DuplicateAccountAlias));
            }
            p += 1;
        }
        i += 1;
    }

    let mut auction = load_structured_mut::<FairGenesisAuction>(auction_acct, program_id)?;
    verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
    verify_auction_auth_pda(
        auction_auth_acct,
        auction.auction_id,
        auction.auth_bump,
        program_id,
    )?;
    if usdc_vault.key() != &auction.usdc_vault {
        return Err(to_program_error(StructuredError::UnauthorizedCaller));
    }

    if args.finalize_epoch == 0xFF {
        return run_abort_unmet_batch(
            program_id,
            &mut auction,
            auction_acct,
            auction_auth_acct,
            usdc_vault,
            token_prog,
            trailing,
            &items[..n],
        );
    }
    if args.finalize_epoch == 0xFE {
        return run_dispose_unrevealed_settled_batch(
            program_id,
            &mut auction,
            auction_acct,
            auction_auth_acct,
            usdc_vault,
            token_prog,
            trailing,
            &items[..n],
        );
    }

    if auction.phase == GENESIS_PHASE_P1_OPEN {
        if (args.finalize_epoch == 1 || args.finalize_epoch == 5) && n == 0 {
            return run_tee_offline_timeout(
                caller,
                &mut auction,
                auction_auth_acct,
                usdc_vault,
                token_prog,
                trailing,
            );
        }
        return Err(to_program_error(StructuredError::InvalidGenesisPhase));
    }

    if auction.phase == GENESIS_PHASE_P1_CHALLENGE {
        return run_p1_locked_clear_batch(
            program_id,
            &mut auction,
            auction_acct,
            auction_auth_acct,
            usdc_vault,
            token_prog,
            trailing,
            &items[..n],
            args.finalize_epoch,
        );
    }

    if auction.phase == GENESIS_PHASE_P2_CCA || auction.phase == GENESIS_PHASE_TEE_FALLBACK_REVEAL {
        return run_p2_reveal_and_settle_batch(
            program_id,
            &mut auction,
            auction_acct,
            auction_auth_acct,
            usdc_vault,
            token_prog,
            trailing,
            &items[..n],
            args.finalize_epoch,
        );
    }

    Err(to_program_error(StructuredError::InvalidGenesisPhase))
}

/// Opcode `0x8E`: `EarlySellGenesisAllocation`
/// Accounts:
/// `0: bidder[S,W]`, `1: bidder_usdc_ata[W]`, `2: auction_pda[W]`, `3: auction_auth_pda[R]`,
/// `4: bid_receipt_pda[W]`, `5: usdc_vault[W]`, `6: token_program[R]`
#[inline(never)]
pub fn process_early_sell_genesis_allocation(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [bidder, bidder_usdc_ata, auction_acct, auction_auth_acct, bid_receipt_acct, usdc_vault, token_prog, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(bidder)?;
    require_writable(bidder_usdc_ata)?;
    require_writable(auction_acct)?;
    require_writable(bid_receipt_acct)?;
    require_writable(usdc_vault)?;
    verify_token_program(token_prog)?;

    let args: EarlySellArgs = decode_packed_structured(payload)?;

    let (auction_id, auth_bump, payout_micro) = {
        let mut auction = load_structured_mut::<FairGenesisAuction>(auction_acct, program_id)?;
        verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
        verify_auction_auth_pda(
            auction_auth_acct,
            auction.auction_id,
            auction.auth_bump,
            program_id,
        )?;
        if usdc_vault.key() != &auction.usdc_vault {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if auction.phase != GENESIS_PHASE_SETTLED {
            return Err(to_program_error(StructuredError::InvalidGenesisPhase));
        }

        let mut receipt = load_structured_mut::<GenesisBidReceipt>(bid_receipt_acct, program_id)?;
        verify_genesis_bid_pda(
            bid_receipt_acct,
            auction_acct.key(),
            bidder.key(),
            args.bid_seq,
            receipt.bump,
            program_id,
        )?;
        if &receipt.bidder != bidder.key()
            || receipt.auction_id != auction.auction_id
            || receipt.bid_seq != args.bid_seq
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_usdc_ata)?;
        if bidder_usdc_ata.key() == usdc_vault.key()
            || ata_mint != vault_mint
            || ata_owner != receipt.bidder
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if receipt.status != BID_STATUS_CUSTODY_LOCKED {
            return Err(to_program_error(StructuredError::InvalidGenesisPhase));
        }

        let min_sell_slot = receipt.commit_slot.saturating_add(auction.min_slot_delay);
        let fallback_slot = auction.p2_end_slot.max(min_sell_slot);
        let current_slot = read_clock_slot(fallback_slot);
        if current_slot < min_sell_slot {
            return Err(to_program_error(StructuredError::SlotDelayNotElapsed));
        }
        if current_slot >= auction.vest_end_slot {
            return Err(to_program_error(StructuredError::InvalidGenesisPhase));
        }

        let outcome = execute_pol_early_sell_with_min_out(
            &mut auction,
            &mut receipt,
            args.lots_to_sell,
            args.min_usdc_out_micro,
        )
        .map_err(to_program_error)?;
        (
            auction.auction_id,
            auction.auth_bump,
            outcome.net_payout_usdc_micro,
        )
    };

    if payout_micro > 0 {
        let id_le = auction_id.to_le_bytes();
        let auth_bump_b = [auth_bump];
        let auth_seeds = [
            Seed::from(SEED_AUCTION_AUTH),
            Seed::from(id_le.as_slice()),
            Seed::from(auth_bump_b.as_slice()),
        ];
        spl_transfer_signed(
            usdc_vault,
            bidder_usdc_ata,
            auction_auth_acct,
            token_prog,
            payout_micro,
            &auth_seeds,
        )?;
    }

    Ok(())
}

/// Opcode `0x8F`: `ClaimVestedGenesisTokens`
/// Accounts:
/// `0: bidder[S,W]`, `1: bidder_token_ata[W]`, `2: auction_pda[W]`, `3: auction_auth_pda[R]`,
/// `4: bid_receipt_pda[W]`, `5: token_vault[W]`, `6: token_program[R]`
#[inline(never)]
pub fn process_claim_vested_genesis_tokens(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [bidder, bidder_token_ata, auction_acct, auction_auth_acct, bid_receipt_acct, token_vault, token_prog, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(bidder)?;
    require_writable(bidder_token_ata)?;
    require_writable(auction_acct)?;
    require_writable(bid_receipt_acct)?;
    require_writable(token_vault)?;
    verify_token_program(token_prog)?;

    let args: ClaimGenesisArgs = decode_packed_structured(payload)?;

    let (auction_id, auth_bump, claim_lots) = {
        let auction = load_structured_ref::<FairGenesisAuction>(auction_acct, program_id)?;
        verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
        verify_auction_auth_pda(
            auction_auth_acct,
            auction.auction_id,
            auction.auth_bump,
            program_id,
        )?;
        if token_vault.key() != &auction.token_vault {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if auction.phase != GENESIS_PHASE_SETTLED {
            return Err(to_program_error(StructuredError::InvalidGenesisPhase));
        }

        let current_slot = read_clock_slot(auction.vest_end_slot);
        if current_slot < auction.vest_end_slot {
            return Err(to_program_error(StructuredError::VestingNotUnlocked));
        }

        let mut receipt = load_structured_mut::<GenesisBidReceipt>(bid_receipt_acct, program_id)?;
        verify_genesis_bid_pda(
            bid_receipt_acct,
            auction_acct.key(),
            bidder.key(),
            args.bid_seq,
            receipt.bump,
            program_id,
        )?;
        if &receipt.bidder != bidder.key()
            || receipt.auction_id != auction.auction_id
            || receipt.bid_seq != args.bid_seq
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let (vault_mint, _) = read_spl_token_mint_and_owner(token_vault)?;
        let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(bidder_token_ata)?;
        if bidder_token_ata.key() == token_vault.key()
            || ata_mint != vault_mint
            || ata_owner != receipt.bidder
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if receipt.status != BID_STATUS_CUSTODY_LOCKED || receipt.allocated_lots == 0 {
            return Err(to_program_error(StructuredError::InsufficientShares));
        }

        let lots = receipt.allocated_lots;
        receipt.allocated_lots = 0;
        receipt.status = BID_STATUS_CLAIMED;
        (auction.auction_id, auction.auth_bump, lots)
    };

    let id_le = auction_id.to_le_bytes();
    let auth_bump_b = [auth_bump];
    let auth_seeds = [
        Seed::from(SEED_AUCTION_AUTH),
        Seed::from(id_le.as_slice()),
        Seed::from(auth_bump_b.as_slice()),
    ];
    spl_transfer_signed(
        token_vault,
        bidder_token_ata,
        auction_auth_acct,
        token_prog,
        claim_lots,
        &auth_seeds,
    )?;

    Ok(())
}

/// Opcode `0x90`: `ClaimTeeBond` — reclaims unslashed `tee_bond_micro` (strictly after
/// `challenge_end_slot > 0`), withdraws post-vesting `treasury_usdc_micro` on
/// `GENESIS_PHASE_SETTLED` (`current_slot >= vest_end_slot`), sweeps `pol_usdc_micro` strictly
/// to protocol `global.insurance_vault` on `GENESIS_PHASE_ABORTED` once
/// `allocated_supply_lots == 0 && total_escrowed_usdc_micro == 0` (also callable permissionlessly
/// by any signer when `[global_config[R], insurance_vault[W]]` is provided), and supports creator
/// launch-token reclaim on `GENESIS_PHASE_ABORTED` via optional trailing
/// `[token_vault[W], creator_token_ata[W]]`.
/// Accounts:
/// `0: caller[S]`, `1: creator_usdc_ata[W]`, `2: auction_pda[W]`, `3: auction_auth_pda[R]`,
/// `4: usdc_vault[W]`, `5: token_program[R]`,
/// optional `6..8: [token_vault[W], creator_token_ata[W]]` and/or `[global_config[R], protocol_treasury_ata[W]]`
#[inline(never)]
pub fn process_claim_tee_bond(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    _payload: &[u8],
) -> ProgramResult {
    let [caller, creator_usdc_ata, auction_acct, auction_auth_acct, usdc_vault, token_prog, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(caller)?;
    require_writable(auction_acct)?;
    require_writable(usdc_vault)?;
    verify_token_program(token_prog)?;

    let clearing_id = MERIDIAN_CLEARING_PROGRAM_ID_BYTES;
    let (token_reclaim_pair, protocol_treasury_pair) = if rest.len() >= 4 {
        (Some((&rest[0], &rest[1])), Some((&rest[2], &rest[3])))
    } else if rest.len() >= 2 {
        if rest[0].is_owned_by(&clearing_id) {
            (None, Some((&rest[0], &rest[1])))
        } else {
            (Some((&rest[0], &rest[1])), None)
        }
    } else {
        (None, None)
    };

    let (auction_id, auth_bump, creator_usdc_out, protocol_pol_out, reclaim_lots) = {
        let mut auction = load_structured_mut::<FairGenesisAuction>(auction_acct, program_id)?;
        verify_fair_genesis_pda(auction_acct, auction.auction_id, auction.bump, program_id)?;
        verify_auction_auth_pda(
            auction_auth_acct,
            auction.auction_id,
            auction.auth_bump,
            program_id,
        )?;
        if usdc_vault.key() != &auction.usdc_vault {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        let (vault_mint, _) = read_spl_token_mint_and_owner(usdc_vault)?;
        let is_creator = caller.key() == &auction.creator;
        if is_creator {
            require_writable(creator_usdc_ata)?;
            let (ata_mint, ata_owner) = read_spl_token_mint_and_owner(creator_usdc_ata)?;
            if creator_usdc_ata.key() == usdc_vault.key()
                || ata_mint != vault_mint
                || ata_owner != auction.creator
            {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
        } else if token_reclaim_pair.is_some()
            || protocol_treasury_pair.is_none()
            || auction.phase != GENESIS_PHASE_ABORTED
            || auction.allocated_supply_lots != 0
            || auction.total_escrowed_usdc_micro != 0
            || auction.pol_usdc_micro == 0
        {
            return Err(to_program_error(StructuredError::UnauthorizedCaller));
        }
        if let Some((global_acct, proto_ata)) = protocol_treasury_pair {
            require_writable(proto_ata)?;
            let global = load_verified_global_ref(global_acct, &clearing_id)?;
            let (proto_mint, _) = read_spl_token_mint_and_owner(proto_ata)?;
            if proto_ata.key() == usdc_vault.key()
                || proto_ata.key() != &global.insurance_vault
                || proto_mint != vault_mint
            {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
        }

        let fallback_slot = if auction.phase == GENESIS_PHASE_SETTLED
            && auction.tee_bond_micro == 0
            && auction.treasury_usdc_micro > 0
        {
            auction
                .vest_end_slot
                .max(auction.challenge_end_slot.saturating_add(1))
        } else {
            auction.challenge_end_slot.saturating_add(1)
        };
        let current_slot = read_clock_slot(fallback_slot);

        let mut reclaim_lots = 0u64;
        if let Some((token_vault, creator_token_ata)) = token_reclaim_pair.filter(|_| is_creator) {
            require_writable(token_vault)?;
            require_writable(creator_token_ata)?;
            if auction.phase != GENESIS_PHASE_ABORTED
                || auction.allocated_supply_lots != 0
                || auction.total_supply_lots == 0
                || current_slot <= auction.challenge_end_slot
            {
                return Err(to_program_error(StructuredError::InvalidGenesisPhase));
            }
            if token_vault.key() != &auction.token_vault {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            let (tv_mint, tv_owner) = read_spl_token_mint_and_owner(token_vault)?;
            let (ct_mint, ct_owner) = read_spl_token_mint_and_owner(creator_token_ata)?;
            if creator_token_ata.key() == token_vault.key()
                || ct_mint != tv_mint
                || ct_owner != auction.creator
                || &tv_owner != auction_auth_acct.key()
            {
                return Err(to_program_error(StructuredError::UnauthorizedCaller));
            }
            reclaim_lots = auction.total_supply_lots;
            auction.total_supply_lots = 0;
            auction.pol_reserve_lots = 0;
            auction.p2_supply_lots = 0;
        }

        let is_terminal =
            auction.phase == GENESIS_PHASE_SETTLED || auction.phase == GENESIS_PHASE_ABORTED;
        let bond = if is_creator
            && is_terminal
            && auction.challenge_end_slot > 0
            && current_slot > auction.challenge_end_slot
            && auction.tee_slashed == 0
            && auction.tee_bond_micro > 0
        {
            let b = auction.tee_bond_micro;
            auction.tee_bond_micro = 0;
            b
        } else {
            0
        };

        let treasury = if is_creator
            && auction.phase == GENESIS_PHASE_SETTLED
            && current_slot >= auction.vest_end_slot
            && auction.treasury_usdc_micro > 0
        {
            let t = auction.treasury_usdc_micro;
            auction.treasury_usdc_micro = 0;
            t
        } else {
            0
        };

        // Aborted `pol_usdc_micro` NEVER routes to creator; it sweeps strictly to verified
        // protocol `global.insurance_vault` when `protocol_treasury_pair` is supplied.
        let protocol_pol_out = if protocol_treasury_pair.is_some()
            && auction.phase == GENESIS_PHASE_ABORTED
            && auction.allocated_supply_lots == 0
            && auction.total_escrowed_usdc_micro == 0
            && auction.pol_usdc_micro > 0
        {
            let p = auction.pol_usdc_micro;
            auction.pol_usdc_micro = 0;
            p
        } else {
            0
        };

        let creator_usdc_out = bond
            .checked_add(treasury)
            .ok_or_else(|| to_program_error(StructuredError::MathOverflow))?;

        if creator_usdc_out == 0 && protocol_pol_out == 0 && reclaim_lots == 0 {
            let _ = claim_unslashed_tee_bond_at_slot(&mut auction, current_slot)
                .map_err(to_program_error)?;
        }

        (
            auction.auction_id,
            auction.auth_bump,
            creator_usdc_out,
            protocol_pol_out,
            reclaim_lots,
        )
    };

    let id_le = auction_id.to_le_bytes();
    let auth_bump_b = [auth_bump];
    let auth_seeds = [
        Seed::from(SEED_AUCTION_AUTH),
        Seed::from(id_le.as_slice()),
        Seed::from(auth_bump_b.as_slice()),
    ];
    if creator_usdc_out > 0 {
        spl_transfer_signed(
            usdc_vault,
            creator_usdc_ata,
            auction_auth_acct,
            token_prog,
            creator_usdc_out,
            &auth_seeds,
        )?;
    }
    if let Some((_, proto_ata)) = protocol_treasury_pair.filter(|_| protocol_pol_out > 0) {
        spl_transfer_signed(
            usdc_vault,
            proto_ata,
            auction_auth_acct,
            token_prog,
            protocol_pol_out,
            &auth_seeds,
        )?;
    }
    if let Some((token_vault, creator_token_ata)) =
        token_reclaim_pair.filter(|_| reclaim_lots > 0)
    {
        spl_transfer_signed(
            token_vault,
            creator_token_ata,
            auction_auth_acct,
            token_prog,
            reclaim_lots,
            &auth_seeds,
        )?;
    }

    Ok(())
}
