//! Error definitions for `meridian-core`.
//! All error codes are deterministic `u32` values compatible with Solana custom `ProgramError::Custom(u32)`.

/// Deterministic error codes returned by the MERIDIAN state machine.
#[repr(u32)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum MeridianError {
    InvalidDiscriminator = 6000,
    DuplicateAccountAlias = 6001,
    InsufficientMargin = 6002,
    OiCapExceeded = 6003,
    AmmSolvencyInvariant = 6004,
    OracleStaleOrInvalid = 6005,
    PostOnlyWouldCross = 6006,
    CircuitBreakerFrozen = 6007,
    /// `0x1778`: Crossing maker `MarginAccount` was not passed in trailing `accounts[5..K]`.
    MissingMakerMarginAccount = 6008,
    InvalidOpcode = 6009,
    PayloadTooShort = 6010,
    SlabFull = 6011,
    OrderNotFound = 6012,
    UnauthorizedCaller = 6013,
    MarketNotActive = 6014,
    MarketNotResolved = 6015,
    MarketAlreadyResolved = 6016,
    VaultVaRCapExceeded = 6017,
    AccountHealthy = 6018,
    InvalidEd25519Attestation = 6019,
    InsufficientBond = 6020,
    FastTrackNotUnlocked = 6021,
    PositionSlotsFull = 6022,
    MathOverflow = 6023,
    InvalidTickRange = 6024,
    InvalidAccountSize = 6025,
    InvalidAlignment = 6026,
    GlobalPaused = 6027,
    InsufficientVaultLiquidity = 6028,
    InvalidLeverageParameters = 6029,
    MissingMarketState = 6030,
    InvalidOptionParameters = 6031,
    OptionSeriesExpired = 6032,
    OptionSeriesNotExpired = 6033,
    InvalidTrancheKind = 6034,
    DepositsDisabled = 6035,
    DepositBelowMinimum = 6036,
    SlippageExceeded = 6037,
    WithdrawNoticeNotMatured = 6038,
    WithdrawEpochCapExceeded = 6039,
    StaleWithdrawTicket = 6040,
    MissingCollateralExt = 6041,
    CollateralMintMismatch = 6042,
    CollateralPledgeActive = 6043,
    InvalidCollateralSource = 6044,
    SeniorCovenantBreached = 6045,
    ClusterOiCapExceeded = 6046,
    TicketAlreadySettled = 6047,
}

impl MeridianError {
    #[inline(always)]
    pub const fn code(self) -> u32 {
        self as u32
    }
}

pub type MeridianResult<T = ()> = Result<T, MeridianError>;
