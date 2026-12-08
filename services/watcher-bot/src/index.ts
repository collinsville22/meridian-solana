/**
 * MERIDIAN v2 — Watcher Bot Public Package Exports & CLI Entrypoint.
 */

import { PublicKey } from "@solana/web3.js";
import { SYSTEM_PROGRAM_ID } from "@meridian/sdk";
import {
  DEFAULT_DEVNET_RPC_URL,
  DEFAULT_MAINNET_RPC_URL,
  DEFAULT_POLL_INTERVAL_MS,
  MeridianWatcherBot,
  type MeridianWatcherConfig,
} from "./watcher.js";
import type { MeridianNetwork } from "./liveness_monitor.js";

export * from "./sum_tree_auditor.js";
export * from "./liveness_monitor.js";
export * from "./watcher.js";

export interface ParsedWatcherCliOptions {
  readonly network: MeridianNetwork;
  readonly rpcUrl: string;
  readonly pollIntervalMs: number;
  readonly dryRun: boolean;
  readonly useAlt: boolean;
  readonly caller: PublicKey;
  readonly callerUsdcAta: PublicKey;
  readonly clearingProgramId?: PublicKey;
  readonly structuredProgramId?: PublicKey;
  readonly adminAuthority?: PublicKey;
  readonly once: boolean;
}

function readArgValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for CLI flag ${flag}`);
  }
  return value;
}

/**
 * Parse CLI arguments for `services/watcher-bot` (`--devnet`, `--mainnet`, `--dry-run`,
 * `--rpc <url>`, `--interval <ms>`, `--alt`, `--once`, `--caller <pk>`, `--caller-ata <pk>`,
 * `--clearing-program <pk>`, `--structured-program <pk>`, `--admin <pk>`).
 */
export function parseWatcherCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): ParsedWatcherCliOptions {
  let network: MeridianNetwork = env.MERIDIAN_NETWORK === "devnet" ? "devnet" : "mainnet";
  let rpcUrl: string | undefined = env.SOLANA_RPC_URL;
  let pollIntervalMs =
    env.WATCHER_POLL_INTERVAL_MS !== undefined
      ? Number.parseInt(env.WATCHER_POLL_INTERVAL_MS, 10)
      : DEFAULT_POLL_INTERVAL_MS;
  let dryRun = env.WATCHER_DRY_RUN === "true" || env.WATCHER_DRY_RUN === "1";
  let useAlt = env.WATCHER_USE_ALT === "true" || env.WATCHER_USE_ALT === "1";
  let once = false;
  let callerStr = env.WATCHER_CALLER_PUBKEY;
  let callerAtaStr = env.WATCHER_CALLER_USDC_ATA;
  let clearingProgramStr = env.MERIDIAN_CLEARING_PROGRAM_ID;
  let structuredProgramStr = env.MERIDIAN_STRUCTURED_PROGRAM_ID;
  let adminStr = env.MERIDIAN_ADMIN_PUBKEY;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case "--devnet":
        network = "devnet";
        break;
      case "--mainnet":
        network = "mainnet";
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--live":
        dryRun = false;
        break;
      case "--alt":
        useAlt = true;
        break;
      case "--once":
        once = true;
        break;
      case "--rpc":
        rpcUrl = readArgValue(argv, i, arg);
        i += 1;
        break;
      case "--interval":
        pollIntervalMs = Number.parseInt(readArgValue(argv, i, arg), 10);
        i += 1;
        break;
      case "--caller":
        callerStr = readArgValue(argv, i, arg);
        i += 1;
        break;
      case "--caller-ata":
        callerAtaStr = readArgValue(argv, i, arg);
        i += 1;
        break;
      case "--clearing-program":
        clearingProgramStr = readArgValue(argv, i, arg);
        i += 1;
        break;
      case "--structured-program":
        structuredProgramStr = readArgValue(argv, i, arg);
        i += 1;
        break;
      case "--admin":
        adminStr = readArgValue(argv, i, arg);
        i += 1;
        break;
      default:
        break;
    }
  }

  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 100) {
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  }

  const resolvedRpcUrl =
    rpcUrl ?? (network === "devnet" ? DEFAULT_DEVNET_RPC_URL : DEFAULT_MAINNET_RPC_URL);

  const caller = callerStr ? new PublicKey(callerStr) : SYSTEM_PROGRAM_ID;
  const callerUsdcAta = callerAtaStr ? new PublicKey(callerAtaStr) : SYSTEM_PROGRAM_ID;

  return {
    network,
    rpcUrl: resolvedRpcUrl,
    pollIntervalMs,
    dryRun,
    useAlt,
    caller,
    callerUsdcAta,
    clearingProgramId: clearingProgramStr ? new PublicKey(clearingProgramStr) : undefined,
    structuredProgramId: structuredProgramStr ? new PublicKey(structuredProgramStr) : undefined,
    adminAuthority: adminStr ? new PublicKey(adminStr) : undefined,
    once,
  };
}

export function createWatcherFromCliArgs(
  argv: readonly string[],
  overrides?: Partial<MeridianWatcherConfig>
): { readonly watcher: MeridianWatcherBot; readonly once: boolean } {
  const opts = parseWatcherCliArgs(argv);
  const watcher = new MeridianWatcherBot({
    network: opts.network,
    rpcUrl: opts.rpcUrl,
    pollIntervalMs: opts.pollIntervalMs,
    dryRun: opts.dryRun,
    useAlt: opts.useAlt,
    caller: opts.caller,
    callerUsdcAta: opts.callerUsdcAta,
    clearingProgramId: opts.clearingProgramId,
    structuredProgramId: opts.structuredProgramId,
    adminAuthority: opts.adminAuthority,
    ...overrides,
  });
  return { watcher, once: opts.once };
}

if (import.meta.main) {
  const { watcher, once } = createWatcherFromCliArgs(process.argv.slice(2));
  const shutdown = (): void => {
    watcher.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (once) {
    void watcher
      .scanOnce()
      .then(() => {
        watcher.stop();
        process.exit(0);
      })
      .catch((err: unknown) => {
        console.error(err);
        process.exit(1);
      });
  } else {
    watcher.start();
  }
}
