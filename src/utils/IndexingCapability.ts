/**
 * The typed and serialized form of a single indexing-capability advertisement.
 *
 * This module is intentionally pure: no network access, no libp2p, no I/O. It only turns a
 * typed capability into the exact byte string that gets hashed into a content id. Two
 * independent codebases compute this same content id from the same rule — a node when it
 * advertises on the DHT which chain it indexes, and a caller when it searches for a node that
 * indexes a given chain — so identical bytes matter more than almost anything else in this
 * file. Nothing here should ever be "obviously equivalent" to what it mirrors on the node
 * side; it should be identical.
 *
 * Unlike a compute capability, an indexing capability carries no bucketed magnitude: a chain
 * id is matched exactly, never rounded, so there is no bucketing rule here — only the
 * serializer.
 */

/** A single indexing capability, in typed form — never a hash, never a raw JSON string. */
export type IndexingCapability = {
  /**
   * The EVM chain id the node is (or is being searched as) actively indexing. A positive safe
   * integer; serialized as plain base-10 digits, with no quotes, leading zeros, or exponent.
   */
  chainId: number
}

/**
 * The canonical byte-exact content string for an indexing capability. This is the only thing
 * that ever gets hashed to derive a content id, on either side of a search, and is therefore
 * the single source of truth for it — nothing else in this package (or in a cooperating
 * implementation elsewhere) should ever assemble this string by hand.
 *
 * The shape is `{"indexing":{"chainId":<chainId>}}` — the wrapper key `"indexing"` is the
 * namespace/version (a future breaking change would use e.g. `"indexing_v2"`), and `chainId`
 * is written out as plain decimal digits. The structure is built directly, field by field,
 * rather than via `JSON.stringify`, so the bytes can never drift with a JS engine's object-key
 * ordering or number formatting.
 */
export function indexingCapabilityContent(cap: IndexingCapability): string {
  if (!Number.isSafeInteger(cap.chainId) || cap.chainId < 1) {
    throw new Error(
      `indexingCapabilityContent: "chainId" must be a positive safe integer, got ${cap.chainId}`
    )
  }
  return `{"indexing":{"chainId":${cap.chainId}}}`
}
