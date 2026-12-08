//! Deterministic error codes (`7000..=7035`) for `meridian-structured-core` and `meridian-structured`.

/// Deterministic error codes returned by the `meridian-structured` state machine.
#[repr(u32)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum StructuredError {
    InvalidDiscriminator = 7000,
    InvalidAccountSize = 7001,
    InvalidAlignment = 7002,
    InvalidOpcode = 7003,
    PayloadTooShort = 7004,
    UnauthorizedCaller = 7005,
    DuplicateAccountAlias = 7006,
    PoolPaused = 7007,
    SeriesNotActive = 7008,
    SeriesAlreadySettled = 7009,
    InvalidTemplateConfig = 7010,
    InvalidLegCount = 7011,
    DigitalCliffFreeze = 7012,
    SlippageExceeded = 7013,
    MathOverflow = 7014,
    OptionsMathFailed = 7015,
    InvalidOracleAttestation = 7016,
    InvalidRfqQuote = 7017,
    RfqExpired = 7018,
    RfqReplayNonce = 7019,
    ObservationNotDue = 7020,
    InsufficientNoticePeriod = 7021,
    InsufficientShares = 7022,
    SharesStillPledged = 7023,
    BreakerAlreadyTripped = 7024,
    InvalidGenesisPhase = 7025,
    BidCapExceeded = 7026,
    CancelWindowClosed = 7027,
    SlotDelayNotElapsed = 7028,
    InvalidCommitPreimage = 7029,
    ChallengeWindowExpired = 7030,
    InvalidMerkleChallenge = 7031,
    TeeAlreadySlashed = 7032,
    QuorumNotMet = 7033,
    VestingNotUnlocked = 7034,
    InsufficientPolLiquidity = 7035,
}

impl StructuredError {
    #[inline(always)]
    pub const fn code(self) -> u32 {
        self as u32
    }
}

pub type StructuredResult<T = ()> = Result<T, StructuredError>;
