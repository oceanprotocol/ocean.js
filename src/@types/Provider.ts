import { type Multiaddr } from '@multiformats/multiaddr'
import { Signer } from 'ethers'
import type { PeerId } from '@libp2p/interface'
import type { AccessList } from './AccessList.js'
import type { PersistentStoragePricing, StoragePackOffer } from './File.js'
export interface ProviderFees {
  providerFeeAddress: string
  providerFeeToken: string
  providerFeeAmount: string
  v: string
  r: string
  s: string
  providerData: string
  validUntil: string
}

export interface MaxProviderFee {
  providerFeeToken: string
  providerFeeAmount: string // human-readable token units, e.g. '5' for 5 USDC
}

export interface ProviderFeePreview {
  providerFeeToken: string
  providerFeeAmount: string // base units (wei), as returned by the node
  providerFeeAmountFormatted: string // human-readable, via unitsToAmount
  // false => the token's decimals() could not be read, so providerFeeAmountFormatted holds the raw
  // base-unit amount (NOT a token amount). Label accordingly; never show it as tokens.
  providerFeeAmountFormattedOk: boolean
  providerFeeAddress: string
  validUntil: string
}

export interface ProviderInitialize {
  datatoken: string
  nonce: string
  computeAddress: string
  providerFee: ProviderFees
}

export interface ProviderComputeInitialize {
  datatoken?: string
  validOrder?: string
  providerFee?: ProviderFees
}

export interface ProviderComputeInitializePayment {
  escrowAddress: string
  chainId: number
  payee: string
  token: string
  amount: number
  minLockSeconds: number
}

export interface ProviderComputeInitializeResults {
  algorithm?: ProviderComputeInitialize
  datasets?: ProviderComputeInitialize[]
  payment?: ProviderComputeInitializePayment
}

export interface NodeP2P {
  nodeId: string
  multiaddress?: Multiaddr[]
}
export type OceanNode = string | NodeP2P | PeerId

export interface NodeStatusProvider {
  chainId: string
  network: string
}

export interface NodeStatusIndexer {
  chainId: string
  network: string
  block: string
}

/**
 * A typed request to `BaseProvider.findIndexingProviders`. Built from an ordinary chain id —
 * never a hand-built JSON string, never a content id.
 */
export interface FindIndexingProvidersRequest {
  /** The EVM chain id to find indexing nodes for. A positive safe integer. */
  chainId: number
  signal?: AbortSignal
}

/**
 * A node that announced on the DHT that it indexes the requested chain *and* whose live
 * (detailed) status confirms it — the announcement alone is only a prefilter, because a DHT
 * provider record can outlive the node's indexing of that chain (ocean-node #1658). `node` is
 * directly usable as the `node` argument to other typed calls on this SDK's provider client
 * (e.g. `resolveDdo`, `queryAssets`, `getNodeStatus`). `indexer` is the confirming per-chain
 * entry from the node's status (last-indexed block included).
 */
export interface IndexingProviderMatch {
  node: NodeP2P
  indexer: NodeStatusIndexer
}

/**
 * Result of `BaseProvider.findIndexingProviders`. Always a typed value, even when nothing
 * matched — "nothing found" is a normal outcome here, never a thrown error.
 */
export interface FindIndexingProvidersResult {
  /** Nodes that announced the chain *and* confirmed it via their detailed status. */
  providers: IndexingProviderMatch[]
  /**
   * Every peer id that announced the chain on the DHT, before confirmation — so an empty
   * `providers` is never a mystery (announced-but-unconfirmed vs nothing announced at all).
   */
  providerIds: string[]
  /**
   * Set when the result is not the full story: the DHT walk ended early, or the signal was
   * aborted before every announced candidate could be confirmed. `providerIds` is always the
   * real announcer list; `providers` (the confirmed subset) may be truncated.
   */
  partial?: true
  /** Present alongside `partial`, describing why the result is incomplete. */
  error?: string
}

/**
 * A typed request to `BaseProvider.findStorageProviders`. Built from an ordinary desired size (and
 * optionally a payment token/chain) — never a hand-built JSON string, never a content id.
 */
export interface FindStorageProvidersRequest {
  /**
   * The storage size the caller needs, in GB. A positive integer — round a fractional capacity
   * requirement UP (`Math.ceil`) first, never down: the confirmation gate matches packs with
   * `sizeGB >= request.sizeGB`, so flooring 1.5 to 1 would accept a 1 GB pack that cannot hold the
   * data (and 0.5 would floor to 0, which this call rejects). The SDK still buckets the size down
   * on its own when it builds the coarse DHT lookup key.
   */
  sizeGB: number
  /**
   * Search free storage instead of paid. Default `false` (paid). A free search also looks up the
   * bare free marker, so an unlimited free node (which advertises no sized string) is still found.
   */
  free?: boolean
  /**
   * Optional payment filter (paid search only): only nodes that take this token on this chain.
   * `chainId` and `token` must be given together (enforced only for a paid search). A free search
   * ignores them silently — free storage has no payment token — and does not reject a stray one.
   */
  chainId?: number
  token?: string
  signal?: AbortSignal
}

/**
 * A node that announced storage on the DHT *and* whose live status confirms a matching offering —
 * the announcement alone is only a prefilter (a DHT provider record can outlive the config that
 * produced it). `node` is directly usable as the `node` argument to the persistent-storage calls
 * on this SDK. The remaining fields are the confirmed, exact offering read from the node's status.
 */
export interface StorageProviderMatch {
  node: NodeP2P
  /** The node's billing mode (`status.persistentStorage.paid`). */
  paid: boolean
  /**
   * Paid match: the packs on this node (flattened with chain + token) that satisfy the request
   * (size >= requested, matching free flag, and the payment filter if one was given). The caller
   * picks one and buys it. Empty for a pure free-mode match. An `accessList`-gated pack is included
   * (the gate is enforced by the node on buy); read `pack.accessList` to preflight eligibility.
   */
  packs: StoragePackOffer[]
  /**
   * Free-mode match: the node's per-bucket free size cap in GB, or `undefined` for an unlimited
   * free node (one that reports no cap). Only set when the match came from a free-mode node, not
   * from a free pack on a paid node.
   */
  freeSizeGB?: number
}

/**
 * Result of `BaseProvider.findStorageProviders`. Always a typed value, even when nothing matched —
 * "nothing found" is a normal outcome here, never a thrown error.
 */
export interface FindStorageProvidersResult {
  /** Nodes that announced matching storage *and* confirmed it via their status. */
  providers: StorageProviderMatch[]
  /**
   * Every peer id that announced a matching capability on the DHT, before confirmation — so an
   * empty `providers` is never a mystery (announced-but-unconfirmed vs nothing announced at all).
   */
  providerIds: string[]
  /**
   * Set when the result is not the full story: a DHT walk ended early, or the signal was aborted
   * before every announced candidate could be confirmed.
   */
  partial?: true
  /** Present alongside `partial`, describing why the result is incomplete. */
  error?: string
}

export interface NodeStatusMaintenance {
  enabled: boolean
  /** Detailed status only: compute jobs still running while draining. */
  runningComputeJobs?: number
  /** Detailed status only: services still running while draining. */
  runningServices?: number
  /** Detailed status only: unix seconds, drain ETA. */
  latestExpectedEndTime?: number
}

/**
 * Node auth-token policy, read from `status.authTokenPolicy` (companion node plan §17.2). Lets a
 * client discover what a node requires/accepts before minting or presenting a token.
 */
export interface AuthTokenPolicy {
  /** seconds — hard cap on token lifetime; clients cap `validUntil` to this. */
  maxTokenLifetime: number
  /** 'disabled' = foreign tokens rejected; 'allowlist' = honored only from `trustedIssuers`. */
  crossNode: 'disabled' | 'allowlist'
  /** present only when crossNode === 'allowlist' — the issuer peerIds this node honors. */
  trustedIssuers?: string[]
  /** behaviour when a token's issuer is unreachable. */
  revocationFallback: 'closed' | 'cache' | 'open'
  /** seconds; present only when revocationFallback === 'cache'. */
  softFailGrace?: number
  /** OJ-03: node supports the status clientChallenge / signedChallenge proof-of-possession. */
  challengeSupported: true
}

export interface NodeStatus {
  id: string
  publicKey: string
  friendlyName: string
  address: string
  version: string
  http: boolean
  p2p: boolean
  /**
   * OJ-03: present only when the status request included a `clientChallenge`. The node's
   * libp2p-identity-key signature (0x-hex) over utf8(STATUS_CHALLENGE_DOMAIN + clientChallenge),
   * proving control of the key the peerId commits to. Verify with {@link verifyNodeChallenge}.
   */
  signedChallenge?: string
  /** Node auth-token policy (plan §17.2). Absent on nodes that predate scoped tokens. */
  authTokenPolicy?: AuthTokenPolicy
  provider: NodeStatusProvider[]
  /**
   * Per-chain last-indexed-block info. Populated by DETAILED status only (the node reads it from
   * its metadata DB per chain); basic status — what `getNodeStatus()` requests — returns `[]`.
   */
  indexer: NodeStatusIndexer[]
  escrowAddress: Record<string, string>
  /** chainId -> subsidy-provider contract addresses the node applies. Absent on older nodes. */
  subsidyProviders?: Record<string, string[]>
  /**
   * When true, a caller-supplied `subsidyProviders` list must be a subset of the node's
   * `subsidyProviders` for the chain (the node rejects the request otherwise). Absent on older nodes.
   */
  subsidyProviderFilter?: boolean
  /**
   * Per-provider-contract image allowlist (provider address -> allowed docker refs). A provider
   * only subsidizes a job whose image matches; `{}` / absent = unrestricted. Absent on older nodes.
   */
  subsidyProviderAllowedImages?: Record<string, string[]>
  /**
   * Seconds reserved to claim an escrow payment (the node's `ESCROW_CLAIM_TIMEOUT`, default 3600).
   * Added to a job's `maxJobDuration` when locking escrow funds, so the caller can tell how long
   * funds stay locked beyond the job's runtime. Absent on older nodes.
   */
  claimDurationTimeout?: number
  /** Maintenance (drain) mode. Absent on nodes that predate the feature. */
  maintenance?: NodeStatusMaintenance
  /** Detailed status only (`getNodeStatus(uri, signal, true)`): configured C2D clusters (opaque shape). */
  c2dClusters?: unknown[]
  /** Detailed status only (`getNodeStatus(uri, signal, true)`): schemas the node supports (opaque shape). */
  supportedSchemas?: unknown
  supportedStorage: Record<string, boolean>
  platform: {
    cpus: number
    freemem: number
    totalmem: number
    loadavg: number[]
    arch: string
    machine: string
    platform: string
    osType: string
    node: string
  }
  codeHash: string
  allowedAdmins: {
    addresses: string[]
    // Per-chain map of admin access-list contract addresses, keyed by chain ID
    // (e.g. `{ "137": ["0x…"], "8996": ["0x…"] }`), as published by Ocean Node's
    // `getAdminAddresses()`. `null`/absent when the node has no admin access list configured.
    accessLists: { [chainId: string]: string[] } | null
  }
  uptime: number
  persistentStorage?: {
    accessLists?: AccessList[]
    // Whether the node honours bucket access lists. When false (the node default), only a
    // bucket's owner can use it and creating a bucket with accessLists is rejected. Absent on
    // nodes that predate the setting, which always honour access lists.
    allowBucketSharing?: boolean
    // Whether the node charges for buckets (>=1 pack configured). false => free/permanent buckets.
    paid?: boolean
    // The operator's pack catalogue, announced only in paid mode so clients can discover pricing
    // straight from node status (same public data as the persistentStorageListPacks command).
    pricing?: PersistentStoragePricing
    // Free mode only (no pricing): the per-bucket size cap in whole GB when the node has a quota
    // configured — including `0` for a sub-1GB cap. ABSENT means the node is unlimited (no quota).
    // So a client reads absence as "unlimited" (matches any size) and a present value (incl. `0`)
    // as a finite cap to check the requested size against.
    freeSizeGB?: number
  }
}

/**
 * Shapes for the per-node resource metrics API (`getNodeMetrics` /
 * `getNodeMetricsHistory`). These mirror the `@types/nodeMetrics.ts` types on the ocean-node
 * side, so the client payload and the node response have an identical shape.
 */
export interface NodeMetricsGpu {
  resourceId: string
  vendor?: string
  utilizationPercent?: number
  memoryUsedBytes?: number
  memoryTotalBytes?: number
  temperatureC?: number
  powerWatts?: number
}

export interface NodeMetricsEnvResource {
  env: string
  resource: string
  total: number
  inUse: number
}

export interface NodeMetricsSnapshot {
  // epoch ms when the snapshot was assembled
  collectedAt: number
  // Freshness signal: false means NO engine had a fresh compute aggregate, so every scalar
  // below is a structural zero rather than a genuine reading.
  hasAggregate: boolean
  cpu: {
    usagePercent: number
    coresAllocated: number
    hostCores: number
    throttledCount: number
    loadAverage: number[]
  }
  memory: {
    usedBytes: number
    limitBytes: number
    hostFreeBytes: number
    hostTotalBytes: number
  }
  disk: {
    usedBytes: number
  }
  network: {
    rxBytes: number
    txBytes: number
  }
  jobs: {
    running: number
    runningFree: number
    queued: number
    queuedFree: number
  }
  gpu: NodeMetricsGpu[]
  env: NodeMetricsEnvResource[]
  meta: {
    sampledContainers: number
    oldestSampleAgeSeconds: number
  }
}

/**
 * One hourly bucket returned by `getNodeMetricsHistory`. Scalars are arithmetic means over the
 * hour's samples; `sampleCount` is how many minute-samples fed the average.
 */
export interface NodeMetricsHourly {
  // epoch ms of the floored UTC hour this bucket covers
  hourStart: number
  sampleCount: number
  cpu: {
    usagePercent: number
    coresAllocated: number
    hostCores: number
    throttledCount: number
  }
  memory: {
    usedBytes: number
    limitBytes: number
    hostFreeBytes: number
    hostTotalBytes: number
  }
  disk: {
    usedBytes: number
  }
  network: {
    rxBytes: number
    txBytes: number
  }
  jobs: {
    running: number
    runningFree: number
    queued: number
    queuedFree: number
  }
  gpu: NodeMetricsGpu[]
  env: NodeMetricsEnvResource[]
  meta: {
    sampledContainers: number
  }
}

export interface NodeMetricsHistoryResult {
  startTime: number
  stopTime: number
  count: number
  buckets: NodeMetricsHourly[]
}

export interface UserCustomParameters {
  [key: string]: any
}

export const PROTOCOL_COMMANDS = {
  DOWNLOAD: 'download',
  ENCRYPT: 'encrypt',
  ENCRYPT_FILE: 'encryptFile',
  DECRYPT_DDO: 'decryptDDO',
  GET_DDO: 'getDDO',
  QUERY: 'query',
  QUERY_ASSETS: 'queryAssets',
  QUERY_ORDERS: 'queryOrders',
  QUERY_TAGS: 'queryTags',
  QUERY_OWNERS: 'queryOwners',
  QUERY_STATS: 'queryStats',
  QUERY_ESCROW_EVENTS: 'queryEscrowEvents',
  QUERY_ACCESS_LISTS: 'queryAccessLists',
  NONCE: 'nonce',
  STATUS: 'status',
  DETAILED_STATUS: 'detailedStatus',
  FIND_DDO: 'findDDO',
  GET_FEES: 'getFees',
  FILE_INFO: 'fileInfo',
  VALIDATE_DDO: 'validateDDO',
  COMPUTE_GET_ENVIRONMENTS: 'getComputeEnvironments',
  COMPUTE_START: 'startCompute',
  FREE_COMPUTE_START: 'freeStartCompute',
  COMPUTE_STOP: 'stopCompute',
  COMPUTE_GET_STATUS: 'getComputeStatus',
  COMPUTE_GET_STREAMABLE_LOGS: 'getComputeStreamableLogs',
  COMPUTE_GET_RESULT: 'getComputeResult',
  COMPUTE_INITIALIZE: 'initializeCompute',
  STOP_NODE: 'stopNode',
  STOP_JOB: 'stopJob',
  REINDEX_TX: 'reindexTx',
  REINDEX_CHAIN: 'reindexChain',
  HANDLE_INDEXING_THREAD: 'handleIndexingThread',
  COLLECT_FEES: 'collectFees',
  POLICY_SERVER_PASSTHROUGH: 'PolicyServerPassthrough',
  POLICY_SERVER_INITIALIZE: 'PolicyServerInitialize',
  GET_P2P_PEER: 'getP2PPeer',
  GET_P2P_PEERS: 'getP2PPeers',
  GET_P2P_NETWORK_STATS: 'getP2PNetworkStats',
  GET_NODE_METRICS: 'getNodeMetrics',
  GET_NODE_METRICS_HISTORY: 'getNodeMetricsHistory',
  FIND_PEER: 'findPeer',
  CREATE_AUTH_TOKEN: 'createAuthToken',
  INVALIDATE_AUTH_TOKEN: 'invalidateAuthToken',
  VALIDATE_AUTH_TOKEN: 'validateAuthToken',
  FETCH_CONFIG: 'fetchConfig',
  PUSH_CONFIG: 'pushConfig',
  GET_LOGS: 'getLogs',
  SET_MAINTENANCE: 'setMaintenance',
  JOBS: 'jobs',
  PERSISTENT_STORAGE_CREATE_BUCKET: 'persistentStorageCreateBucket',
  PERSISTENT_STORAGE_UPDATE_BUCKET: 'persistentStorageUpdateBucket',
  PERSISTENT_STORAGE_GET_BUCKETS: 'persistentStorageGetBuckets',
  PERSISTENT_STORAGE_LIST_FILES: 'persistentStorageListFiles',
  PERSISTENT_STORAGE_UPLOAD_FILE: 'persistentStorageUploadFile',
  PERSISTENT_STORAGE_GET_FILE_OBJECT: 'persistentStorageGetFileObject',
  PERSISTENT_STORAGE_DELETE_FILE: 'persistentStorageDeleteFile',
  PERSISTENT_STORAGE_DOWNLOAD_FILE: 'persistentStorageDownloadFile',
  PERSISTENT_STORAGE_LIST_PACKS: 'persistentStorageListPacks',
  PERSISTENT_STORAGE_INITIALIZE_PAYMENT: 'persistentStorageInitializePayment',
  PERSISTENT_STORAGE_PAY_BUCKET: 'persistentStoragePayBucket',
  SERVICE_GET_TEMPLATES: 'serviceGetTemplates',
  SERVICE_START: 'serviceStart',
  SERVICE_STOP: 'serviceStop',
  SERVICE_RESTART: 'serviceRestart',
  SERVICE_GET_STATUS: 'serviceGetStatus',
  SERVICE_LIST: 'serviceList',
  SERVICE_EXTEND: 'serviceExtend',
  SERVICE_GET_STREAMABLE_LOGS: 'serviceGetStreamableLogs',
  GET_ESCROW_EVENTS: 'getEscrowEvents',
  GET_SUBSIDY_EVENTS: 'getSubsidyEvents',
  GET_SUBSIDY_PROVIDERS: 'getSubsidyProviders',
  SERVICE_GET_RESULT: 'serviceGetResult'
}

export interface NodeLogsParams {
  logId?: string
  startTime?: string
  endTime?: string
  maxLogs?: number
  moduleName?: string
  level?: string
  page?: number
}

export type IndexingThreadAction = 'START_THREAD' | 'STOP_THREAD'

/** Job descriptor returned by the node's reindexTx / reindexChain admin commands. */
export interface NodeAdminJobStatus {
  command: string
  timestamp: string
  jobId: string
  status: string
  hash: string
}

export interface CollectFeesParams {
  chainId: number
  /** ERC20 address, or the zero address for the chain's native token. */
  tokenAddress: string
  destinationAddress: string
  /** Human units (scaled by the token's decimals on the node). Omit to sweep the whole balance. */
  tokenAmount?: string | number
}

export interface CollectFeesResult {
  tx: string
  message: string
}

export interface NodeLogEntry {
  timestamp: string
  level: string
  moduleName: string
  message: string
  meta?: Record<string, any>
}

export interface CompleteSignature {
  consumerAddress: string
  nonce: string
  signature: string
}

/**
 * A caller-supplied signing callback paired with the consumer address it signs for.
 *
 * `signMessage` receives the RAW request message that ocean.js builds (e.g.
 * `address + nonce + command + issuerPeerId`, or the create-auth-token message) and must
 * return a signature the target node will accept for `address`. The callback OWNS its own
 * hashing: an EOA-backed implementation reproduces {@link SignatureUtils.signRequest}
 * (keccak256 pre-hash, then `personal_sign`), while a smart-contract-account (ERC-1271)
 * implementation signs the raw message so the node's `hashMessage(message)` check matches.
 *
 * This is the only variant that works for smart accounts, which cannot be an ethers `Signer`
 * (no private key to expose) and whose ERC-1271 signatures are not recoverable to `address` —
 * hence the address must be carried explicitly.
 */
export interface SignatureFunction {
  /** The consumer / smart-account address the produced signatures authenticate as. */
  address: string
  /** Signs the raw ocean.js request message; see {@link SignatureFunction} for hashing rules. */
  signMessage: (message: string) => Promise<string>
  /**
   * Must NOT be present. The runtime guard (`isSignatureFunction`) discriminates this shape from an
   * ethers `Signer` by the ABSENCE of a `getAddress` method, so the static type forbids one too —
   * keeping the type and the runtime check in lock-step. A real ethers `Signer` (which has
   * `getAddress()`) is therefore not assignable here and is routed to the keccak-pre-hashing path.
   */
  getAddress?: never
}

export type SignerOrAuthTokenOrSignature = string | Signer | CompleteSignature

/**
 * {@link SignerOrAuthTokenOrSignature} plus {@link SignatureFunction}. Used by every
 * authenticated command / data method so smart accounts (ERC-1271) have a usable path.
 */
export type SignerOrAuthTokenOrSignatureOrSignatureFunction =
  SignerOrAuthTokenOrSignature | SignatureFunction

/**
 * Credentials that can MINT or INVALIDATE an auth token: an ethers `Signer` or a
 * {@link SignatureFunction}. A JWT string (the token is the OUTPUT of minting) and a one-shot
 * {@link CompleteSignature} are intentionally excluded — neither can produce the versioned,
 * option-bearing create-auth-token message these methods build.
 */
export type SignerOrSignatureFunction = Signer | SignatureFunction

// ──────────────────────────────────────────────────────────────────────────────────────────
// Scoped auth tokens (companion node plan; ocean.js plan §4 / §9 / §10)
// ──────────────────────────────────────────────────────────────────────────────────────────

/** Sentinel to opt a token OUT of the node-scoped default audience (mint an UNRESTRICTED token). */
export const UNRESTRICTED_AUDIENCE = 'any'

/**
 * Options for {@link Provider.generateAuthToken}. All optional, but when any of audience/scope is
 * set (or when the node-scoped default applies) a `validUntil` is REQUIRED and must be signed —
 * ocean.js does not default it (approved breaking change, plan §10.1).
 */
export interface AuthTokenOptions {
  /**
   * Node peerIds the token may be used at. Omitted ⇒ ocean.js defaults to `[verifiedIssuerPeerId]`
   * (node-scoped, secure by default). Pass {@link UNRESTRICTED_AUDIENCE} to opt out (unrestricted,
   * a reusable network-wide bearer). An explicit `[]` is rejected.
   */
  audience?: string[] | typeof UNRESTRICTED_AUDIENCE
  /** Protocol commands the token may perform (PROTOCOL_COMMANDS values). Omitted ⇒ any command. */
  scope?: string[]
  /** Absolute expiry, epoch-milliseconds integer. REQUIRED for every v2 token. */
  validUntil?: number
  /**
   * Chain id whose RPC the node should use to verify a smart-account (ERC-1271) signature.
   * REQUIRED when minting a token with a {@link SignatureFunction} backed by a smart contract
   * account: on the token path the node skips the ERC-1271 check entirely unless a chainId is
   * pinned (it cannot know which chain the account lives on). Ignored for EOA signers, whose
   * signature is verified by ECDSA recovery with no RPC. It is NOT part of the signed message —
   * the node uses it only to select the RPC — so it does not affect the token's signature.
   */
  chainId?: number
  /**
   * Escape hatch for talking to pre-OJ-03 nodes: when true, skip the issuer identity challenge and
   * trust the status `id`. OFF by default; per-call only (never a global/env default). Reintroduces
   * OJ-03 risk — logged loudly. (plan §8.1 / §11 L1)
   */
  allowUnverifiedIssuer?: boolean
}

/** Command category for the user-facing catalog. */
export type CommandCategory =
  | 'data'
  | 'compute'
  | 'service'
  | 'storage'
  | 'auth'
  | 'admin'
  | 'p2p'
  | 'status'
  | 'other'

/** One entry of the scope-UX command catalog (plan §9.2). */
export interface CommandInfo {
  /** PROTOCOL_COMMANDS value, e.g. 'download'. */
  command: string
  /** one-line human description. */
  description: string
  /** may appear in an auth-token scope (false ⇒ in TOKEN_SCOPE_DISALLOWED). */
  scopable: boolean
  category: CommandCategory
  /** true for the two read-only admin commands (fetchConfig, getLogs). */
  adminReadonly?: boolean
  /** false for commands that reject bearer tokens entirely (mutating admin, decryptDDO). */
  tokenAuth?: boolean
}

/**
 * Commands that may NOT appear in an auth-token `scope` — the client-side mirror of the node's
 * `DISALLOWED_TOKEN_SCOPE_COMMANDS`. No shared package: keep in sync by hand with ocean-node
 * `src/utils/constants.ts`. `fetchConfig`/`getLogs` are NOT here (they are scopable).
 */
export const TOKEN_SCOPE_DISALLOWED: string[] = [
  PROTOCOL_COMMANDS.DECRYPT_DDO,
  PROTOCOL_COMMANDS.STOP_NODE,
  PROTOCOL_COMMANDS.STOP_JOB,
  PROTOCOL_COMMANDS.REINDEX_TX,
  PROTOCOL_COMMANDS.REINDEX_CHAIN,
  PROTOCOL_COMMANDS.HANDLE_INDEXING_THREAD,
  PROTOCOL_COMMANDS.COLLECT_FEES,
  PROTOCOL_COMMANDS.PUSH_CONFIG,
  PROTOCOL_COMMANDS.SET_MAINTENANCE,
  PROTOCOL_COMMANDS.CREATE_AUTH_TOKEN,
  PROTOCOL_COMMANDS.INVALIDATE_AUTH_TOKEN,
  PROTOCOL_COMMANDS.VALIDATE_AUTH_TOKEN
]
