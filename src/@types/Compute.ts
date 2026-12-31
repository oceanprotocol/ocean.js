import { MetadataAlgorithm, ConsumerParameter } from '@oceanprotocol/ddo-js'
import { StorageObject, EncryptMethod, BucketMount } from './File.js'
import { NodeP2P } from './Provider.js'
export type ComputeResultType =
  'algorithmLog' | 'output' | 'configrationLog' | 'publishLog'

// new V2 C2D Compute Environment specs
export interface RunningPlatform {
  architecture: string
  os: string
}

export type ComputeResourceType = 'cpu' | 'ram' | 'disk' | 'gpu'

export interface ComputeResourcesPricingInfo {
  id: string
  price: number
}
export interface ComputeEnvFees {
  feeToken: string
  prices: ComputeResourcesPricingInfo[]
}
export interface ComputeEnvFeesStructure {
  [chainId: string]: ComputeEnvFees[]
}

export interface ComputeResourceRequest {
  id: string
  amount: number
}

/**
 * A cross-resource constraint the node enforces (ocean-node ResourceConstraint): when a parent
 * resource is requested, it constrains another resource. Exactly one of `id` | `type` is set.
 */
export interface ResourceConstraint {
  /** Exact single-resource target (e.g. 'ram', 'gpu0'). */
  id?: string
  /** Group target: aggregates across all env resources whose `type` matches (e.g. 'gpu'). */
  type?: string
  /** Min units of the target; per unit of the parent when `perUnit`, else an absolute floor. */
  min?: number
  /** Max units of the target; per unit of the parent when `perUnit`, else an absolute ceiling. */
  max?: number
  /** undefined/true = ratio (parentAmount * value); false = absolute, enforced only if parent > 0. */
  perUnit?: boolean
  /** When true, this constraint's contribution SUMS with matching aggregate ones into one `id`. */
  aggregate?: boolean
}

/** Result of `estimateServiceCost` — mirrors ocean-node's `calculateResourcesCost`. */
export interface ServiceCostEstimate {
  /** Cost in human token units, computed with the node's own arithmetic. */
  costHuman: number
  /** `feeToken` verbatim as the env advertised it (send this back, not the caller's casing). */
  feeToken: string
  /** Duration after the env minimum-duration floor clamp. */
  effectiveDurationSeconds: number
  /** `ceil(effectiveDuration / 60)` — what the node actually bills. */
  minutesBilled: number
  resources: ComputeResourceRequest[]
  /** Resource ids the env has no price for; the node prices these at 0 silently. */
  unpricedResourceIds: string[]
}

export interface ComputeResource {
  id: string
  type?: ComputeResourceType
  kind?: string
  total?: number // total number of specific resource
  min?: number // min number of resource needed for a job
  max: number // max number of resource for a job
  description?: string
  init?: { [key: string]: any }
  inUse?: number // for display purposes
  // Cross-resource constraints the node enforces when this resource is requested as a parent
  // (e.g. a GPU requiring N cpu per unit). See ResourceConstraint.
  constraints?: ResourceConstraint[]
  // Memory of ONE unit, e.g. "143771 MiB"; the node requires it on GPUs. Parse with
  // parseMemoryTotalBytes(); absent or unparseable means unknown, never big enough.
  memoryTotal?: string
}

export interface ComputeEnvironmentAccessOptions {
  addresses?: string[]
  // One entry per group: { "<chainId>": [access-list contract addresses] }. null = not configured.
  accessLists?: Array<Record<string, string[]>> | null
}

export interface ComputeEnvironmentFreeOptions {
  // only if a compute env exposes free jobs
  access?: ComputeEnvironmentAccessOptions
  storageExpiry?: number
  maxJobDuration?: number
  maxJobs?: number // maximum number of simultaneous free jobs
  resources?: ComputeResource[]
}
// Per-environment capability flags. computeJobs and services default to true node-side;
// only an explicit false disables them. `services` gates Service-on-Demand.
export interface ComputeEnvFeatures {
  computeJobs?: boolean // false → COMPUTE_START + FREE_COMPUTE_START rejected
  services?: boolean // false → SERVICE_START rejected; env not service-eligible
  secureTls?: boolean // true → service ports can be served over HTTPS; absent → unsupported
  // Whether Service-on-Demand containers in this env get a persistent per-service cache volume
  // (mounted at /tmp/cache_bucket, surviving restarts). Enabled unless set to false: an explicit
  // false opts the env out; true/absent → enabled. Operator-only (node config); not a per-request
  // toggle — a client reads it, and clears an existing cache via `wipeCache` on serviceRestart.
  serviceCache?: boolean
}

// Daemon-level Service-on-Demand port discovery, surfaced on every environment that belongs to
// the same Docker engine. Ports are a property of the HOST the Docker socket runs on, not of a
// single environment, so every env on one daemon carries an IDENTICAL copy of this block (the
// `usedHostPorts` union spans the whole daemon). A client uses it to pick a free host port to
// PIN on serviceStart / serviceRestart (see `ServicePortRequest`): choose any value inside
// `hostPortRange` that is not in `usedHostPorts`. It is a best-effort snapshot — a port can be
// claimed between this read and the start — so the authoritative, charge-safe guarantee stays
// the node's start-handler reservation. Absent on older nodes and on daemons without a
// Service-on-Demand config. Mirrors ocean-node's ComputeEnvironmentServiceOnDemand.
export interface ComputeEnvironmentServiceOnDemand {
  nodeHost: string // host/IP clients use to reach forwarded service ports
  hostPortRange: [number, number] // inclusive [start, end] a pinned host port must fall within
  usedHostPorts: number[] // host ports in range already reserved or bound, daemon-wide, ascending
  maxPortsPerService: number // max ports a single serviceStart / serviceRestart may declare
}

export interface ComputeEnvironment {
  id: string
  description?: string
  consumerAddress: string
  access?: ComputeEnvironmentAccessOptions
  features?: ComputeEnvFeatures
  storageExpiry?: number // amount of seconds for storage
  minJobDuration?: number // min billable seconds for a paid job
  maxJobDuration?: number // max duration in seconds for a paid job
  minServiceDuration?: number // min duration in seconds for a paid Service-on-Demand
  maxServiceDuration?: number // max duration in seconds for a paid Service-on-Demand
  maxJobs?: number // maximum number of simultaneous paid jobs
  runningJobs: number // amount of running jobs (paid jobs)
  runningfreeJobs?: number // amount of running jobs (free jobs)
  queuedJobs?: number
  queuedFreeJobs?: number
  queMaxWaitTime?: number
  queMaxWaitTimeFree?: number
  runMaxWaitTime?: number
  runMaxWaitTimeFree?: number
  fees: ComputeEnvFeesStructure
  resources?: ComputeResource[]
  free?: ComputeEnvironmentFreeOptions
  platform?: RunningPlatform
  // Daemon-level service port discovery (range + in-use host ports), stamped identically on
  // every env of the daemon by the node at getComputeEnvironments() time. Absent when the daemon
  // has no Service-on-Demand config. See ComputeEnvironmentServiceOnDemand.
  serviceOnDemand?: ComputeEnvironmentServiceOnDemand
}

export interface ComputeResult {
  filename: string
  filesize: number
  type: ComputeResultType
  index?: number
}

export type ComputeJobMetadata = {
  [key: string]: string | number | boolean
}

// GPU backend a device's metrics were sampled with. Only 'nvidia' (NVML) is emitted
// today; 'amd' / 'intel' are reserved for when those backends exist.
export type GpuVendor = 'nvidia' | 'amd' | 'intel'

// Per-GPU runtime metrics. One entry per GPU resource the job/service holds. Only NVIDIA
// is emitted today; `null` (not `0`) means the backend could not read that metric.
export interface GpuMetricsSnapshot {
  resourceId: string
  vendor: GpuVendor
  utilizationPercent: number | null
  memoryUsedBytes: number | null
  memoryTotalBytes: number | null
  temperatureC?: number
  powerWatts?: number
  shared?: boolean // true → device-level number, may include other jobs' load
}

// Best-effort Docker/NVML runtime metrics snapshot for a compute job or service container,
// as returned by COMPUTE_GET_STATUS / SERVICE_GET_STATUS when `includeMetrics` resolves to
// true. Sampled on a fixed cadence (node-side `C2D_METRICS_INTERVAL_SECONDS`), so values can
// be slightly stale — see `collectedAt`. Owner-only; never present on unauthenticated or
// listing responses.
export interface ContainerMetricsSnapshot {
  collectedAt: string // ISO timestamp of the sample
  containerState: {
    status: string // 'running' | 'exited' | ...
    startedAt?: string
    finishedAt?: string
    exitCode?: number
    oomKilled: boolean
    error?: string
    restartCount: number
    health?: string // Docker HEALTHCHECK status, when the image defines one (services)
  }
  cpu: {
    usagePercent: number // % of one host CPU-second per wall-second; can exceed 100
    allocated: number // cores requested (0 when unconstrained)
    usagePercentOfAllocated: number // usagePercent / allocated (0 when allocated is 0)
    cumulativeSeconds: number // total CPU-seconds consumed since start
    throttledPeriods: number // CFS quota throttling events
    throttledSeconds: number
  }
  memory: {
    usageBytes: number
    limitBytes: number
    usagePercent: number
    peakUsageBytes: number // max usageBytes observed across samples
  }
  disk: {
    usedBytes: number
    quotaBytes?: number // present only for jobs with a 'disk' resource
    usagePercent?: number // present only when quotaBytes is known
  }
  network?: { rxBytes: number; txBytes: number } // absent when NetworkMode 'none'
  blockIO: { readBytes: number; writeBytes: number }
  pids: { current: number; limit: number }
  gpu?: GpuMetricsSnapshot[]
}

export interface ComputeJob {
  owner: string
  did?: string
  jobId: string
  dateCreated: string
  dateFinished: string
  status: number
  statusText: string
  results: ComputeResult[]
  inputDID?: string[]
  algoDID?: string
  agreementId?: string
  expireTimestamp: number
  metadata?: ComputeJobMetadata
  // User-declared persistent-storage bucket mounts the job was started with (ocean-node #1679),
  // each bind-mounted at /data/persistentStorage/<bucketId>/.
  buckets?: BucketMount[]
  terminationDetails?: {
    exitCode?: number
    OOMKilled?: boolean
  }
}

export interface ComputeJobPayment {
  chainId: number
  token: string
  lockTx: string | null
  claimTx: string | null
  cancelTx: string | null
  cost: number
}

export interface NodeComputeJob extends ComputeJob {
  environment?: string
  stopRequested?: boolean
  resources?: ComputeResourceRequest[]
  isFree?: boolean
  algoStartTimestamp?: string
  algoStopTimestamp?: string
  payment?: ComputeJobPayment
  algoDuration?: number
  queueMaxWaitTime?: number
  jobIdHash?: string
  maxJobDuration?: number
  // Best-effort Docker/NVML runtime metrics, present only when computeStatus() was called
  // with includeMetrics resolving to true for the authenticated job owner.
  runtimeMetrics?: ContainerMetricsSnapshot
}

export interface ComputeOutputEncryption {
  encryptMethod: EncryptMethod.AES // in future we will support more ciphers
  key: string // AES symetric key
}

export interface ComputeOutput {
  remoteStorage?: StorageObject
  encryption?: ComputeOutputEncryption
}

export interface ComputeAsset {
  fileObject?: StorageObject // C2D v2
  documentId: string
  serviceId: string
  transferTxId?: string
  userdata?: { [key: string]: any }
}

export interface ExtendedMetadataAlgorithm extends MetadataAlgorithm {
  container: {
    // retain existing properties
    entrypoint: string
    image: string
    tag: string
    checksum: string
    dockerfile?: string // optional
    additionalDockerFiles?: { [key: string]: any }
    consumerParameters?: ConsumerParameter[]
  }
}

export interface ComputeAlgorithm {
  fileObject?: StorageObject // C2D v2
  documentId?: string
  serviceId?: string
  meta?: ExtendedMetadataAlgorithm
  transferTxId?: string
  algocustomdata?: { [key: string]: any }
  userdata?: { [key: string]: any }
  envs?: { [key: string]: string }
}

export interface ComputePayment {
  chainId: number
  token: string
  maxJobDuration: number
}

export interface ValidationResponse {
  isValid: boolean
  message: string
}

export interface dockerRegistryAuth {
  username?: string
  password?: string
  auth?: string
}

export type ComputeResultStream = AsyncIterable<Uint8Array>

/**
 * One resource dimension of a compute-provider search, e.g. `{ resource: 'cpu', value: 4 }`.
 * `resource` is deliberately an open string here too, matching the underlying capability
 * format — a caller can ask for a resource type this package has no built-in knowledge of
 * (`'fpga'`, `'pcie'`, anything a compute engine reports) and still get a well-typed request.
 */
export interface ComputeSearchDimension {
  resource: string
  value: number
}

/**
 * A typed request to `BaseProvider.findComputeProviders`. Built entirely from ordinary typed
 * values — never a hand-built JSON string, never a content id.
 */
export interface FindComputeProvidersRequest {
  free: boolean
  /** One entry per resource dimension. The result is the intersection of all of them. */
  resources: ComputeSearchDimension[]
  /**
   * Optional per-resource qualifier (e.g. `{ gpu: 'A100' }`) applied only at the verification
   * step, against a candidate's real compute environments. Never hashed and never part of a
   * lookup string — nothing that discriminates within a resource is.
   */
  models?: Record<string, string>
  signal?: AbortSignal
}

/**
 * A compute provider that announced a matching bucket for every requested dimension *and*
 * whose real compute environments (fetched during verification) actually satisfy the request.
 * `node` is directly usable as the `node` argument to other typed calls on this SDK's provider
 * client (e.g. `getComputeEnvironments`, `initializeCompute`).
 */
export interface ComputeProviderMatch {
  node: NodeP2P
  environments: ComputeEnvironment[]
}

/**
 * The outcome of one requested dimension's provider lookup, before verification and before it
 * is intersected with any other requested dimension. Carried on the result specifically so an
 * empty search is never a mystery — a caller can see exactly which dimension(s) had nothing,
 * instead of a single opaque empty list.
 */
export interface ComputeSearchDimensionResult {
  resource: string
  /** The value as requested, before bucketing. */
  value: number
  /** The bucket this dimension's lookup actually used. */
  bucket: number
  /** Provider ids that announced this bucket, before verification or intersection with other dimensions. */
  providerIds: string[]
  /** Set when this dimension's lookup ended early. `providerIds` is still real, just possibly incomplete. */
  partial?: true
  /** Present alongside `partial`, describing why the lookup ended early. */
  error?: string
}

/**
 * Result of `BaseProvider.findComputeProviders`. Always a typed value, even when nothing
 * matched — "nothing found" is a normal outcome here, never a thrown error.
 */
export interface FindComputeProvidersResult {
  /** Providers that satisfy every requested dimension, verified against their real environments. */
  providers: ComputeProviderMatch[]
  /** One entry per requested dimension, in request order. */
  dimensions: ComputeSearchDimensionResult[]
}
