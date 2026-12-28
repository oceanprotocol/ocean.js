/**
 * The typed and serialized form of a single persistent-storage capability advertisement, and
 * the bucketing rule used to keep the number of distinct advertisements small.
 *
 * This module is intentionally pure: no network access, no libp2p, no I/O. It only turns a typed
 * capability into the exact byte string that gets hashed into a content id. Two independent
 * codebases compute this same content id from the same rule — a node when it advertises on the
 * DHT what storage it offers (ocean-node `src/components/P2P/storageCapability.ts`), and a caller
 * here when it searches for a node that offers storage — so identical bytes matter more than
 * almost anything else in this file. Nothing here should ever be "obviously equivalent" to what
 * it mirrors on the node side; it must be identical, which is why every value is pinned by a
 * golden-vector test that is mirrored, row for row, in the other repository.
 */

/**
 * A single storage capability, in typed form — never a hash, never a raw JSON string. Three
 * shapes are expressible:
 *   - size-only (Shape A): `{ free, size }` — "offers storage of this size", the key for
 *     "I need 20 GB storage".
 *   - size + payment (Shape B): `{ free: false, size, chainId, token }` — adds the payment
 *     dimension, the key for "...and I want to pay with USDC on Base".
 *   - bare marker: `{ free: true }` with no size — "offers free storage of unspecified /
 *     unbounded size", used by a free-mode node that has no finite per-bucket cap to announce.
 */
export type StorageCapability = {
  /** Whether this is free storage (a free-tier node, or a `price === 0` pack). */
  free: boolean
  /**
   * Size in GB, a positive integer bucket (see {@link storageBucketsUpTo}). Omitted only for the
   * bare free marker, where no finite size exists to advertise.
   */
  size?: number
  /**
   * The EVM chain id the payment token lives on. Present only together with `token` (Shape B),
   * and never without a `size`.
   */
  chainId?: number
  /**
   * The payment token address. Present only together with `chainId` (Shape B). Lower-cased here
   * before serialization so the bytes are stable regardless of the caller's casing; the
   * cooperating node side lower-cases identically.
   */
  token?: string
}

/**
 * The canonical byte-exact content string for a storage capability. This is the only thing that
 * ever gets hashed to derive a content id, on either side of a discovery lookup, and is therefore
 * the single source of truth for it — nothing else in this package (or in the cooperating
 * implementation elsewhere) should ever assemble this string by hand.
 *
 * The shape is one of:
 *   - `{"storage":{"free":<bool>}}`                               (bare marker)
 *   - `{"storage":{"free":<bool>,"size":<int>}}`                  (Shape A)
 *   - `{"storage":{"free":<bool>,"size":<int>,"chainId":<int>,"token":"<addr>"}}` (Shape B)
 *
 * The field order — `free`, then `size`, then `chainId`, then `token` — is written out explicitly
 * rather than left to however a JS engine would order the keys of an object literal, so the bytes
 * can never drift. The wrapper key `"storage"` namespaces and implicitly versions the scheme: a
 * future breaking format change becomes a new wrapper key (e.g. `"storage_v2"`).
 *
 * `size` and `chainId` are validated with `Number.isSafeInteger`, not merely `Number.isInteger`:
 * a value above 2**53 would serialize in exponential form and could not be reproduced
 * byte-for-byte by a cooperating implementation in another language.
 */
export function storageCapabilityContent(cap: StorageCapability): string {
  if (typeof cap.free !== 'boolean') {
    throw new Error('storageCapabilityContent: "free" must be a boolean')
  }
  const hasChainId = cap.chainId !== undefined && cap.chainId !== null
  const hasToken = cap.token !== undefined && cap.token !== null
  if (hasChainId !== hasToken) {
    throw new Error(
      'storageCapabilityContent: "chainId" and "token" must be provided together or not at all'
    )
  }
  const hasSize = cap.size !== undefined && cap.size !== null
  if (hasChainId && !hasSize) {
    throw new Error(
      'storageCapabilityContent: "chainId"/"token" require a "size" — a payment key with no size to pay for is meaningless'
    )
  }

  const freeField = cap.free ? 'true' : 'false'
  let inner = `"free":${freeField}`

  if (hasSize) {
    if (!Number.isSafeInteger(cap.size) || (cap.size as number) < 1) {
      throw new Error(
        `storageCapabilityContent: "size" must be a positive safe integer, got ${cap.size}`
      )
    }
    inner += `,"size":${cap.size}`
  }

  if (hasChainId) {
    if (!Number.isSafeInteger(cap.chainId) || (cap.chainId as number) < 1) {
      throw new Error(
        `storageCapabilityContent: "chainId" must be a positive safe integer, got ${cap.chainId}`
      )
    }
    if (typeof cap.token !== 'string' || cap.token.length === 0) {
      throw new Error('storageCapabilityContent: "token" must be a non-empty string')
    }
    // JSON.stringify only to get a correctly quoted-and-escaped string value; the surrounding
    // structure is written out explicitly so the field order can never drift.
    inner += `,"chainId":${cap.chainId},"token":${JSON.stringify(cap.token.toLowerCase())}`
  }

  return `{"storage":{${inner}}}`
}

/**
 * Largest power of two less than or equal to `value`. Pure integer arithmetic (no bitwise
 * truncation to 32 bits, no floating-point `log2` rounding) so it stays exact well past the
 * ranges any real storage size reaches.
 */
function largestPowerOfTwoAtMost(value: number): number {
  let bucket = 1
  while (bucket * 2 <= value) bucket *= 2
  return bucket
}

/**
 * Buckets a storage size (in GB) down to the nearest power of two at or below it. Both the
 * announce side and the query side call this: an announcer emits every bucket at or below its
 * true `sizeGB`, and a search request is bucketed down to the nearest one it could plausibly
 * find. That produces false positives (a query for `9` buckets to `8` and matches a provider
 * whose real size is exactly `8`) and never false negatives — which is exactly why a caller must
 * verify a candidate against its real `status` before trusting a bucket match; the bucket is a
 * coarse prefilter, not an answer by itself.
 *
 * A caller with a fractional size (e.g. "1.5 GB") must round it to an integer before calling this
 * — the function rejects non-integers rather than guessing a rounding direction. For a capacity
 * requirement, round UP (`Math.ceil`): the downward bucketing done here is a prefilter, but the
 * caller's real size still has to cover the data.
 */
export function storageBucketFor(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`storageBucketFor: "value" must be a positive integer, got ${value}`)
  }
  return largestPowerOfTwoAtMost(value)
}

/**
 * Every bucket at or below `max` GB: `1, 2, 4, 8, ...` up to (and including, if it is itself a
 * power of two) `max`. Returns `[]` for a non-integer or sub-1 max, so a caller can simply
 * iterate the result. Mainly used on the announce side; exposed here for parity and tests.
 */
export function storageBucketsUpTo(max: number): number[] {
  if (!Number.isInteger(max) || max < 1) return []
  const buckets: number[] = []
  let bucket = 1
  while (bucket <= max) {
    buckets.push(bucket)
    bucket *= 2
  }
  return buckets
}

/**
 * Whole GB in a byte count, rounding down (`500 MB -> 0`, `10.5 GB -> 10`). The same conversion
 * the node uses for its free-mode announce and its `status.persistentStorage.freeSizeGB`, so a
 * client interpreting that field here agrees with what the node advertised.
 */
export function bytesToWholeGB(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0
  return Math.floor(bytes / (1024 * 1024 * 1024))
}

/** The bare "offers free storage of unspecified size" marker, pre-serialized for convenience. */
export const STORAGE_FREE_MARKER = storageCapabilityContent({ free: true })
