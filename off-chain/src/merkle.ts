import blakejs from "blakejs";

// Merkle allocation trees for Goteo pools. Mirrors on-chain/lib/pools.ak:
//
//   leaf   = blake2b_256(0x00 ‖ index (4 bytes BE) ‖ beneficiary (28 bytes) ‖ amount (16 bytes BE))
//   parent = blake2b_256(0x01 ‖ left ‖ right)
//
// A node without a sibling is carried up unchanged (no step in its proof).
// Pure functions, no Node-only dependency: safe in a browser bundle.

export type Allocation = {
  /** Position in the list = leaf index = bit in the claimed bitmap. */
  index: number;
  /** Payment key hash of the recipient (56 hex chars). */
  beneficiary: string;
  /** Amount of the pool's reward asset. */
  amount: bigint;
};

/** A proof step: the sibling and which side it sits on. */
export type ProofStep = { side: "left" | "right"; sibling: string };

export const MAX_ALLOCATIONS = 2 ** 32 - 1;

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) throw new Error(`Bad hex: ${hex}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Big-endian, fixed-width encoding of a non-negative integer. */
export function intToHex(value: bigint | number, bytes: number): string {
  const v = BigInt(value);
  if (v < 0n) throw new Error("Negative integer");
  const hex = v.toString(16);
  if (hex.length > bytes * 2) throw new Error(`${value} does not fit in ${bytes} bytes`);
  return hex.padStart(bytes * 2, "0");
}

export function blake2b256(hex: string): string {
  return bytesToHex(blakejs.blake2b(hexToBytes(hex), undefined, 32));
}

export function leafHash(index: number, beneficiary: string, amount: bigint): string {
  if (!/^[0-9a-f]{56}$/.test(beneficiary)) throw new Error(`Bad key hash: ${beneficiary}`);
  return blake2b256(`00${intToHex(index, 4)}${beneficiary}${intToHex(amount, 16)}`);
}

export function nodeHash(left: string, right: string): string {
  return blake2b256(`01${left}${right}`);
}

/** Fold a proof from a leaf to the root (same as `root_from` on chain). */
export function rootFrom(leaf: string, proof: ProofStep[]): string {
  return proof.reduce(
    (node, step) => (step.side === "left" ? nodeHash(step.sibling, node) : nodeHash(node, step.sibling)),
    leaf,
  );
}

export type AllocationTree = {
  root: string;
  size: number;
  allocations: Allocation[];
  /** Merkle proof of allocation `index`. */
  proof(index: number): ProofStep[];
};

/** Build the tree of an allocation list (indexes must be 0..n-1 in order). */
export function buildTree(allocations: Allocation[]): AllocationTree {
  if (allocations.length === 0) throw new Error("A pool needs at least one allocation");
  if (allocations.length > MAX_ALLOCATIONS) throw new Error("Too many allocations");
  allocations.forEach((a, i) => {
    if (a.index !== i) throw new Error(`Allocation ${i} has index ${a.index}`);
    if (a.amount <= 0n) throw new Error(`Allocation ${i} must be positive`);
  });
  const levels: string[][] = [allocations.map((a) => leafHash(a.index, a.beneficiary, a.amount))];
  while (levels[levels.length - 1]!.length > 1) {
    const level = levels[levels.length - 1]!;
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? nodeHash(level[i]!, level[i + 1]!) : level[i]!);
    }
    levels.push(next);
  }
  return {
    root: levels[levels.length - 1]![0]!,
    size: allocations.length,
    allocations,
    proof(index: number): ProofStep[] {
      if (!Number.isInteger(index) || index < 0 || index >= allocations.length) {
        throw new Error(`No allocation ${index}`);
      }
      const steps: ProofStep[] = [];
      let i = index;
      for (const level of levels.slice(0, -1)) {
        if (i % 2 === 1) steps.push({ side: "left", sibling: level[i - 1]! });
        else if (i + 1 < level.length) steps.push({ side: "right", sibling: level[i + 1]! });
        i = Math.floor(i / 2);
      }
      return steps;
    },
  };
}

// ---------------------------------------------------------------- bitmap ---

/** Bytes needed for `size` allocations. */
export function bitmapBytes(size: number): number {
  return Math.ceil(size / 8);
}

/** Hex bitmap with nothing claimed. */
export function emptyBitmap(size: number): string {
  return "00".repeat(bitmapBytes(size));
}

/** Bit `index`, most significant bit first (like `bytearray.test_bit`). */
export function isClaimed(bitmap: string, index: number): boolean {
  const byte = parseInt(bitmap.slice(2 * Math.floor(index / 8), 2 * Math.floor(index / 8) + 2), 16);
  return (byte & (0x80 >> index % 8)) !== 0;
}

export function setClaimed(bitmap: string, index: number): string {
  const at = Math.floor(index / 8);
  const byte = parseInt(bitmap.slice(2 * at, 2 * at + 2), 16) | (0x80 >> index % 8);
  return bitmap.slice(0, 2 * at) + byte.toString(16).padStart(2, "0") + bitmap.slice(2 * at + 2);
}

export function claimedCount(bitmap: string, size: number): number {
  let n = 0;
  for (let i = 0; i < size; i++) if (isClaimed(bitmap, i)) n++;
  return n;
}
