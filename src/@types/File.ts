import { AccessList } from './AccessList.js'
export interface HeadersObject {
  [key: string]: string
}

export enum FileObjectType {
  URL = 'url',

  IPFS = 'ipfs',

  ARWEAVE = 'arweave',

  S3 = 's3',

  FTP = 'ftp'
}

export enum EncryptMethod {
  AES = 'AES',

  ECIES = 'ECIES'
}

export interface BaseFileObject {
  type: FileObjectType | string
  encryptedBy?: string
  encryptMethod?: EncryptMethod
}

export interface UrlFileObject extends BaseFileObject {
  url: string
  method: string
  headers?: HeadersObject
}

export interface IpfsFileObject extends BaseFileObject {
  hash: string
}

export interface ArweaveFileObject extends BaseFileObject {
  transactionId: string
}

export interface S3Object {
  endpoint: string
  region?: string
  objectKey: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  /** If true, use path-style addressing (e.g. endpoint/bucket/key). Required for some S3-compatible services (e.g. MinIO). Default false (virtual-host style, e.g. bucket.endpoint/key). */
  forcePathStyle?: boolean
}
export interface S3FileObject extends BaseFileObject {
  s3Access: S3Object
}

export interface FtpFileObject extends BaseFileObject {
  /** Full FTP or FTPS URL: ftp://[user:password@]host[:port]/path or ftps://... */
  url: string
}

export interface PersistentStorageObject extends BaseFileObject {
  type: 'nodePersistentStorage'
  bucketId: string
  fileName: string
}

export type StorageObject =
  | UrlFileObject
  | IpfsFileObject
  | ArweaveFileObject
  | S3FileObject
  | FtpFileObject
  | PersistentStorageObject

export type PersistentStorageAccessList = AccessList

export interface PersistentStorageCreateBucketRequest {
  // Read/use access list (members may read the bucket and mount it read-only).
  accessLists: PersistentStorageAccessList[]
  // Write access list (members may additionally mount read-write and upload/delete). Write implies
  // read. Omitted/empty => only the owner can write. Both lists must be empty if the node disables
  // bucket sharing.
  writeAccessLists?: PersistentStorageAccessList[]
  label?: string
  // Paid mode only: the pack to buy when creating the bucket. On a paid node a bucket cannot be
  // created without a valid escrow payment, so these are required there; on a free node they are
  // ignored. The payer must set up the escrow authorization first (see initializePersistentStoragePayment).
  chainId?: number
  feeToken?: string
  packId?: string
  // Optional third-party sponsors of the escrow payment (see subsidyProviders docs).
  subsidyProviders?: string[]
  // Optional client-generated idempotency key (a UUIDv4), used by the node as the bucketId. Makes a
  // paid create safe to retry after a lost response: a second create with the same key returns the
  // existing bucket instead of creating a new one and charging again. Generate it once and REUSE it
  // across retries of the same create (a fresh key each attempt defeats the purpose). Omitted => the
  // node assigns a random bucketId (not retry-safe).
  idempotencyKey?: string
}

// Result of creating a bucket. In paid mode the node returns the bucket's size and paid validity;
// `pendingRecovery` is true when the escrow payment was claimed but the bucket's validity could not
// be finalized — the bucket exists and must be completed via payPersistentStorageBucket (never
// re-created, which would double-charge). In free mode only `bucketId` is meaningful.
export interface PersistentStorageCreateBucketResponse {
  bucketId: string
  owner?: string
  accessLists?: PersistentStorageAccessList[]
  writeAccessLists?: PersistentStorageAccessList[]
  label?: string | null
  sizeGB?: number | null
  expiresAt?: number | null
  pendingRecovery?: boolean
  error?: string | null
  // Echoed back by the node on a paid create/pay so the caller can reconcile the charge.
  packId?: string
  chainId?: number
  token?: string
}

export interface PersistentStorageBucket {
  bucketId: string
  owner: string
  createdAt: number
  accessLists: PersistentStorageAccessList[]
  label?: string | null
  // Paid buckets only (absent/null on free or legacy buckets): size in whole GB, and the Unix-ms
  // timestamp the paid validity ends.
  sizeGB?: number | null
  expiresAt?: number | null
}

export interface PersistentStorageFileEntry {
  bucketId: string
  name: string
  size: number
  lastModified: number
}

/** Mount mode for a user-declared whole-bucket mount. */
export type BucketMountMode = 'ro' | 'rw'

/**
 * A whole persistent-storage bucket to bind-mount into a compute job or service container.
 * The node mounts it (read-only by default) at the server-derived path
 * `/data/persistentStorage/<bucketId>/` — the mount target is NOT caller-supplied.
 * `rw` requires the caller to be on the bucket's write access list (or its owner) and the
 * node to allow read-write mounts. See ocean-node #1679.
 */
export interface BucketMount {
  bucketId: string
  mode?: BucketMountMode // defaults to 'ro' when omitted
}

export interface PersistentStorageDeleteFileResponse {
  success: boolean
}

export interface PersistentStorageUpdateBucketResponse {
  bucketId: string
  label: string | null
  accessLists?: PersistentStorageAccessList[]
  writeAccessLists?: PersistentStorageAccessList[]
}

// Owner-only update of a bucket's label and/or access lists after creation. Any field left undefined
// is unchanged on the node.
export interface PersistentStorageUpdateBucketRequest {
  label?: string | null
  accessLists?: PersistentStorageAccessList[]
  writeAccessLists?: PersistentStorageAccessList[]
}

// --- Paid buckets ("packs" pricing) ---

// One purchasable storage pack: a fixed bundle of size + duration + price. `price` is the whole
// amount charged in the owning group's `feeToken`, in HUMAN token units (fractional allowed), not wei.
// `price` may be 0 — a FREE pack (the node creates/renews the bucket with no escrow payment; the
// create/pay flow still runs but no funds move). A pack may also be gated by `accessList`.
export interface StoragePack {
  id: string
  sizeGB: number
  durationDays: number
  price: number
  // Optional access gate. When present (non-empty), only an address holding a token in one of these
  // on-chain access-list contracts may buy/renew the pack (same AccessList model as bucket sharing).
  // Omitted/empty => public pack. The node enforces this authoritatively on create/pay; a client can
  // read it from listPacks / node status to tell whether the caller qualifies (advisory preflight).
  accessList?: AccessList[]
}

// A pack list flattened with the chain + token it is purchased on (as returned by listPacks / status).
export interface StoragePackOffer extends StoragePack {
  chainId: number
  feeToken: string
}

// Operator pack catalogue as configured on the node (packs by chainId -> feeToken group).
export interface PersistentStoragePricing {
  packs: {
    [chainId: string]: Array<{
      feeToken: string
      packs: StoragePack[]
    }>
  }
  // Read-only grace (days) after expiry before deletion. Default 7.
  deleteGraceDays?: number
  // Most validity (days ahead of now) a bucket may hold. Default 365.
  maxValidityDays?: number
}

// Response of listPersistentStoragePacks: the offered packs plus the node's grace/validity policy.
export interface PersistentStoragePacksResponse {
  packs: StoragePackOffer[]
  deleteGraceDays?: number
  maxValidityDays?: number
}

// Selects a pack to quote/buy.
export interface PersistentStoragePackSelection {
  chainId: number
  feeToken: string
  packId: string
  // Optional third-party sponsors of the escrow payment.
  subsidyProviders?: string[]
}

// Escrow quote returned by initializePersistentStoragePayment. `cost`/`amount` are HUMAN `token`
// units (NOT wei): `cost` is the configured pack price, `amount` the same value normalised to the
// token's decimals (what actually gets locked). The payer uses these to fund + authorize escrow
// before calling create/pay.
export interface PersistentStoragePaymentQuote {
  packId: string
  sizeGB: number
  durationDays: number
  chainId: number
  token: string
  escrowAddress: string
  payee: string
  cost: number
  amount: string
  minLockSeconds: number
}
