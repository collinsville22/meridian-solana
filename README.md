<div align="center">

# MERIDIAN

**Perpetuals, Prediction Markets, Yield Vaults, Structured Notes, and Fair-Genesis Launches — inside one `#![no_std]` Solana Pinocchio clearinghouse.**

[![Live Terminal](https://img.shields.io/badge/Live_App-meridian--solana.vercel.app-0E8A56?style=for-the-badge)](https://meridian-solana.vercel.app)
[![Live Rust-FFI API](https://img.shields.io/badge/Live_API-Render_SVM_Gateway-1E56D9?style=for-the-badge)](https://meridian-backend-ah9x.onrender.com/api/health)
[![Devnet Proofs](https://img.shields.io/badge/Devnet_Proofs-7%2F7_Verified_%C2%B7_%240.00_Drift-141413?style=for-the-badge)](https://meridian-solana.vercel.app/proofs)
[![Core Program](https://img.shields.io/badge/Core_SBF-6MG9Lp%E2%80%A6TxtZG-E54816?style=for-the-badge)](https://solscan.io/account/6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG?cluster=devnet)
[![Structured Program](https://img.shields.io/badge/Structured_SBF-6GDnut%E2%80%A6asSq-6B675E?style=for-the-badge)](https://solscan.io/account/6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq?cluster=devnet)

</div>

<br/>

<p align="center">
  <a href="https://meridian-solana.vercel.app/perps/sol-perp">
    <img src="docs/assets/meridian-hero.png" alt="MERIDIAN Live Trading Terminal — SOL-PERP with Rust-FFI Order Book, Retail Shield, and 1-Click Event Hedge" width="100%" />
  </a>
</p>

---

## Watch MERIDIAN

<table>
  <tr>
    <td width="33.3%" align="center" valign="top">
      <a href="https://youtu.be/peXBI5qZpm8?si=QBH9NtQC-qN0zGti">
        <img src="https://img.youtube.com/vi/peXBI5qZpm8/maxresdefault.jpg" alt="MERIDIAN Live Product Demo" width="100%" />
      </a>
      <br/><br/>
      <strong><a href="https://youtu.be/peXBI5qZpm8?si=QBH9NtQC-qN0zGti">1. Live Product Demo</a></strong><br/>
      <sub>End-to-end walkthrough on Solana Devnet: trading SOL-PERP, hedging with a binary prediction, supplying MTUVE vaults, minting Structured Notes into margin, and Fair-Genesis launches.</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <a href="https://youtu.be/zrzmpey8eRA?si=Z3MXsBtjvQCu7TBV">
        <img src="https://img.youtube.com/vi/zrzmpey8eRA/maxresdefault.jpg" alt="MERIDIAN Product Pitch" width="100%" />
      </a>
      <br/><br/>
      <strong><a href="https://youtu.be/zrzmpey8eRA?si=Z3MXsBtjvQCu7TBV">2. Product Pitch</a></strong><br/>
      <sub>Why splitting perpetuals, predictions, yield, and token launches traps trader capital — and how MERIDIAN merges them into one compounding flywheel.</sub>
    </td>
    <td width="33.3%" align="center" valign="top">
      <a href="https://youtu.be/AIEkf6UlF1s?si=XInjavYTuajTduq_">
        <img src="https://img.youtube.com/vi/AIEkf6UlF1s/maxresdefault.jpg" alt="MERIDIAN Technical Deep-Dive" width="100%" />
      </a>
      <br/><br/>
      <strong><a href="https://youtu.be/AIEkf6UlF1s?si=XInjavYTuajTduq_">3. Technical Deep-Dive</a></strong><br/>
      <sub>Inside the 60-opcode Pinocchio SBF core: 131 KB bitmap slabs, Form-B OR-pm-AMM, ACE priority lanes, 8-node SPAN, 4 KB Hyper-Simplex, and 50-slot Sum-Tree proofs.</sub>
    </td>
  </tr>
</table>

---

## The Problem: Your Wallet Is Split Across Five Walls

Right now, DeFi forces one trader to juggle five disconnected venues. You run a perpetual on one exchange, hedge an FOMC rate cut on a prediction market, park idle USDC in a lending vault, and ape a new token on a sniper-ridden launchpad.

Even when two positions directly offset each other — say, **Long `SOL-PERP`** paired with **`NO` on `SOL > $200 in 24H`** — separate venues cannot see each other's risk. You post double collateral, pay two spreads, and watch your perp get liquidated before your hedge even settles.

**MERIDIAN removes the walls.** Every perpetual, prediction market, permissionless meme slab, yield vault, structured note, and token launch shares **one on-chain clearinghouse** on Solana. Every dollar sitting in your `1,280 B` `MarginAccount` works everywhere at once.

---

## How the Whole System Fits Together

MERIDIAN is built as **two zero-copy Pinocchio Rust SBF programs** (`meridian-program` with 44 opcodes + `meridian-structured` with 16 opcodes = **60 live on-chain opcodes**) wired together via Cross-Program Invocation (CPI). Everything feeds one collateral pool:

<p align="center">
  <img src="docs/assets/meridian-architecture.svg" alt="MERIDIAN Dual-Program CPI Topology — One Unified Clearinghouse with 4 Interlocking Spokes" width="100%" />
</p>

### 1. Perpetuals & the On-Chain Rational Equation Engine
- **Core Perps & Multi-Collateral:** Trade `SOL-PERP`, `BTC-PERP`, and synthetic markets backed by **USDC**, **SOL**, live-yielding **JitoSOL** (staking yield continues accruing inside margin), or pledged SPL receipts (`0x4B`).
- **5-Op Fixed-Point Equation Engine (`ADD`, `SUB`, `MUL`, `DIV`, `CLAMP`):** Lets the clearinghouse price custom instruments natively in `Q64.64` fixed-point math — no external off-chain pricer required:
  - **Ratio Perps:** `SOL/ETH × 1000` (market `#9`)
  - **Event-Weighted Perps:** `SOL × P(FOMC)` (market `#10`) — a perpetual whose mark price automatically tracks both SOL spot and the live implied probability of a Fed rate cut
  - **Funding-Rate Swaps:** `SOL-FUND-SWAP` (market `#8`) with a `300s` EMA and a strict `±0.02% APR/s` slew cap so oracle spikes cannot blow out swap holders

### 2. Binary Predictions & the 4 KB Hyper-Simplex
- **Unified YES / Synthetic-NO Book:** Binary markets (`SOL-200-24H`, `FOMC-CUT25`, range buckets) match YES bids against Synthetic-NO asks on the exact same `OrderbookSlab` at `$1.00` par (`YesPrice + NoPrice = 1.00`), underpinned by an endogenous **Form-B `OR-pm-AMM`** liquidity curve that never runs dry.
- **4 KB Hyper-Simplex (`HyperSimplexMarket`, `4,096 B`):** Traditional prediction markets spin up a separate order book for every candidate in a 36-outcome race (`468` transactions, `~33.3 SOL` in rent). MERIDIAN packs **2 to 64 linked mutually exclusive outcomes into a single `4,096 B` PDA** with physical LMSR conservation (`pool_yes + Σ user_yes ≡ minted_sets`). Launching a 36-outcome market takes **1 transaction, `36,301 CUs`, and `0.014 SOL`**.
- **3-of-5 TEE Dynamic Consensus Resolution (`DCR`):** Event outcomes resolve via a 3-of-5 hardware-attested panel whose Ed25519 signatures verify directly inside the SBF runtime (`0xFFFF`).

### 3. Permissionless Micro-Slab Firewall (`ID ≥ 32,768`)
Anyone can launch a meme perpetual or binary prediction market across **3,285+ Pyth Lazer feeds** without governance approval:
- **Zero Core LP Contagion:** Community markets live on compact `9,264 B` slabs (`CompactBinarySlab`, promoting to full `131,072 B` CLOBs on demand via `0x07B` in `11,196 CUs`). Inside liquidation opcode `0x20`, any market with `ID ≥ 32,768` hard-forces `opt_mlp_vault = None` — a violent meme-coin wick can **never** touch core liquidity providers.
- **Creator Incentives & Graduation:** Market creators earn **20% of trading fees**. Once a community market clears **4 on-chain graduation gates (`0x47:0`)** — sustained volume, open interest, liquidity depth, and age — it promotes cleanly into the core cross-margin set.

### 4. Earn: 4-Layer MTUVE Safety Vaults, Prediction LP & RPI Cashback
Liquidity on MERIDIAN is not a single undifferentiated pool where conservative depositors eat tail-risk blowups. It is split into a **4-layer MTUVE waterfall** backed by real protocol revenue (**55% of Perp fees + 62% of Structured Note spreads**):

| Tranche | Role in Crash Waterfall | Risk Profile | Real Flow Yield |
| :--- | :--- | :--- | :--- |
| **1. SITG (Skin-in-the-Game)** | Protocol first-loss buffer | Absorbs dust & initial bad debt | Protocol reserve |
| **2. `mTAIL` (Junior Tail)** | Second loss absorber | High-conviction tail underwriting | **~29.3% APY** |
| **3. `mLP` (Core Backstop)** | Market-making & liquidation backstop | Balanced fee capture across perps & notes | **~18.5% APY** |
| **4. `mUSD-Senior`** | **ADL-Exempt Senior Tranche** | Protected by 3 layers below (`$0` loss in crash waterfall) | **~8.3% APY** |

- **Direct Prediction LPs:** Liquidity providers can also fund individual binary `OR-pm-AMM` books and `HyperSimplexMarket` pools directly to earn spread fees.
- **Retail Price Improvement (`ORDER_FLAG_RPI`):** Retail orders flagged `RPI` are protected from toxic HFT sniping and automatically receive **TEE-VRF cashback rebates** computed on-chain via `SipHash-2-4` in `< 80 CUs`.
- **Capital Recycling (`0x4B`):** Every vault issues a standard SPL receipt token that you can pledge straight back into your trading margin account at up to **90% LTV**.

<p align="center">
  <a href="https://meridian-solana.vercel.app/earn">
    <img src="docs/assets/meridian-earn.png" alt="MERIDIAN Earn — 4-Layer MTUVE Safety Ladder, Crash-Waterfall Simulator, and 90% LTV SPL Receipt Margin" width="100%" />
  </a>
</p>

### 5. 14 Structured Notes That Double as Trading Margin
`meridian-structured` (`6GDnut…asSq`, opcodes `0x80..=0x86`) bundles live MERIDIAN perpetual and prediction legs through CPI into **14 one-click structured notes** across four families:

| Category | Flagship Instruments | How They Work Under the Hood |
| :--- | :--- | :--- |
| **Delta-Neutral** | `mBASIS-SOL`, `mBASIS-BTC`, `mFUND-ARB` | Long spot/JitoSOL + short perp inside the clearinghouse; collects positive funding with zero directional exposure |
| **Principal-Protected** | `SOL Autocallable`, `Shark-Fin`, `Twin-Win`, `Snowball` | Combines senior yield with binary barrier prediction legs for bounded downside + boosted upside |
| **Covered Yield** | `SOL Covered Call`, `ETH Put-Write`, `Daily Range Accrual`, `BTC Collar` | Sells structured range/strike outcomes against collateralized inventory |
| **Pro-Custom** | `SOL² ETN`, `Event-Hedged Perp Note`, `Cross-Asset Basket` | Composable volatility, quadratic payoff, and macro-hedged bundles |

When users mint opposite exposures, the vault **nets offsetting risk internally** before touching the order book. Minting (`0x82`) returns a classic **SPL receipt token** — pledge it via **`0x4B` (`18,557 CUs`)** and your structured yield note immediately backs active Perp and Prediction positions.

### 6. Fair-Genesis Anti-Sniper Token Launches (`0x88..0x90`)
Most token launches on Solana are won in slot 0 by Jito snipers and dumped on retail by minute 3. MERIDIAN replaces that race with an **`8,192 B` `FairGenesisAuction`** inside `meridian-structured`:
- **Blind Sealed Bids + VRF Random Close:** Nobody knows the clearing price or the exact closing slot in advance, killing last-block sniping.
- **50-Slot Optimistic Sum-Tree Fraud Proofs (`0x8C`):** Anyone can verify the uniform clearing price over a 50-slot challenge window; if a sequencer misreports the clearing math, a watcher submits an `O(log N)` Sum-Tree proof and pockets a **50% slash bounty**.
- **0%-Tax Stop-Loss Vesting:** Holders who exit below their entry price pay **0% exit tax** (you are never trapped in a loser); only early profitable flips pay a decaying skim back to long-term holders.
- **Instant Core Bootstrapping:** Cleared liquidity flows straight into MERIDIAN Spot, Perp, Prediction, and Structured Note pools on day one.

---

## Under the Hood: Solana Pinocchio SBF Core

Both on-chain programs are written from scratch in **`#![no_std]` Pinocchio Rust** — **zero Anchor overhead, zero heap allocator (`pinocchio::no_allocator!()`), zero floating-point math (`#![deny(clippy::float_arithmetic)]`)**, and `< 512 B` stack frames using pure `Q64.64` and `U256` fixed-point arithmetic (`crates/meridian-math`).

<p align="center">
  <img src="docs/assets/meridian-ace-span.svg" alt="ACE Upper-Nibble Priority Lanes and 8-Node SPAN-on-SVM Atomic Cross-Margin Compression" width="100%" />
</p>

### 1. Zero-Copy `131,072 B` `OrderbookSlab` with `O(1)` Bitmap Matching
Each full market slab holds **`10,000` discrete price ticks** and **`1,508` resting orders** mapped straight into account memory via `bytemuck`. A 2-level bitset (`3 × u64` L1 + `157 × u64` L2) finds the best bid or ask in **`O(1)` CPU instructions** (`leading_zeros` / `trailing_zeros`) without scanning arrays or allocating heap memory.

### 2. ACE Upper-Nibble Priority (`opcode >> 4`)
Every instruction byte in `meridian-program` encodes its execution priority in its upper nibble so validator schedulers and keeper bundles order the slot deterministically:
- **Tier 0 (`0x0_`) — Oracle Sync (`0x02`):** Fresh Pyth Lazer prices land first.
- **Tier 1 (`0x1_`) — Maker Cancels (`0x10`):** Market makers pull stale quotes *before* takers execute — eliminating toxic adverse selection and letting LPs quote tighter spreads.
- **Tier 2 (`0x2_`) — Liquidations & Disputes (`0x20`, `0x25`):** Solvency protection clears ahead of new risk.
- **Tier 3 (`0x3_`) — Maker Posts & LP Deposits (`0x30`, `0x35`):** Fresh liquidity replenishes the book.
- **Tier 4 (`0x4_`) — Aggressive Takers & Sweeps (`0x40`, `0x46`, `0x4A`):** Takers and snipers always execute last.

### 3. `Sysvar::Instructions` Ed25519 Introspection (`0xFFFF`)
Every off-chain cryptographic input — **Pyth Lazer prices (`0x93C7D375`)**, **3-of-5 TEE DCR verdicts**, **TEE-VRF RPI cashback**, and **Maker RFQs** — is verified via Solana's native Ed25519 precompile with **`instruction_index == 0xFFFF`**, locking signature validation strictly inside the same instruction's own byte payload so cross-instruction replay attacks are impossible.

### 4. 8-Node SPAN-on-SVM & `0x46` Atomic 2-Leg Hedge
Inside every `1,280 B` `MarginAccount` (`4 Perp slots + 8 Outcome slots`), MERIDIAN runs an on-chain **8-Node SPAN portfolio stress test** on every margin-reducing action:
- **Pin-Risk Cliffs `{K−, K+}`:** Explicitly evaluates both sides of every binary strike cliff so discontinuous `$0 → $1` jumps never slip past linear delta approximations.
- **Endogenous pm-AMM Implied Volatility:** Reads live volatility directly from the prediction book instead of hardcoded constants.
- **Anti-Grief Jump-CVaR:** In thin order books, Initial Margin (`IM`) widens smoothly up to `+50%` to deter reckless leverage — while Maintenance Margin (`MM`) is **hard-capped at `1.25×`** so an attacker cannot spoof a thin book to force-liquidate healthy traders.
- **Opcode `0x46` Atomic Hedge:** Opens a Perpetual leg and its offsetting Prediction leg in **one atomic transaction**, cutting combined Initial Margin by up to **50%**.

---

## Live Solana Devnet Benchmarks & Cryptographic Proofs

Every number below is measured directly on **Solana Devnet** against our deployed SBF bytecode — not mocked or extrapolated.

### Measured Live Devnet SBF Compute Units

| Opcode | Instruction | Live Devnet CUs | What It Proves |
| :--- | :--- | :---: | :--- |
| **`0x07B`** | Promote Compact Slab → Full CLOB | **`11,196 CUs`** | On-demand graduation from `9,264 B` to `131,072 B` slab |
| **`0x42`** | Deposit Collateral (`MarginAccount`) | **`15,276 CUs`** | Zero-copy account update + SPL token vault credit |
| **`0x4B`** | Pledge SPL Receipt as Margin | **`18,557 CUs`** | Turns Earn / Structured Note SPL tokens into live trading collateral |
| **`0x4A`** | Compact Binary CLOB Sweep | **`20,604 CUs`** | Direct fill on a permissionless `9,264 B` micro-slab |
| **`0x89`** | Fair-Genesis Sealed Bid | **`24,255 CUs`** | Blind commit into `8,192 B` anti-sniper auction PDA |
| **`0x06`** | 36-Outcome Hyper-Simplex Init | **`36,301 CUs`** | Launches 36 mutually exclusive outcomes in **1 tx / `0.014 SOL`** |
| **`0x81`** | Dual-CPI Structured Note Init | **`46,965 CUs`** | Initializes a composable note linked to core clearinghouse PDAs |
| **`0x40`** | Hybrid `SOL-PERP` CLOB + AMM Fill | **`53,291 CUs`** | Full `O(1)` bitmap match + 8-node SPAN margin verification |
| **`0x82`** | Dual-CPI Structured Note Mint | **`150,070 CUs`** | Mints classic SPL receipt while routing hedged legs into core CPI |

### Deployed Devnet Artifacts & Continuous Verification

| Artifact | Address / Hash | Verification |
| :--- | :--- | :--- |
| **`meridian-program` (44 ops)** | [`6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG`](https://solscan.io/account/6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG?cluster=devnet) | `912,176 B` ELF · SHA-256 `0898fd475e…3bb5bd7` |
| **`meridian-structured` (16 ops)** | [`6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq`](https://solscan.io/account/6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq?cluster=devnet) | `263,960 B` ELF · SHA-256 `658acc279e…0fc88fb3` |
| **Canonical v0 ALT** | [`L8pH2bkU1wgJzxyk6CQADsL4figpyvKiBp7mXAwHpbL`](https://solscan.io/account/L8pH2bkU1wgJzxyk6CQADsL4figpyvKiBp7mXAwHpbL?cluster=devnet) | 35 indexed Devnet PDAs & vaults |
| **Verification Suite** | **7/7 Live Devnet Proofs** · **11/11 Rust SVM Chaos Scenarios** · **75/75 SDK Parity Tests** | **`$0.00` (`0 µUSDC`)** vault conservation drift across 33 live markets |

<p align="center">
  <a href="https://meridian-solana.vercel.app/proofs">
    <img src="docs/assets/meridian-proofs.png" alt="MERIDIAN Live Devnet Verification — 7/7 Verified Proofs, $0.00 Vault Diff, On-Chain ELF SHA-256 Match" width="100%" />
  </a>
</p>

---

## Repository Layout

```text
meridian-solana/
├── programs/
│   ├── meridian-program/          # Pinocchio #![no_std] SBF core clearinghouse (44 opcodes)
│   └── meridian-structured/       # Pinocchio #![no_std] SBF Structured Notes & Fair-Genesis (16 opcodes)
├── crates/
│   ├── meridian-math/             # Zero-float Q64.64 & U256 fixed-point math, Form-B pm-AMM, LMSR
│   ├── meridian-core/             # Zero-copy accounts, 131 KB bitmap slab, 8-node SPAN, 5-op equation engine
│   ├── meridian-svm/              # Solana runtime bindings, ACE dispatcher, 0xFFFF Ed25519 introspection
│   ├── meridian-structured-core/  # 14 Structured Note engines + 8 KB Fair-Genesis Sum-Tree logic
│   └── meridian-structured-svm/   # Dual-program CPI adapters for meridian-structured
├── packages/
│   ├── sdk/                       # TypeScript instruction builders, account decoders, Pyth Lazer & Devnet crank
│   └── defi-adapters/             # Collateral & external liquidity routing adapters
├── services/
│   ├── indexer-api/               # Bun HTTP/WS gateway + native Rust FFI SVM bridge (svm-bridge/)
│   ├── keeper-mesh/               # Pyth Lazer oracle sync, liquidation & resolution keepers
│   ├── mm-bot/                    # Reference market-making bot using Tier-1 cancel priority
│   └── watcher-bot/               # Fair-Genesis 50-slot Sum-Tree fraud-proof watcher
├── apps/
│   └── terminal/                  # React + Vite trading terminal (Perps, Predict, Earn, Notes, Genesis, Proofs)
├── deployments/
│   └── devnet.json                # Canonical Solana Devnet deployment manifest & Solscan proof links
└── scripts/                       # Devnet bootstrap, funding, deploy & full dynamic verification scripts
```

---

## Run Locally in 3 Commands

**Prerequisites:** [Bun `>= 1.2`](https://bun.sh) and [Rust `stable`](https://rustup.rs) (to compile the native `libmeridian_svm_bridge` FFI library).

```bash
# 1. Install workspace dependencies
bun install

# 2. Run the full SDK typecheck & 75-test parity suite
bun run typecheck:sdk && bun run test:sdk

# 3. Start the Rust-FFI Devnet gateway + trading terminal (two terminals)
MERIDIAN_DEVNET=1 bun run --cwd services/indexer-api start
bun run --cwd apps/terminal dev
```

Open `http://127.0.0.1:5173` — the terminal connects automatically to the local gateway (`:4000`) streaming live Solana Devnet state from `6MG9Lp…TxtZG` and `6GDnut…asSq`.

### Production Deployment Architecture
- **Frontend (Vercel):** Static Vite bundle served from `apps/terminal` (`vercel.json`) at [`meridian-solana.vercel.app`](https://meridian-solana.vercel.app).
- **Backend (Render):** Multi-stage Docker image (`Dockerfile.render`) compiling `libmeridian_svm_bridge.so` with `rust:1-slim`, serving the Bun `indexer-api` and embedded `0x02` Pyth Lazer Devnet oracle crank in `~87 MB` RAM at [`meridian-backend-ah9x.onrender.com`](https://meridian-backend-ah9x.onrender.com/api/health).

---

## License

Apache-2.0
