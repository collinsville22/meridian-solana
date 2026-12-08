import { Keypair, PublicKey } from "@solana/web3.js";

export function createPublicKey(value: string): PublicKey {
  return new PublicKey(value);
}

export function generateKeypair(): Keypair {
  return Keypair.generate();
}
