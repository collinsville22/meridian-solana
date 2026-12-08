/**
 * Project MERIDIAN — Solana Devnet Network & Deployment Configuration
 * (`apps/terminal/src/config/networks.ts`)
 *
 * 100% Solana Devnet-only execution (`v0` VersionedTransaction + Address Lookup Tables).
 * Automatically merges `deployments/devnet.json` with `VITE_DEVNET_*` environment overrides.
 */

export type NetworkMode = "devnet";

export interface DevnetBootstrapTxArtifact {
  label: string;
  signature: string;
  solscanUrl?: string;
}

export interface DevnetMarketArtifact {
  marketId: number;
  symbol: string;
  marketPda: string;
  slabPda: string;
  vaultPda: string;
}

export interface DevnetDeploymentArtifact {
  programId?: string;
  structuredProgramId?: string;
  rpcUrl?: string;
  lookupTableAddress?: string;
  deployedAtUtc?: string;
  soSha256?: string;
  soBytes?: number;
  deploySignature?: string;
  solscanProgramUrl?: string;
  solscanTxUrl?: string;
  solscanAltUrl?: string;
  globalConfigPda?: string;
  usdcMint?: string;
  jitosolMint?: string;
  insuranceVault?: string;
  solVault?: string;
  jitosolVault?: string;
  lazerStorage?: string;
  jitoRateAccount?: string;
  backstopMlpVault?: string;
  juniorTailVault?: string;
  adminPubkey?: string;
  bootstrapTxs?: DevnetBootstrapTxArtifact[];
  markets?: DevnetMarketArtifact[];
}

export interface NetworkConfig {
  mode: NetworkMode;
  label: string;
  shortLabel: string;
  gatewayUrl: string;
  rpcUrl: string;
  programId: string;
  structuredProgramId?: string;
  lookupTableAddress: string | null;
  solscanProgramUrl: string | null;
  solscanAltUrl: string | null;
  devnetDeployed: boolean;
}

const DEFAULT_GATEWAY_URL = "http://localhost:4000";
const DEFAULT_DEVNET_RPC_URL = "https://api.devnet.solana.com";
export const DEVNET_PROGRAM_ID = "6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG";
export const DEVNET_STRUCTURED_PROGRAM_ID = "6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq";
export const DEVNET_LOOKUP_TABLE_ADDRESS = "L8pH2bkU1wgJzxyk6CQADsL4figpyvKiBp7mXAwHpbL";

export function solscanAccountUrl(address: string): string {
  return `https://solscan.io/account/${encodeURIComponent(address)}?cluster=devnet`;
}

export function solscanTxUrl(signature: string): string {
  return `https://solscan.io/tx/${encodeURIComponent(signature)}?cluster=devnet`;
}

export function getBundledDevnetDeployment(): DevnetDeploymentArtifact | null {
  try {
    if (typeof import.meta !== "undefined" && typeof import.meta.glob === "function") {
      const modules = import.meta.glob("../../../../deployments/devnet.json", {
        eager: true,
      }) as Record<string, { default?: DevnetDeploymentArtifact } & DevnetDeploymentArtifact>;
      const first = Object.values(modules)[0];
      if (first) {
        return first.default ?? first;
      }
    }
  } catch {
    // Optional artifact fallback when running outside Vite bundler
  }
  return null;
}

function readViteEnv(): Record<string, string | undefined> {
  try {
    // Direct literal property reads required so Vite statically inlines VITE_* at build time!
    return {
      VITE_MERIDIAN_GATEWAY_URL: import.meta.env.VITE_MERIDIAN_GATEWAY_URL,
      VITE_DEVNET_RPC_URL: import.meta.env.VITE_DEVNET_RPC_URL,
      VITE_DEVNET_PROGRAM_ID: import.meta.env.VITE_DEVNET_PROGRAM_ID,
      VITE_DEVNET_STRUCTURED_PROGRAM_ID: import.meta.env.VITE_DEVNET_STRUCTURED_PROGRAM_ID,
      VITE_DEVNET_ALT: import.meta.env.VITE_DEVNET_ALT,
    };
  } catch {
    return {};
  }
}

export function resolveNetworkConfig(
  _mode: NetworkMode | string = "devnet",
  overrides?: {
    env?: Record<string, string | undefined>;
    deployment?: DevnetDeploymentArtifact | null;
  }
): NetworkConfig {
  const env = overrides?.env ?? readViteEnv();
  const dep =
    overrides?.deployment !== undefined ? overrides.deployment : getBundledDevnetDeployment();

  const gatewayUrl = (env.VITE_MERIDIAN_GATEWAY_URL ?? DEFAULT_GATEWAY_URL).replace(/\/+$/, "");
  const rpcUrl = (env.VITE_DEVNET_RPC_URL ?? dep?.rpcUrl ?? DEFAULT_DEVNET_RPC_URL).replace(
    /\/+$/,
    ""
  );
  const programId = env.VITE_DEVNET_PROGRAM_ID ?? dep?.programId ?? DEVNET_PROGRAM_ID;
  const structuredProgramId =
    env.VITE_DEVNET_STRUCTURED_PROGRAM_ID ??
    dep?.structuredProgramId ??
    DEVNET_STRUCTURED_PROGRAM_ID;
  const lookupTableAddress =
    env.VITE_DEVNET_ALT ??
    dep?.lookupTableAddress ??
    (overrides?.deployment === null ? null : DEVNET_LOOKUP_TABLE_ADDRESS);
  const devnetDeployed = Boolean(
    dep?.deploySignature ||
      env.VITE_DEVNET_PROGRAM_ID ||
      (overrides?.deployment === undefined && programId === DEVNET_PROGRAM_ID)
  );

  const solscanProgramUrl = dep?.solscanProgramUrl ?? solscanAccountUrl(programId);
  const solscanAltUrl =
    dep?.solscanAltUrl ?? (lookupTableAddress ? solscanAccountUrl(lookupTableAddress) : null);

  return {
    mode: "devnet",
    label: "Solana Devnet",
    shortLabel: "Devnet",
    gatewayUrl,
    rpcUrl,
    programId,
    structuredProgramId,
    lookupTableAddress,
    solscanProgramUrl,
    solscanAltUrl,
    devnetDeployed,
  };
}

export function isDevnetDeployed(deployment?: DevnetDeploymentArtifact | null): boolean {
  return resolveNetworkConfig("devnet", { deployment }).devnetDeployed;
}
