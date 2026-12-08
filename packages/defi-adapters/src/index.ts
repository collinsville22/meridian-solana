/**
 * `@meridian/defi-adapters` — Institutional Solana DeFi Composability & Execution Adapters
 * for Project MERIDIAN v2.
 *
 * Modules:
 * - `constants`: Devnet/Mainnet program presets, protocol economic constants, pure-integer bigint helpers
 * - `nav_oracle`: Deterministic NAV & conservative collateral oracle quotes + Pyth/Switchboard formatters
 * - `jupiter_amm`: Jupiter AMM routing adapter (`0x35:0` Tranches, `0x82`/`0x85` Structured Notes, `0x8E` Fair-Genesis POL)
 * - `kamino_adapter`: Kamino Lend ReserveConfig builder & strict fail-closed obligation health evaluator
 * - `marginfi_adapter`: Marginfi v2 BankConfig builder & strict fail-closed account health evaluator
 * - `jito_bam`: Jito BAM/ACE 3-tier execution, bounded tip math (`<= 0.05 SOL`), & RPC-fallback bundle submitter
 */

export * from "./constants.js";
export * from "./nav_oracle.js";
export * from "./jupiter_amm.js";
export * from "./kamino_adapter.js";
export * from "./marginfi_adapter.js";
export * from "./jito_bam.js";
