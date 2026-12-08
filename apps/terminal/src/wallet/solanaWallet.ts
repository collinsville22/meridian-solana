/**
 * Project MERIDIAN — Real Browser Solana Wallet Adapter (`v0` VersionedTransaction + ALT)
 * (`apps/terminal/src/wallet/solanaWallet.ts`)
 *
 * Detects injected Solana browser wallets (Phantom, Backpack, Solflare) and produces a
 * `MeridianClient`-compatible `walletSigner` supporting:
 *   - `signTransaction(tx: VersionedTransaction)` & `signAllTransactions(txs)` for Solana Devnet `v0` + ALT
 *   - optional `signMessage(message: Uint8Array)` when supported by the wallet provider
 */

import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { MeridianWalletSigner } from "@meridian/sdk/client";

export type WalletBrandId = "phantom" | "backpack" | "solflare";

export interface InjectedSolanaProvider {
  isPhantom?: boolean;
  isBackpack?: boolean;
  isSolflare?: boolean;
  isConnected?: boolean;
  publicKey?: PublicKey | { toBase58(): string; toBytes?: () => Uint8Array } | null;
  connect: (opts?: { onlyIfTrusted?: boolean }) => Promise<{
    publicKey?: PublicKey | { toBase58(): string };
  } | void>;
  disconnect?: () => Promise<void>;
  signMessage?: (
    message: Uint8Array,
    display?: string
  ) => Promise<{ signature: Uint8Array } | Uint8Array>;
  signTransaction?: (tx: VersionedTransaction) => Promise<VersionedTransaction>;
  signAllTransactions?: (txs: VersionedTransaction[]) => Promise<VersionedTransaction[]>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface DetectedSolanaWallet {
  id: WalletBrandId;
  name: string;
  provider: InjectedSolanaProvider;
}

export interface WalletWindowLike {
  phantom?: { solana?: InjectedSolanaProvider };
  backpack?: { solana?: InjectedSolanaProvider } & Partial<InjectedSolanaProvider>;
  xnft?: { solana?: InjectedSolanaProvider };
  solflare?: InjectedSolanaProvider;
  solana?: InjectedSolanaProvider;
}

function getTargetWindow(win?: WalletWindowLike | null): WalletWindowLike | null {
  if (win !== undefined) return win;
  if (typeof window !== "undefined") {
    return window as unknown as WalletWindowLike;
  }
  return null;
}

function isValidProvider(p: unknown): p is InjectedSolanaProvider {
  return Boolean(p && typeof p === "object" && typeof (p as InjectedSolanaProvider).connect === "function");
}

/**
 * Detects installed Solana browser wallet extensions (`Phantom`, `Backpack`, `Solflare`),
 * deduplicating providers when multiple globals point to the same injected object.
 */
export function detectInstalledWallets(win?: WalletWindowLike | null): DetectedSolanaWallet[] {
  const target = getTargetWindow(win);
  if (!target) return [];

  const found: DetectedSolanaWallet[] = [];
  const seenProviders = new Set<InjectedSolanaProvider>();

  const register = (id: WalletBrandId, name: string, candidate: unknown) => {
    if (!isValidProvider(candidate)) return;
    if (seenProviders.has(candidate)) return;
    seenProviders.add(candidate);
    found.push({ id, name, provider: candidate });
  };

  // 1. Phantom (`window.phantom?.solana` or `window.solana?.isPhantom`)
  if (isValidProvider(target.phantom?.solana)) {
    register("phantom", "Phantom", target.phantom!.solana);
  } else if (isValidProvider(target.solana) && target.solana.isPhantom) {
    register("phantom", "Phantom", target.solana);
  }

  // 2. Backpack (`window.backpack?.solana` or `window.xnft?.solana` or `window.backpack` or `window.solana?.isBackpack`)
  if (isValidProvider(target.backpack?.solana)) {
    register("backpack", "Backpack", target.backpack!.solana);
  } else if (isValidProvider(target.xnft?.solana)) {
    register("backpack", "Backpack", target.xnft!.solana);
  } else if (isValidProvider(target.backpack)) {
    register("backpack", "Backpack", target.backpack);
  } else if (isValidProvider(target.solana) && target.solana.isBackpack) {
    register("backpack", "Backpack", target.solana);
  }

  // 3. Solflare (`window.solflare` or `window.solana?.isSolflare`)
  if (isValidProvider(target.solflare)) {
    register("solflare", "Solflare", target.solflare);
  } else if (isValidProvider(target.solana) && target.solana.isSolflare) {
    register("solflare", "Solflare", target.solana);
  }

  // 4. Generic injected `window.solana` fallback (e.g. Phantom when wrapper strips brand flags)
  if (found.length === 0 && isValidProvider(target.solana)) {
    register("phantom", "Solana Wallet", target.solana);
  }

  return found;
}

export interface ConnectedWalletResult {
  publicKey: PublicKey;
  pubkeyStr: string;
}

/**
 * Connects an injected Solana browser wallet provider and normalizes its `PublicKey`.
 * Carefully omits `opts` when undefined (real Phantom extensions can reject `connect(undefined)`)
 * and adds a clean popup-wait timeout so a minimized extension prompt never hangs silently.
 */
export async function connectWallet(
  provider: InjectedSolanaProvider,
  opts?: { onlyIfTrusted?: boolean }
): Promise<ConnectedWalletResult> {
  const invokeConnect = async () => {
    try {
      return opts !== undefined ? await provider.connect(opts) : await provider.connect();
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      const userRejected = /reject|cancel|denied|4001/i.test(msg);
      if (userRejected || opts?.onlyIfTrusted) {
        throw firstErr;
      }
      // Fallback: some Phantom/Solflare builds expect an explicit `{ onlyIfTrusted: false }` object
      if (opts === undefined) {
        return await provider.connect({ onlyIfTrusted: false });
      }
      throw firstErr;
    }
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          "Wallet connection timed out — click your Phantom/Solflare extension icon in the browser toolbar to unlock or approve."
        )
      );
    }, 30_000);
  });

  let res: { publicKey?: PublicKey | { toBase58(): string } } | void;
  try {
    res = await Promise.race([invokeConnect(), timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  const rawPk =
    (res && typeof res === "object" && "publicKey" in res ? res.publicKey : undefined) ??
    provider.publicKey;
  if (!rawPk || typeof rawPk.toBase58 !== "function") {
    throw new Error("Wallet connected but did not expose a valid publicKey");
  }
  const pubkeyStr = rawPk.toBase58();
  const publicKey = rawPk instanceof PublicKey ? rawPk : new PublicKey(pubkeyStr);
  return { publicKey, pubkeyStr };
}

/**
 * Cleanly disconnects an injected Solana wallet provider when supported.
 */
export async function disconnectWallet(provider?: InjectedSolanaProvider | null): Promise<void> {
  if (provider && typeof provider.disconnect === "function") {
    await provider.disconnect();
  }
}

export interface MeridianVersionedWalletSigner extends MeridianWalletSigner {
  publicKey: PublicKey;
  signMessage?: (message: Uint8Array) => Promise<Uint8Array | { signature: Uint8Array }>;
  signTransaction: (tx: VersionedTransaction) => Promise<VersionedTransaction>;
  signAllTransactions: (txs: VersionedTransaction[]) => Promise<VersionedTransaction[]>;
}

/**
 * Creates a `MeridianClient`-compatible `walletSigner` supporting `VersionedTransaction`
 * (`v0` + Address Lookup Tables) on Solana Devnet.
 */
export function createMeridianWalletSigner(
  provider: InjectedSolanaProvider,
  explicitPublicKey?: PublicKey | string
): MeridianVersionedWalletSigner {
  const resolvedPk =
    explicitPublicKey instanceof PublicKey
      ? explicitPublicKey
      : typeof explicitPublicKey === "string"
        ? new PublicKey(explicitPublicKey)
        : provider.publicKey
          ? new PublicKey(provider.publicKey.toBase58())
          : null;

  if (!resolvedPk) {
    throw new Error("Cannot create Meridian walletSigner before wallet is connected (missing publicKey)");
  }

  const signTransaction = async (tx: VersionedTransaction): Promise<VersionedTransaction> => {
    if (typeof provider.signTransaction !== "function") {
      throw new Error("Connected Solana wallet does not support VersionedTransaction signTransaction()");
    }
    return provider.signTransaction(tx);
  };

  const signAllTransactions = async (
    txs: VersionedTransaction[]
  ): Promise<VersionedTransaction[]> => {
    if (typeof provider.signAllTransactions === "function") {
      return provider.signAllTransactions(txs);
    }
    const signed: VersionedTransaction[] = [];
    for (const tx of txs) {
      signed.push(await signTransaction(tx));
    }
    return signed;
  };

  const signer: MeridianVersionedWalletSigner = {
    publicKey: resolvedPk,
    signTransaction,
    signAllTransactions,
  };

  if (typeof provider.signMessage === "function") {
    signer.signMessage = (message: Uint8Array) =>
      provider.isPhantom
        ? provider.signMessage!(message, "hex")
        : provider.signMessage!(message);
  }

  return signer;
}
