import {
  ComputeJobMetadata,
  ComputeResourceRequest,
  ContainerMetricsSnapshot
} from './Compute.js'
import { BucketMount } from './File.js'

// Service-on-Demand client types. Mirror of ocean-node
// `src/@types/C2D/ServiceOnDemand.ts` (the API surface a client interacts with).

// ── Resource requirements (templates) ─────────────────────────────────

/** One way to book the recommended VRAM: `gpuCount` identical GPUs of one group, one host. */
export interface GpuLayout {
  gpuCount: number // integer >= 1; layouts ascending by gpuCount
  // Decimal GB each card needs, headroom included. Required when gpuCount > 1, forbidden for
  // one GPU (that card must hold `recommended`).
  vramPerGpu?: number
}

// A template's `recommendedResources` entry. No `min`: CPU/RAM/disk are booked best effort,
// the GPU as one of its layouts. Plan with utils/ServiceResources.
export type TemplateResourceRequirement =
  | { id: 'cpu'; recommended: number; unit: 'cores'; description?: string } // >= 0
  | { id: 'ram' | 'disk'; recommended: number; unit: 'GB'; description?: string } // >= 0
  | {
      kind: 'discrete'
      type: 'gpu'
      recommended: number // > 0; total VRAM, decimal GB (normally the smallest layout total)
      unit: 'GB'
      gpuCountEnv?: string // userConfigurableEnvVars key that forces the GPU width
      layouts: GpuLayout[] // non-empty
      description?: string // prose, never parsed
    }

/**
 * Authoring-time GPU sizing rule (`<flow>/sizing.json` in the templates repo), never sent to
 * the node. deriveGpuLayouts() turns it into a template's `recommended` + `layouts`; the
 * formula is at gpuFloorGb(). The templates repo shares the formula's test vectors
 * (test/unit/fixtures/gpu-sizing-vectors.json).
 */
export interface GpuSizingProfile {
  version: 1
  engine: string // informational: 'vllm', 'comfyui', 'placement', …
  widths: number[] // GPU counts the engine accepts: ascending ints 1..64, at most 8
  shardableGiB: number // splits 1/n across GPUs (weights, sharded state); >= 0
  replicatedGiB: number // on every GPU whatever n (runtime, graphs, replicated KV); >= 0
  memUtil: number | Record<string, number> // engine budget in (0,1), or one per width ("8")
  outsideGiB?: number // must fit outside the engine budget on each card; default 0
  driverReserveGiB?: number // nvidia-smi total minus torch-visible memory; default 0.5
  // Per-width floor replacing the formula, keyed by width ("4"), with its provenance.
  overrides?: Record<
    string,
    { vramPerGpu: number; source: 'measured' | 'policy' | 'estimate'; note: string }
  >
}

export interface UserConfigurableEnvVar {
  key: string // env var name, supplied via userData
  validation?: string // optional regex; validated by the node at SERVICE_START time
  sensitive?: boolean // advisory hint for clients/UI (e.g. mask on input)
  required?: boolean // advisory: the app cannot do its job without it; not enforced node-side
}

// ── Service template workflow ─────────────────────────────────────────
// A workflow graph that can be selected when starting a service.
export interface ServiceTemplateWorkflow {
  id: string // [A-Za-z0-9_.-]+ — also the ?template= value the app UI deep-links to
  name: string
  description?: string
  graph?: unknown // the workflow JSON, inlined by the node
}

// How an entry presents itself; absent means 'service'. 'bundle' and 'curated' are variants
// built on a parent `service` template.
export type ServiceTemplateKind = 'service' | 'bundle' | 'curated'

// Closed set, so catalogue buckets stay consistent across nodes.
export type ServiceTemplateCategory =
  'image' | 'video' | 'llm' | 'serving' | 'notebook' | 'embeddings' | 'app' | 'other'

// One thing a bundle pre-downloads. Display metadata only.
export interface TemplateIncludedItem {
  name: string
  kind: 'model' | 'workflow' | 'customnode' | 'other'
  sizeGb?: number
  repoId?: string // Hugging Face repo id
  url?: string
}

// ── Public / sanitized template ───────────────────────────────────────
// Returned by SERVICE_GET_TEMPLATES. `envVars` values are stripped (keys only).
// Choosing a matching compute environment is the client's responsibility — see
// getComputeEnvironments() and the per-env `features.services` flag.
export interface ServiceTemplatePublic {
  id: string // [a-z0-9][a-z0-9_-]{0,63}
  name?: string
  description?: string
  // Catalogue metadata: advisory, never affects how the container runs.
  kind?: ServiceTemplateKind // default 'service'
  service?: string // bundle/curated only: id of the parent service template
  outcome?: string // bundle/curated only: the one concrete thing this gets done
  category?: ServiceTemplateCategory
  includes?: TemplateIncludedItem[] // bundles only
  unlisted?: boolean // left out of catalogue listings, still reachable by id
  order?: number // catalogue position, lowest first
  image: string // base image name
  tag?: string // mutually exclusive with checksum/dockerfile
  checksum?: string // digest: "sha256:<64 hex>"
  dockerfile?: string // inline Dockerfile content
  additionalDockerFiles?: Record<string, string> // filename → content; only with dockerfile
  exposedPorts: number[]
  envVarKeys?: string[] // keys of the operator-set env vars only, never values
  userConfigurableEnvVars?: UserConfigurableEnvVar[]
  command?: string[] // Docker CMD override; ${KEY} expanded from userData
  entrypoint?: string[] // Docker ENTRYPOINT override
  recommendedResources?: TemplateResourceRequirement[]
  workflows?: ServiceTemplateWorkflow[]
}

// ── Runtime service job ────────────────────────────────────────────────

export interface ServiceJobEndpoint {
  containerPort: number
  hostPort: number
  url: string // e.g. "http://<nodeHost>:31042"
  tls?: boolean // served over HTTPS
}

export enum ServiceStatusNumber {
  Starting = 10, // DB record created by the start handler; awaits background processing
  PullImage = 11, // pulling pre-built image from registry
  PullImageFailed = 12,
  BuildImage = 13, // building from Dockerfile
  BuildImageFailed = 14,
  VulnerableImage = 15, // image scan found critical vulnerabilities
  Locking = 20, // escrow createLock in progress (funds locked, not yet claimed)
  Claiming = 30, // payment phase: claimLock on success, or cancelLock if the image step failed
  Running = 40,
  Restarting = 45, // SERVICE_RESTART accepted; teardown + re-pull/build + new container in progress
  Stopping = 50,
  Stopped = 70,
  Expired = 75,
  Error = 99
}

// Payment record attached to a service job (start payment + each extend).
export interface ServiceJobPayment {
  chainId?: number
  token?: string
  lockTx?: string
  claimTx?: string
  cost?: string | number
  [key: string]: any
}

// One zip of a service's /data/outputs, taken right before a container of the service was
// removed (stop, expiry, restart, or crash recovery). Only services started without an
// outputBucketId get these. Download one with serviceGetResult(..., index), until the node
// deletes it once the environment's storageExpiry has elapsed after expiresAt.
export interface ServiceOutputArchive {
  index: number
  filename: string // e.g. outputs-0.zip
  filesize: number // bytes
  createdAt: number // Unix ms timestamp
  containerId: string // the container it was taken from
}

// Saved stdout/stderr of one removed service container. Docker deletes a container's logs
// with the container, so the node (ocean-node #1614) saves them at teardown and serves them
// through SERVICE_GET_STREAMABLE_LOGS after a stop/expiry, until expiresAt + storageExpiry.
export interface ServiceLogArchive {
  index: number
  filename: string // e.g. logs-0.log
  filesize: number // bytes
  createdAt: number // Unix ms timestamp
  containerId: string // the container it was taken from
  droppedBytes?: number // older output dropped past the node's tail limit; a lower bound
  cutShort?: boolean // read timed out before the log ended; newest output may be missing
}

// Whether a service can serve requests, as opposed to merely having a running container.
export type ServiceReadinessState =
  | 'waiting' // not answering as expected yet — the normal warm-up window
  | 'ready' // answered the node's readiness request
  | 'failing' // it was ready and stopped answering
  | 'unknown' // answered only with an auth challenge, which says nothing about the workload behind it

export interface ServiceReadiness {
  state: ServiceReadinessState
  engine: string // which probe profile decided this ('vllm', 'llamacpp', 'comfyui', 'generic')
  readySince?: number // Unix ms of the first successful check of the current container
  lastCheckedAt?: number // Unix ms; owner-only: stripped from SERVICE_LIST
  consecutiveFailures?: number // owner-only: stripped from SERVICE_LIST
  httpStatus?: number // last response status; owner-only: stripped from SERVICE_LIST
  lastError?: string // owner-only: stripped from SERVICE_LIST
  probedUrl?: string // owner-only: stripped from SERVICE_LIST
}

// Byte progress of the image pull, aggregated from the Docker daemon's per-layer counts.
export interface ServiceImagePullProgress {
  phase: 'downloading' | 'extracting' | 'complete'
  downloadedBytes: number
  totalBytes: number
  percent: number
  layersTotal: number
  layersDone: number
  updatedAt: number // Unix ms
}

// How much of its model a service has downloaded at startup.
export interface ServiceModelDownload {
  modelId?: string // the repo being fetched, when it is a Hub id; stripped from SERVICE_LIST
  downloadedBytes: number
  totalBytes?: number
  percent?: number
  filesComplete: number
  filesInFlight: number
  filesTotal?: number // when the service lists its downloads up front
  updatedAt: number // Unix ms
}

// As returned by the node (userData is always stripped from responses).
export interface ServiceJob {
  serviceId: string // unique id for a running service — distinct from a compute jobId
  clusterHash: string
  environment: string // envId the service runs on
  owner: string // consumerAddress
  image: string
  tag?: string
  checksum?: string
  dockerfile?: string
  additionalDockerFiles?: Record<string, string>
  dockerCmd?: string[]
  dockerEntrypoint?: string[]
  containerImage: string // resolved final reference used by Docker
  containerId: string
  networkId: string // per-service Docker network id
  status: ServiceStatusNumber
  statusText: string
  dateCreated: string // ISO timestamp
  updatedAt?: number // Unix ms; bumped on every status change (SERVICE_LIST updatedSince cursor)
  expiresAt: number // Unix ms timestamp
  duration: number // requested seconds
  exposedPorts: number[]
  // Pinned host ports the caller requested, keyed by containerPort (string). Only pinned
  // entries appear; auto-allocated ports are absent. Resolved host ports live in `endpoints`.
  requestedHostPorts?: Record<string, number>
  endpoints: ServiceJobEndpoint[]
  resources: any[] // ComputeResourceRequestWithPrice[] on the node
  payment: ServiceJobPayment // initial start payment
  extendPayments?: ServiceJobPayment[] // one entry per successful SERVICE_EXTEND
  // Best-effort Docker/NVML runtime metrics sampled while the service container runs.
  // Present only when getServiceStatus() resolved includeMetrics to true; never present
  // on SERVICE_LIST (see ServiceJobListed).
  runtimeMetrics?: ContainerMetricsSnapshot
  // Optional owner-supplied label bag set at serviceStart/serviceRestart (≤1 KB, enforced
  // by the node). Returned on both SERVICE_GET_STATUS (getServiceStatus) and the node-wide
  // SERVICE_LIST (see ocean-node #1464 — previously stripped from the listing, now kept so
  // any consumer can read a service's labels).
  metadata?: ComputeJobMetadata
  // Persistent-storage bucket bind-mounted at /data/outputs, when the service was started with one.
  outputBucketId?: string
  // User-declared persistent-storage bucket mounts the service was started with (ocean-node #1679),
  // each bind-mounted at /data/persistentStorage/<bucketId>/. Immutable across SERVICE_RESTART.
  buckets?: BucketMount[]
  // Archives of /data/outputs, one per removed container — only for services without an
  // outputBucketId (their results are in the bucket). Owner-scoped: SERVICE_LIST strips them.
  outputArchives?: ServiceOutputArchive[]
  secureTls?: number[] // container ports served over HTTPS
  // Saved container logs, one per removed container. Kept even when the service has an
  // outputBucketId (the bucket holds only /data/outputs). Owner-scoped: SERVICE_LIST strips them.
  logArchives?: ServiceLogArchive[]
  // Whether the workload answers yet. `Running` only means the container started; a model
  // server can take minutes more. Absent when the node has nothing to probe (no exposed
  // port) or predates readiness reporting.
  readiness?: ServiceReadiness
  imagePull?: ServiceImagePullProgress
  modelDownload?: ServiceModelDownload
}

// Returned by SERVICE_LIST, which is authenticated but NOT owner-scoped (any consumer
// identity sees every owner's services). On top of the always-stripped userData, the
// node removes everything that reveals HOW a service is configured — CMD/ENTRYPOINT
// overrides and any inline Dockerfile. Identity, status, resources, endpoints, payment
// info and the owner-supplied metadata labels are kept (metadata is listed as of
// ocean-node #1464); use the owner-scoped SERVICE_GET_STATUS for the full view.
export type ServiceJobListed = Omit<
  ServiceJob,
  | 'dockerCmd'
  | 'dockerEntrypoint'
  | 'dockerfile'
  | 'additionalDockerFiles'
  | 'runtimeMetrics'
  | 'outputArchives'
  | 'logArchives'
>

// Filters for SERVICE_LIST (getServices). With no filters the node returns only the
// services currently holding a resource reservation — exactly what the engines count
// against the shared pools: Running/Restarting/Stopping, the mid-start pipeline states,
// paid Error (container died, restartable), and explicitly Stopped within the paid
// window. Expired and never-paid jobs hold nothing and are not listed by default.
export interface ServiceListFilters {
  // filter to ONE specific status (any ServiceStatusNumber, incl. Expired); takes
  // precedence over includeAllStatuses
  status?: ServiceStatusNumber
  // return services in EVERY status instead of only the resource-holding set
  includeAllStatuses?: boolean
  // only services created at/after this moment: ISO date string, or a Unix timestamp
  // (seconds or milliseconds) as a string
  fromTimestamp?: string
  // only services updated (created OR any status change) at/after this moment, same
  // formats as fromTimestamp; returns every status. The incremental-sync cursor.
  updatedSince?: string
}

// ── Request shapes ─────────────────────────────────────────────────────

export interface ServicePayment {
  chainId: number
  token: string
}

// A plain key→value map of container env vars. The client always ECIES-encrypts it
// to the node's public key before sending — callers never pass pre-encrypted data,
// so a plaintext secret can never be forwarded unencrypted.
export type ServiceUserData = Record<string, unknown>

// A port the service exposes. `hostPort` omitted ⇒ the node auto-allocates a host port from
// its hostPortRange (legacy behaviour). `hostPort` set ⇒ pin that specific host port; the node
// rejects the command if it is outside hostPortRange or not free. Mirrors ocean-node's
// ServicePortRequest.
export interface ServicePortRequest {
  containerPort: number // 1..65535
  hostPort?: number // 1..65535; omitted = auto-allocate
}

// The container specification shared by serviceStart and serviceRestart. Every field is
// optional here; the consuming type decides which are required (serviceStart re-declares
// `image` as mandatory). `userData` is always ECIES-encrypted to the node before sending.
export interface ServiceContainerSpec {
  image?: string // base image name (or build label when dockerfile is set)
  tag?: string // pull by name:tag
  checksum?: string // pull by digest: "sha256:<64 hex>"
  dockerfile?: string // build from inline Dockerfile; requires allowImageBuild on the env
  additionalDockerFiles?: Record<string, string>
  userData?: ServiceUserData
  dockerCmd?: string[] // exec-form CMD override (no shell)
  dockerEntrypoint?: string[]
  // Optional owner-supplied label bag (scalar values only, ≤1 KB — the node enforces the
  // cap and 400s if oversized). Unlike userData it is NOT encrypted. On serviceRestart it
  // replaces the stored metadata when supplied and does NOT force RESPEC mode.
  metadata?: ComputeJobMetadata
  // [] turns TLS off. Omitted on restart keeps the stored list, unless the node's config
  // no longer allows TLS: then the service restarts without TLS
  secureTls?: number[]
  // Exposed ports, optionally with a PINNED host port per entry (`hostPort` omitted =
  // auto-allocate). Independent of the RESPEC rule, like `metadata`. On serviceStart `ports`
  // supersedes the legacy `exposedPorts` when both are sent; on serviceRestart the node reads
  // ONLY `ports` (never `exposedPorts`) and an omitted `ports` keeps the service's current ports.
  // Must be NON-EMPTY or omitted: the node rejects an empty array with a 400
  // (`"ports" must be a non-empty array`). Unlike `userData`/`dockerCmd`, `[]` is NOT a valid
  // "replace with none" value here.
  ports?: ServicePortRequest[]
}

// Optional container-spec overrides for serviceRestart. The node treats the restart
// atomically ("all-or-nothing"): providing ANY of image/tag/checksum/dockerfile/
// additionalDockerFiles switches it into RESPEC mode — the container is rebuilt entirely
// from these values (`image` becomes mandatory, and exactly one of tag/checksum/dockerfile
// applies) instead of being bounced on the stored spec (REUSE mode). Passing none of them
// reuses the stored container spec unchanged. `userData`/`dockerCmd`/`dockerEntrypoint`
// keep their replace-when-supplied semantics: an omitted value reuses the stored one, an
// explicit value (including `[]`) REPLACES it.
export type ServiceRestartParams = ServiceContainerSpec & {
  // Delete the service's cache volume before the container is re-created, so the restart
  // comes up with a fresh (empty) cache. Independent of REUSE/RESPEC (like `ports`/`metadata`
  // — it does NOT force a rebuild); omitted keeps the current cache. The wipe is irreversible
  // and the node applies it asynchronously. Note: after a `DiskQuotaExceeded` stop the node
  // wipes the cache on restart automatically, regardless of this flag.
  wipeCache?: boolean
}

export interface ServiceStartParams extends ServiceContainerSpec {
  environment: string // required: the envId to run the service on
  image: string // required for start (base image name, or build label when dockerfile is set)
  exposedPorts?: number[]
  resources?: ComputeResourceRequest[]
  duration: number // seconds; must fall within the env's minServiceDuration..maxServiceDuration (node enforces)
  payment: ServicePayment
  outputBucketId?: string // persistent-storage bucket bind-mounted at /data/outputs
  // User-declared whole persistent-storage bucket mounts (ocean-node #1679), each bind-mounted
  // (ro by default) at /data/persistentStorage/<bucketId>/. Set once at SERVICE_START and
  // immutable thereafter (SERVICE_RESTART carries them over unchanged).
  buckets?: BucketMount[]
  // Optional consumer-selected subsidy provider contract addresses (EIP-55). Forwarded to
  // the node, which resolves them tri-state (see ocean-node #1485): omitting the field uses
  // the node's configured providers, an empty array means no subsidy provider, and a
  // populated array uses only these — subject to the node's SUBSIDY_PROVIDER_FILTER policy.
  subsidyProviders?: string[]
}
