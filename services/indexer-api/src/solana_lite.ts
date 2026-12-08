import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  if (zeros === bytes.length) return "1".repeat(zeros);
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

export function decodeBase58(str: string): Uint8Array {
  if (str.length === 0) return new Uint8Array(0);
  let zeros = 0;
  while (zeros < str.length && str[zeros] === "1") zeros++;
  const bytes = [0];
  for (let i = zeros; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const val = code < 128 ? BASE58_MAP[code] : -1;
    if (val < 0) throw new Error(`Invalid base58 character at index ${i} in "${str}"`);
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  // Check if leading zero byte from initial [0] is extra
  let start = bytes.length - 1;
  while (start > 0 && bytes[start] === 0) start--;
  const payloadLen = bytes.length === 1 && bytes[0] === 0 ? 0 : start + 1;
  const res = new Uint8Array(zeros + payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    res[zeros + i] = bytes[payloadLen - 1 - i];
  }
  void out;
  return res;
}

// Ed25519 field constants for exact is_on_curve PDA verification
const ED_P = (1n << 255n) - 19n;
const ED_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const ED_I = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;

function modP(a: bigint): bigint {
  const r = a % ED_P;
  return r >= 0n ? r : r + ED_P;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** Exact compressed Edwards25519 point-on-curve check matching Solana's `sol_try_find_program_address`. */
export function isOnCurve(bytes32: Uint8Array): boolean {
  if (bytes32.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    const b = i === 31 ? bytes32[i] & 0x7f : bytes32[i];
    y = (y << 8n) | BigInt(b);
  }
  if (y >= ED_P) return false;
  const y2 = modP(y * y);
  const u = modP(y2 - 1n);
  const v = modP(ED_D * y2 + 1n);
  const v3 = modP(v * v * v);
  const v7 = modP(v3 * v3 * v);
  const uv7 = modP(u * v7);
  let x = modP(u * v3 * modPow(uv7, (ED_P - 5n) >> 3n, ED_P));
  const vx2 = modP(v * x * x);
  if (vx2 === u) return true;
  if (vx2 === modP(-u)) {
    x = modP(x * ED_I);
    return x !== 0n || (bytes32[31] & 0x80) === 0;
  }
  return false;
}

export class PublicKey {
  private readonly _bytes: Uint8Array;

  constructor(value: string | Uint8Array | Buffer) {
    if (typeof value === "string") {
      const decoded = decodeBase58(value);
      if (decoded.length !== 32) {
        throw new Error(`Invalid public key length (${decoded.length}) for "${value}"`);
      }
      this._bytes = decoded;
    } else {
      if (value.length !== 32) {
        throw new Error(`Invalid public key byte length: ${value.length}`);
      }
      this._bytes = new Uint8Array(value);
    }
  }

  toBytes(): Uint8Array {
    return new Uint8Array(this._bytes);
  }

  toBuffer(): Buffer {
    return Buffer.from(this._bytes);
  }

  toBase58(): string {
    return encodeBase58(this._bytes);
  }

  equals(other: PublicKey): boolean {
    for (let i = 0; i < 32; i++) {
      if (this._bytes[i] !== other._bytes[i]) return false;
    }
    return true;
  }

  static findProgramAddressSync(seeds: Array<Uint8Array | Buffer>, programId: PublicKey): [PublicKey, number] {
    const pidBytes = programId._bytes;
    const pdaMarker = Buffer.from("ProgramDerivedAddress");
    for (let bump = 255; bump >= 0; bump--) {
      const h = createHash("sha256");
      for (const s of seeds) h.update(s);
      h.update(Uint8Array.of(bump));
      h.update(pidBytes);
      h.update(pdaMarker);
      const digest = new Uint8Array(h.digest());
      if (!isOnCurve(digest)) {
        return [new PublicKey(digest), bump];
      }
    }
    throw new Error("Unable to find a viable program address nonce");
  }
}

export class Keypair {
  public readonly publicKey: PublicKey;
  public readonly secretKey: Uint8Array; // 64 bytes: [seed32 || pubkey32]

  private constructor(seed32: Uint8Array, pubkey32: Uint8Array) {
    this.publicKey = new PublicKey(pubkey32);
    this.secretKey = new Uint8Array(64);
    this.secretKey.set(seed32, 0);
    this.secretKey.set(pubkey32, 32);
  }

  static fromSeed(seed32: Uint8Array): Keypair {
    if (seed32.length !== 32) throw new Error("Seed must be 32 bytes");
    const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
    const priv = createPrivateKey({
      key: Buffer.concat([pkcs8Prefix, Buffer.from(seed32)]),
      format: "der",
      type: "pkcs8",
    });
    const pubDer = createPublicKey(priv).export({ format: "der", type: "spki" });
    // Ed25519 SPKI DER is 44 bytes: 12-byte header + 32-byte raw pubkey
    const pub32 = new Uint8Array(pubDer.subarray(pubDer.length - 32));
    return new Keypair(seed32, pub32);
  }

  static generate(): Keypair {
    return Keypair.fromSeed(new Uint8Array(randomBytes(32)));
  }
}
