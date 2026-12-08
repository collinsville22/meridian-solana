import {
  type MarketQuoteTelemetry,
  MeridianMmBot,
  type MmBotConfig,
  type MmBotHandle,
  type MmBotMode,
  type MmBotStatus,
  type MmDevnetManifest,
  type MmTickSummary,
  loadMmDevnetManifest,
  resolveMmMakerKeypair,
  startMmBot,
} from "./bot.js";
import {
  DEFAULT_QUOTER_PARAMS,
  computeBinaryQuotes,
  computeBlackScholesScoreZ,
  computeCrossMarginGroupDeltaHedge,
  computePerpLadderQuotes,
  computeProbitReservationScoreQ64,
  clampPegOffsetI8,
  q64MicroUsdcToUsd,
  type BinaryDeltaExposureInput,
  type BinaryQuotePlan,
  type GroupDeltaHedgeResult,
  type PerpQuotePlan,
  type QuoterRiskParams,
} from "./quoter.js";
export * from "./mlp_as_quoter.js";
export * from "./rfq_quoter.js";
export * from "./keeper_crank.js";

export {
  DEFAULT_QUOTER_PARAMS,
  MeridianMmBot,
  clampPegOffsetI8,
  computeBinaryQuotes,
  computeBlackScholesScoreZ,
  computeCrossMarginGroupDeltaHedge,
  computePerpLadderQuotes,
  computeProbitReservationScoreQ64,
  q64MicroUsdcToUsd,
  loadMmDevnetManifest,
  resolveMmMakerKeypair,
  startMmBot,
  type BinaryDeltaExposureInput,
  type BinaryQuotePlan,
  type GroupDeltaHedgeResult,
  type MarketQuoteTelemetry,
  type MmBotConfig,
  type MmBotHandle,
  type MmBotMode,
  type MmBotStatus,
  type MmDevnetManifest,
  type MmTickSummary,
  type PerpQuotePlan,
  type QuoterRiskParams,
};

function parseCliConfig(argv: readonly string[]): MmBotConfig {
  let mode: MmBotMode = (process.env.MM_MODE as MmBotMode | undefined) ?? "gateway";
  let gatewayUrl = process.env.GATEWAY_URL ?? "http://localhost:4000";
  let rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
  let tickMs = Number(process.env.MM_TICK_MS ?? 500);
  let cancelOnShutdown = true;
  let enableRpiQuotes = process.env.MM_ENABLE_RPI === "1" || process.env.MM_ENABLE_RPI === "true";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--standalone") {
      mode = "standalone";
    } else if (arg === "--rpc") {
      mode = "rpc";
    } else if (arg === "--rpi") {
      enableRpiQuotes = true;
    } else if (arg === "--gateway" && argv[i + 1]) {
      gatewayUrl = argv[i + 1]!;
      i += 1;
    } else if (arg === "--rpc-url" && argv[i + 1]) {
      rpcUrl = argv[i + 1]!;
      i += 1;
    } else if (arg === "--tick-ms" && argv[i + 1]) {
      tickMs = Number(argv[i + 1]!);
      i += 1;
    } else if (arg === "--no-cancel-on-exit") {
      cancelOnShutdown = false;
    }
  }

  return {
    mode,
    gatewayUrl,
    rpcUrl,
    tickMs: Number.isFinite(tickMs) && tickMs > 0 ? tickMs : 500,
    cancelOnShutdown,
    enableRpiQuotes,
  };
}

if (import.meta.main) {
  const cfg = parseCliConfig(process.argv.slice(2));
  const handle = startMmBot(cfg);
  const status = handle.getStatus();
  console.log(
    `[mm-bot] started mode=${status.mode} maker=${status.makerPubkey} margin=${status.marginPubkey} tickMs=${cfg.tickMs}`
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const latest = handle.getStatus();
    console.log(
      `[mm-bot] received ${signal}; shutting down cleanly (ticks=${latest.tickCount} txOk=${latest.totalTxSubmitted} rssMb=${latest.rssMb})...`
    );
    await handle.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
