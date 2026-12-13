//// Goteo pools: one UTxO holds a whole campaign budget and a Merkle root of
//// the allocation list; each recipient self-claims their allocation straight
//// into a contracts-library vesting position. A bitmap in the datum records
//// which allocations were claimed.
////
//// Hashing (mirrored off-chain in off-chain/src/merkle.ts):
////
////   leaf   = blake2b_256(0x00 ‖ index (4 bytes BE) ‖ beneficiary (28 bytes) ‖ amount (16 bytes BE))
////   parent = blake2b_256(0x01 ‖ left ‖ right)
////
//// The 0x00 / 0x01 prefixes separate leaves from inner nodes, so an inner
//// node can never be passed off as a leaf (second-preimage attack). A node
//// without a sibling at some level is carried up unchanged: its proof simply
//// has no step for that level.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash, blake2b_256}
use aiken/math
use aiken/primitive/bytearray
use cardano/assets.{AssetName, PolicyId}

/// One step of a Merkle proof, from the leaf up to the root.
pub type ProofStep {
  /// The sibling is on the left: parent = H(0x01 ‖ sibling ‖ node).
  Left { sibling: ByteArray }
  /// The sibling is on the right: parent = H(0x01 ‖ node ‖ sibling).
  Right { sibling: ByteArray }
}

/// State of a pool UTxO. Everything but `claimed` is fixed at creation.
pub type PoolDatum {
  /// Merkle root of the allocations (index, beneficiary, amount).
  root: ByteArray,
  /// Number of allocations (leaves).
  size: Int,
  /// Claimed allocations: bit `i` (most significant bit first) of a
  /// `ceil(size / 8)`-byte bitmap.
  claimed: ByteArray,
  /// The single reward asset ("" / "" for ada).
  reward_policy: PolicyId,
  reward_name: AssetName,
  /// Schedule every claimed allocation vests on.
  start_time: Int,
  end_time: Int,
  recovery_time: Int,
  /// Campaign creator: locker of every position created from the pool, and
  /// the only key that may recover the pool after `recovery_time`.
  locker: VerificationKeyHash,
}

/// Redeemer of the pool validator.
pub type PoolAction {
  /// Claim allocation `index` into a vesting position for `beneficiary`.
  /// Anyone may submit it (a relayer, the beneficiary, the creator): the funds
  /// can only go to the beneficiary's position.
  Claim {
    index: Int,
    beneficiary: VerificationKeyHash,
    amount: Int,
    proof: List<ProofStep>,
  }
  /// After `recovery_time` the creator takes back what was not claimed.
  Recover
}

pub fn leaf_hash(
  index: Int,
  beneficiary: VerificationKeyHash,
  amount: Int,
) -> ByteArray {
  blake2b_256(
    #"00"
      |> bytearray.concat(bytearray.from_int_big_endian(index, 4))
      |> bytearray.concat(beneficiary)
      |> bytearray.concat(bytearray.from_int_big_endian(amount, 16)),
  )
}

pub fn node_hash(left: ByteArray, right: ByteArray) -> ByteArray {
  blake2b_256(bytearray.concat(#"01", bytearray.concat(left, right)))
}

/// The root a proof leads to from `leaf`.
pub fn root_from(leaf: ByteArray, proof: List<ProofStep>) -> ByteArray {
  list.foldl(
    proof,
    leaf,
    fn(step, node) {
      when step is {
        Left { sibling } -> node_hash(sibling, node)
        Right { sibling } -> node_hash(node, sibling)
      }
    },
  )
}

/// Bytes needed for a bitmap of `size` allocations.
pub fn bitmap_bytes(size: Int) -> Int {
  ( size + 7 ) / 8
}

/// A bitmap with no allocation claimed.
pub fn empty_bitmap(size: Int) -> ByteArray {
  bytearray.from_int_big_endian(0, bitmap_bytes(size))
}

pub fn is_claimed(bitmap: ByteArray, index: Int) -> Bool {
  bytearray.test_bit(bitmap, index)
}

/// Mark `index` claimed. Only call it when the bit is not set yet (the bit is
/// added arithmetically, so setting a set bit would corrupt its byte).
pub fn set_claimed(bitmap: ByteArray, index: Int) -> ByteArray {
  let byte_index = index / 8
  let byte = bytearray.at(bitmap, byte_index)
  let mask = 128 / math.pow2(index % 8)
  bytearray.take(bitmap, byte_index)
    |> bytearray.concat(
        bytearray.push(bytearray.drop(bitmap, byte_index + 1), byte + mask),
      )
}

// ------------------------------------------------------------------ tests ---

test bitmap_set_and_test() {
  let bitmap = empty_bitmap(20)
  let b1 = set_claimed(bitmap, 0)
  let b2 = set_claimed(b1, 9)
  let b3 = set_claimed(b2, 19)
  and {
    bytearray.length(bitmap) == 3,
    bitmap == #"000000",
    b1 == #"800000",
    b2 == #"804000",
    b3 == #"804010",
    is_claimed(b3, 0),
    is_claimed(b3, 9),
    is_claimed(b3, 19),
    !is_claimed(b3, 1),
    !is_claimed(b3, 8),
    !is_claimed(b3, 18),
  }
}

test bitmap_every_bit_of_a_byte() {
  let full =
    list.foldl(
      [0, 1, 2, 3, 4, 5, 6, 7],
      empty_bitmap(8),
      fn(i, bitmap) { set_claimed(bitmap, i) },
    )
  full == #"ff"
}

test bitmap_sizes() {
  and {
    bitmap_bytes(1) == 1,
    bitmap_bytes(8) == 1,
    bitmap_bytes(9) == 2,
    bitmap_bytes(1000) == 125,
  }
}

test leaf_encoding_is_fixed_width() {
  // Different (index, amount) splits of the same bytes cannot collide.
  leaf_hash(1, #"00000000000000000000000000000000000000000000000000000000", 2) != leaf_hash(
    2,
    #"00000000000000000000000000000000000000000000000000000000",
    1,
  )
}

test proof_of_a_four_leaf_tree() {
  let b = #"66666666666666666666666666666666666666666666666666666666"
  let l0 = leaf_hash(0, b, 10)
  let l1 = leaf_hash(1, b, 20)
  let l2 = leaf_hash(2, b, 30)
  let l3 = leaf_hash(3, b, 40)
  let root = node_hash(node_hash(l0, l1), node_hash(l2, l3))
  and {
    root_from(l1, [Left(l0), Right(node_hash(l2, l3))]) == root,
    root_from(l2, [Right(l3), Left(node_hash(l0, l1))]) == root,
    root_from(l1, [Right(l0), Right(node_hash(l2, l3))]) != root,
  }
}

test proof_of_a_carried_node() {
  // Three leaves: l2 has no sibling at the first level and is carried up.
  let b = #"66666666666666666666666666666666666666666666666666666666"
  let l0 = leaf_hash(0, b, 10)
  let l1 = leaf_hash(1, b, 20)
  let l2 = leaf_hash(2, b, 30)
  let root = node_hash(node_hash(l0, l1), l2)
  root_from(l2, [Left(node_hash(l0, l1))]) == root
}
