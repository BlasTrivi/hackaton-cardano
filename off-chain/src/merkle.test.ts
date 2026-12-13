import { describe, expect, it } from "vitest";

import {
  buildTree,
  claimedCount,
  emptyBitmap,
  intToHex,
  isClaimed,
  leafHash,
  nodeHash,
  rootFrom,
  setClaimed,
} from "./merkle.js";

// The hashing must match on-chain/lib/pools.ak byte for byte: these vectors
// were computed independently (Python hashlib.blake2b, digest_size=32).
const BOB = "66".repeat(28);

describe("Merkle hashing", () => {
  it("encodes a leaf as 0x00 ‖ index(4) ‖ key(28) ‖ amount(16)", () => {
    expect(leafHash(1, BOB, 50_000_000n)).toBe(
      "212105ab42a79a180730a5c603f4b117c5c7f5c3c2b88e345f6d1f14ba38f73c",
    );
  });

  it("hashes inner nodes with a 0x01 prefix", () => {
    expect(nodeHash("aa".repeat(32), "bb".repeat(32))).toBe(
      "551ce0c7290f0d29fffbd8bae1e924875d6e9354ac5ba44102a4e35da82f21a9",
    );
  });

  it("uses fixed-width big-endian integers", () => {
    expect(intToHex(1, 4)).toBe("00000001");
    expect(intToHex(50_000_000n, 16)).toBe("00000000000000000000000002faf080");
    expect(() => intToHex(2 ** 32, 4)).toThrow();
  });
});

describe("allocation trees", () => {
  it.each([1, 2, 3, 4, 5, 7, 8, 9, 31, 100])("proves every allocation of a %i-leaf tree", (n) => {
    const allocations = Array.from({ length: n }, (_, index) => ({
      index,
      beneficiary: (index % 200).toString(16).padStart(2, "0").repeat(28),
      amount: BigInt(1_000_000 + index),
    }));
    const tree = buildTree(allocations);
    for (const a of allocations) {
      expect(rootFrom(leafHash(a.index, a.beneficiary, a.amount), tree.proof(a.index))).toBe(tree.root);
    }
  });

  it("matches the on-chain test tree (4 leaves, Bob's proof)", () => {
    const tree = buildTree([
      { index: 0, beneficiary: "66".repeat(28), amount: 100_000_000n },
      { index: 1, beneficiary: "77".repeat(28), amount: 50_000_000n },
      { index: 2, beneficiary: "88".repeat(28), amount: 30_000_000n },
      { index: 3, beneficiary: "aa".repeat(28), amount: 20_000_000n },
    ]);
    const proof = tree.proof(1);
    expect(proof.map((s) => s.side)).toEqual(["left", "right"]);
    expect(proof[0]!.sibling).toBe(leafHash(0, "66".repeat(28), 100_000_000n));
  });

  it("rejects a wrong amount, index or beneficiary", () => {
    const tree = buildTree([
      { index: 0, beneficiary: BOB, amount: 10n },
      { index: 1, beneficiary: "77".repeat(28), amount: 20n },
    ]);
    const proof = tree.proof(1);
    expect(rootFrom(leafHash(1, "77".repeat(28), 21n), proof)).not.toBe(tree.root);
    expect(rootFrom(leafHash(0, "77".repeat(28), 20n), proof)).not.toBe(tree.root);
    expect(rootFrom(leafHash(1, BOB, 20n), proof)).not.toBe(tree.root);
  });

  it("refuses empty lists, bad indexes and non-positive amounts", () => {
    expect(() => buildTree([])).toThrow();
    expect(() => buildTree([{ index: 1, beneficiary: BOB, amount: 1n }])).toThrow();
    expect(() => buildTree([{ index: 0, beneficiary: BOB, amount: 0n }])).toThrow();
  });
});

describe("claimed bitmap", () => {
  it("sets bits most-significant first, like bytearray.test_bit", () => {
    let bitmap = emptyBitmap(20);
    expect(bitmap).toBe("000000");
    bitmap = setClaimed(bitmap, 0);
    bitmap = setClaimed(bitmap, 9);
    bitmap = setClaimed(bitmap, 19);
    expect(bitmap).toBe("804010"); // same value as the on-chain test
    expect(isClaimed(bitmap, 9)).toBe(true);
    expect(isClaimed(bitmap, 8)).toBe(false);
    expect(claimedCount(bitmap, 20)).toBe(3);
  });
});
