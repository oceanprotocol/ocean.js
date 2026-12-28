import { isAddress } from 'ethers'
import { peerIdFromString } from '@libp2p/peer-id'
import { multiaddr } from '@multiformats/multiaddr'
import {
  StorageObject,
  BucketMount,
  FileInfo,
  ComputeJob,
  ComputeOutput,
  ComputeAlgorithm,
  ComputeAsset,
  ComputeEnvironment,
  ComputeResource,
  ComputeResultStream,
  FindComputeProvidersRequest,
  FindComputeProvidersResult,
  ComputeProviderMatch,
  ComputeSearchDimensionResult,
  FindIndexingProvidersRequest,
  FindIndexingProvidersResult,
  IndexingProviderMatch,
  FindStorageProvidersRequest,
  FindStorageProvidersResult,
  StorageProviderMatch,
  ProviderInitialize,
  ProviderComputeInitializeResults,
  UserCustomParameters,
  ComputeResourceRequest,
  ComputeJobMetadata,
  PolicyServerInitializeCommand,
  PolicyServerPassthroughCommand,
  dockerRegistryAuth,
  DownloadResponse,
  NodeStatus,
  NodeComputeJob,
  NodeMetricsSnapshot,
  NodeMetricsHistoryResult,
  NodeLogEntry,
  NodeAdminJobStatus,
  IndexingThreadAction,
  CollectFeesParams,
  CollectFeesResult,
  PersistentStorageBucket,
  PersistentStorageCreateBucketRequest,
  PersistentStorageCreateBucketResponse,
  PersistentStorageDeleteFileResponse,
  PersistentStorageFileEntry,
  PersistentStorageObject,
  PersistentStoragePacksResponse,
  PersistentStoragePackSelection,
  StoragePackOffer,
  PersistentStoragePaymentQuote,
  PersistentStorageUpdateBucketRequest,
  PersistentStorageUpdateBucketResponse,
  ServiceJob,
  ServiceJobListed,
  ServiceListFilters,
  ServiceRestartParams,
  ServiceTemplatePublic,
  ServiceStartParams,
  ServicePayment,
  OceanNode,
  NodeP2P,
  CompleteSignature,
  SignerOrAuthTokenOrSignatureOrSignatureFunction,
  SignerOrSignatureFunction,
  SignatureFunction,
  AuthTokenOptions,
  AuthTokenPolicy,
  EscrowEventRecord,
  EscrowEventsFilter,
  SearchQuery,
  QueryItem,
  QueryResult,
  AccessListRecord,
  AccessListsQuery,
  AssetsQuery,
  ChainStats,
  EscrowEventsQuery,
  OrderRecord,
  OrdersQuery,
  OwnerStats,
  OwnersQuery,
  StatsQuery,
  TagStats,
  TagsQuery,
  SubsidyEventRecord,
  SubsidyEventsFilter,
  SubsidyProviderRecord,
  SubsidyProvidersFilter
} from '../../@types/index.js'
import {
  DDOManager,
  type Asset,
  type DDO,
  type ValidateMetadata
} from '@oceanprotocol/ddo-js'
import { sleep } from '../../utils/General.js'
import fetch from 'cross-fetch'
import { LoggerInstance } from '../../utils/Logger.js'
import { decodeJwt } from '../../utils/Jwt.js'
import { signRequest } from '../../utils/SignatureUtils.js'
import { HttpProvider } from './HttpProvider.js'
import {
  getSharedP2pProvider,
  type P2pProvider,
  type P2PConfig,
  type P2PRequestBodyStream,
  type P2pProviderRecord
} from './P2pProvider.js'
import { c2dBucketFor, c2dCapabilityContent } from '../../utils/C2dCapability.js'
import { indexingCapabilityContent } from '../../utils/IndexingCapability.js'
import {
  storageBucketFor,
  storageCapabilityContent,
  STORAGE_FREE_MARKER
} from '../../utils/StorageCapability.js'

export {
  OCEAN_P2P_PROTOCOL,
  type P2PConfig,
  type P2pProviderRecord,
  type Multiaddr,
  // A P2P failure now carries what kind of failure it is, so a caller can branch on
  // the type instead of matching the message text. Re-exported because the type is
  // only useful to someone who can name it.
  P2pError,
  type P2pErrorType,
  classifyP2pError,
  isRetryableP2pError
} from './P2pProvider.js'

/** The request message the node reconstructs and verifies: `address + nonce + command + peerId`.
 *  Single source of truth so the Signer and SignatureFunction branches can never drift apart. */
function buildRequestMessage(
  address: string,
  nonce: string,
  command: string,
  issuerPeerId: string
): string {
  return String(address) + String(nonce) + String(command) + String(issuerPeerId)
}

/** A SignatureFunction carries its own `address` (unlike a Signer, where it derives from the key).
 *  Reject a malformed one with a clear client-side error rather than letting the node reject an
 *  ill-formed request later. The node remains the sole authority on whether the SIGNATURE is valid
 *  for this address — this only checks the address is well-formed. */
function requireSignatureFunctionAddress(fn: SignatureFunction): string {
  if (!isAddress(fn.address)) {
    throw new Error(`SignatureFunction.address is not a valid address: "${fn.address}"`)
  }
  return fn.address
}

export async function getConsumerAddress(
  signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction
): Promise<string> {
  if (isAgentSignature(signerOrAuthToken)) return signerOrAuthToken.consumerAddress
  if (isSignatureFunction(signerOrAuthToken)) {
    return requireSignatureFunctionAddress(signerOrAuthToken)
  }
  if (typeof signerOrAuthToken === 'string') return decodeJwt(signerOrAuthToken).address

  return signerOrAuthToken.getAddress()
}

/** Mutating admin commands are signature-only on the node: an auth token can never authorize one.
 *  (The read-only FETCH_CONFIG / GET_LOGS accept a scoped token and must NOT call this.)
 *  A Signer or a SignatureFunction (incl. a smart account) are both valid admin credentials. */
export function assertAdminSigner(
  signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
  command: string
): void {
  if (typeof signerOrAuthToken === 'string') {
    throw new Error(
      `Admin command "${command}" requires a signer: auth tokens are not accepted`
    )
  }
}

/**
 * Signs the standard `address + nonce + command + issuerPeerId` request message.
 *
 * - `string` (JWT): returns `null` — the token authenticates via the Authorization header.
 * - `CompleteSignature`: the precomputed signature, passed through unchanged.
 * - `SignatureFunction`: the caller's callback signs the RAW message (it owns its own hashing,
 *   so an ERC-1271 smart account signs raw while an EOA callback keccak-pre-hashes).
 * - `Signer`: signed via {@link signRequest} (keccak256 pre-hash, then personal_sign).
 *
 * `knownAddress`, when passed, is the consumer address the caller already resolved for this request
 * (via {@link getConsumerAddress}) and is used to build the signed message instead of re-reading it
 * here. Callers that fetch a nonce between resolving the address and signing MUST pass it, so a
 * caller mutating `SignatureFunction.address` mid-flight cannot make the signed address diverge from
 * the address submitted in the body. For an unchanged credential it equals the re-derived value, so
 * the signed bytes are identical to before.
 */
export async function getSignature(
  signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
  nonce: string,
  command: string,
  issuerPeerId: string = '',
  knownAddress?: string
): Promise<string | null> {
  if (typeof signerOrAuthToken === 'string') {
    return null
  }
  if (isAgentSignature(signerOrAuthToken)) {
    return signerOrAuthToken.signature
  }
  if (isSignatureFunction(signerOrAuthToken)) {
    const address = knownAddress ?? requireSignatureFunctionAddress(signerOrAuthToken)
    const message = buildRequestMessage(address, nonce, command, issuerPeerId)
    const signature = await signerOrAuthToken.signMessage(message)
    // Fail fast on a misbehaving callback rather than returning an empty signature the node
    // rejects with an opaque error. signAuthTokenMessage enforces the same for auth-token signing.
    if (!signature) {
      throw new Error('SignatureFunction.signMessage returned an empty signature')
    }
    return signature
  }
  const message = buildRequestMessage(
    knownAddress ?? String(await signerOrAuthToken.getAddress()),
    nonce,
    command,
    issuerPeerId
  )
  return signRequest(signerOrAuthToken, message)
}

export function getAuthorization(
  signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction
): string | undefined {
  return typeof signerOrAuthToken === 'string' ? signerOrAuthToken : undefined
}

export function isAgentSignature(v: unknown): v is CompleteSignature {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as any).consumerAddress === 'string' &&
    typeof (v as any).nonce === 'string' &&
    typeof (v as any).signature === 'string'
  )
}

// Normalize the `updatePersistentStorageBucket` argument. The method historically took a bare
// `label: string | null`; it now takes an update object. Accept both so a caller written against the
// old signature (a string, or `null` to clear the label) keeps working instead of silently sending an
// empty patch (reading `.label` off a string is `undefined`) or throwing (`null.label`).
export function normalizeBucketUpdate(
  update: PersistentStorageUpdateBucketRequest | string | null
): PersistentStorageUpdateBucketRequest {
  if (update && typeof update === 'object') return update
  return { label: update as string | null }
}

/**
 * Type guard for {@link SignatureFunction}. Ordered BEFORE any `Signer` branch by callers.
 *
 * An ethers v6 `Signer` (Wallet / JsonRpcSigner) ALSO has a string `address` and a `signMessage`
 * method, so those two fields alone can't tell the shapes apart. The distinguishing feature is
 * `getAddress()`: every ethers signer exposes it, a plain `{ address, signMessage }` object does
 * not. Requiring its ABSENCE keeps a real signer out of this branch (and routed to the Signer
 * path that keccak-pre-hashes).
 */
export function isSignatureFunction(v: unknown): v is SignatureFunction {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as any).address === 'string' &&
    typeof (v as any).signMessage === 'function' &&
    typeof (v as any).getAddress !== 'function'
  )
}

/**
 * Produces the signature for an auth-token message (createAuthToken / invalidateAuthToken),
 * where the credential is narrowed to a Signer or a {@link SignatureFunction}. Mirrors the
 * hashing contract of {@link getSignature}: a SignatureFunction signs the raw message, a Signer
 * goes through {@link signRequest}.
 */
export async function signAuthTokenMessage(
  consumer: SignerOrSignatureFunction,
  message: string
): Promise<string> {
  if (isSignatureFunction(consumer)) {
    requireSignatureFunctionAddress(consumer)
    const signature = await consumer.signMessage(message)
    // Fail fast on a misbehaving callback rather than POSTing an empty signature the node rejects
    // with an opaque error. getSignedCommandParams enforces the same for command signing.
    if (!signature) {
      throw new Error('SignatureFunction.signMessage returned an empty signature')
    }
    return signature
  }
  return signRequest(consumer, message)
}

function isPeerIdOrMultiAddr(param: string) {
  try {
    multiaddr(param)
    return true
  } catch {}
  try {
    peerIdFromString(param)
    return true
  } catch {
    return false
  }
}
export function isP2pUri(node: OceanNode): boolean {
  if (!node) return false
  if (typeof node === 'string') {
    return isPeerIdOrMultiAddr(node)
  }

  // NodeP2P -> p2p
  if (typeof node === 'object' && ('nodeId' in node || 'multiaddress' in node)) {
    const nodeP2p = node as NodeP2P
    if (Array.isArray(nodeP2p.multiaddress) && nodeP2p.multiaddress.length > 0)
      return true
    if (nodeP2p.nodeId) {
      return isPeerIdOrMultiAddr(nodeP2p.nodeId)
    }
  }

  // PeerId (libp2p) -> p2p
  if (typeof node === 'object' && typeof (node as any).toString === 'function') {
    const s = String((node as any).toString())
    try {
      peerIdFromString(s)
      return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * The resource pool relevant to a request against one compute environment: `free.resources`
 * for a free-tier request, the paid `resources` otherwise. The two are never mixed.
 */
function computeResourcePool(env: ComputeEnvironment, free: boolean): ComputeResource[] {
  return (free ? env.free?.resources : env.resources) ?? []
}

/**
 * True when `res` is the resource named by `resource` (case-insensitively). A multi-instance
 * resource such as a GPU or an FPGA is commonly announced per device with an id like `gpu-0`;
 * the part before a trailing `-<index>` is matched too, so a plain `'gpu'` request still finds
 * it without the caller needing to know the environment's own device numbering.
 */
function computeResourceMatchesId(res: ComputeResource, resource: string): boolean {
  const target = resource.toLowerCase()
  const id = res.id?.toLowerCase()
  const type = (res.type as string | undefined)?.toLowerCase()
  if (id === target || type === target) return true
  return id !== undefined && id.replace(/-\d+$/, '') === target
}

/**
 * True when a requested model/qualifier (e.g. a GPU name) matches this resource entry. A
 * qualifier of this kind is never part of the hashed lookup string — it is matched here,
 * against whichever of `description` (the paid path) or `kind` (the free path) a provider
 * populated for the same concept, at verification time only.
 */
function computeResourceMatchesModel(
  res: ComputeResource,
  model: string | undefined
): boolean {
  if (!model) return true
  const haystack = `${res.description ?? ''} ${res.kind ?? ''}`.toLowerCase()
  return haystack.includes(model.toLowerCase())
}

/**
 * True when a single compute environment has `value` or more of `resource` available, and
 * matches `model` when one was requested. This is the verification that a bucket match alone
 * can never substitute for.
 */
function computeEnvironmentSatisfies(
  env: ComputeEnvironment,
  free: boolean,
  resource: string,
  value: number,
  model: string | undefined
): boolean {
  return computeResourcePool(env, free).some(
    (res) =>
      computeResourceMatchesId(res, resource) &&
      res.max >= value &&
      computeResourceMatchesModel(res, model)
  )
}

/**
 * Flattens a node's `status.persistentStorage.pricing` into one entry per (chainId, feeToken,
 * pack) — the same shape ocean-node's `listPacks()` returns. Tolerant of a malformed/partial
 * status from an untrusted peer: a missing or non-object sub-field is skipped, never thrown on.
 */
function flattenPricingPacks(pricing: any): StoragePackOffer[] {
  const out: StoragePackOffer[] = []
  const packsByChain = pricing?.packs
  if (packsByChain == null || typeof packsByChain !== 'object') return out
  for (const [chainIdStr, groups] of Object.entries(packsByChain)) {
    const chainId = Number(chainIdStr)
    // Drop a non-finite chain key (a non-numeric map key such as a JSON `__proto__` entry yields
    // NaN): a pack keyed on NaN can never match a chainId filter and is a doomed buy target without
    // one, so it has no business being surfaced from untrusted status.
    if (!Number.isFinite(chainId)) continue
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      const feeToken = group?.feeToken
      if (typeof feeToken !== 'string' || !Array.isArray(group?.packs)) continue
      for (const pack of group.packs) {
        // Every field used downstream must be the right primitive type: this is untrusted peer
        // data. `sizeGB`, `price` and `durationDays` must be finite numbers (a string `price: "5"`
        // would otherwise coerce truthy through `price > 0` and falsely confirm a paid pack), and
        // `id` must be a non-empty string — it is the selector the caller needs to quote/buy the
        // pack (`PersistentStoragePackSelection.packId`), so an offer without it is unusable as
        // advertised. `feeToken` is already a string here. A pack failing any of these is dropped,
        // not coerced.
        if (
          pack == null ||
          typeof pack.id !== 'string' ||
          pack.id.length === 0 ||
          !Number.isFinite(pack.sizeGB) ||
          !Number.isFinite(pack.durationDays) ||
          !Number.isFinite(pack.price)
        ) {
          continue
        }
        out.push({ ...pack, chainId, feeToken })
      }
    }
  }
  return out
}

/**
 * Confirms a DHT storage announcement against the candidate's live `status.persistentStorage`, and
 * returns the exact matching offering (or `undefined` for no match). The DHT bucket is a coarse
 * prefilter; this is where the real, un-bucketed size/price/token/access gate is checked.
 *
 * Paid search (`free` falsy): the node must be in paid mode and expose a **paid** pack (`price > 0`)
 * with `sizeGB >= request.sizeGB`, matching the payment filter (`chainId` + `token`, case-insensitive)
 * when one was given. All qualifying packs are returned so the caller can choose.
 *
 * Free search (`free: true`): matches either a **free-mode** node (`paid === false`) whose
 * `freeSizeGB` is **absent** (the node signals unlimited — matches any size) or is a finite number
 * `>= request.sizeGB` (a reported cap, where `0` means "<1 GB" and matches nothing), OR a paid-mode
 * node (`paid === true`) exposing a **free** pack (`price === 0`) with `sizeGB >= request.sizeGB`.
 * The payment filter is ignored for a free search.
 *
 * `paid` is read strictly (`=== true` / `=== false`): a status whose `paid` is neither (malformed,
 * or an older node that never set it) matches nothing rather than falling through to the permissive
 * "unlimited free" branch. `accessList`-gated packs are NOT filtered here — gating is enforced
 * authoritatively by the node on create/pay; a caller may read `pack.accessList` on the returned
 * offers to preflight it (advisory).
 */
function storageProviderMatch(
  node: NodeP2P,
  ps: any,
  request: FindStorageProvidersRequest
): StorageProviderMatch | undefined {
  const want = request.sizeGB
  const wantToken = request.token?.toLowerCase()

  if (request.free) {
    // Free-mode node, read strictly: paid must be an explicit `false`.
    if (ps?.paid === false) {
      const cap = ps?.freeSizeGB
      // Absent (undefined) is the node's "unlimited" signal — matches any size. A present value
      // must be a finite number >= the requested size; `0` (a sub-1GB node) therefore matches
      // nothing. A null/string/NaN cap is malformed untrusted data and matches nothing (fail closed),
      // never silently treated as unlimited.
      if (cap === undefined) {
        return { node, paid: false, packs: [] }
      }
      if (typeof cap === 'number' && Number.isFinite(cap) && cap >= want) {
        return { node, paid: false, packs: [], freeSizeGB: cap }
      }
      return undefined
    }
    // Paid-mode node can still offer a free pack (price 0).
    if (ps?.paid === true) {
      const freePacks = flattenPricingPacks(ps?.pricing).filter(
        (p) => p.price === 0 && p.sizeGB >= want
      )
      return freePacks.length > 0 ? { node, paid: true, packs: freePacks } : undefined
    }
    return undefined
  }

  // Paid search: a paid pack covering the size, matching the payment filter if one was given.
  if (ps?.paid !== true) return undefined
  const packs = flattenPricingPacks(ps?.pricing).filter(
    (p) =>
      p.price > 0 &&
      p.sizeGB >= want &&
      (request.chainId == null || p.chainId === request.chainId) &&
      (wantToken == null || p.feeToken?.toLowerCase() === wantToken)
  )
  return packs.length > 0 ? { node, paid: true, packs } : undefined
}

export class BaseProvider {
  private httpProvider = new HttpProvider()
  // Process-wide: a libp2p node is heavyweight, and every BaseProvider used to
  // build its own. See getSharedP2pProvider().
  private p2pProvider = getSharedP2pProvider()

  protected getImpl(node: OceanNode): any {
    return isP2pUri(node) ? this.p2pProvider : this.httpProvider
  }

  public getP2PProvider() {
    return this.p2pProvider
  }

  public async getNonce(
    nodeUri: OceanNode,
    consumerAddress: string,
    signal?: AbortSignal
  ): Promise<number> {
    return this.getImpl(nodeUri).getNonce(nodeUri, consumerAddress, signal)
  }

  public async encrypt(
    data: any,
    chainId: number,
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    policyServer?: any,
    signal?: AbortSignal
  ): Promise<string> {
    return this.getImpl(nodeUri).encrypt(
      data,
      chainId,
      nodeUri,
      signerOrAuthToken,
      policyServer,
      signal
    )
  }

  public async checkDidFiles(
    did: string,
    serviceId: string,
    nodeUri: OceanNode,
    withChecksum: boolean = false,
    signal?: AbortSignal
  ): Promise<FileInfo[]> {
    return this.getImpl(nodeUri).checkDidFiles(
      did,
      serviceId,
      nodeUri,
      withChecksum,
      signal
    )
  }

  public async getFileInfo(
    file: StorageObject,
    nodeUri: OceanNode,
    withChecksum: boolean = false,
    signal?: AbortSignal
  ): Promise<FileInfo[]> {
    return this.getImpl(nodeUri).getFileInfo(file, nodeUri, withChecksum, signal)
  }

  public async getComputeEnvironments(
    nodeUri: OceanNode,
    signal?: AbortSignal
  ): Promise<ComputeEnvironment[]> {
    return this.getImpl(nodeUri).getComputeEnvironments(nodeUri, signal)
  }

  /**
   * Searches for compute providers that can satisfy a typed resource request — a caller never
   * builds a lookup string, computes a bucket, or sees a content id; it passes ordinary typed
   * values in and gets typed providers back.
   *
   * `node` selects the transport the same way every other method on this class does. Provider
   * discovery here is a DHT lookup, so it must identify the P2P network — a peer id, a
   * multiaddr, or a {@link NodeP2P} — rather than a plain HTTP provider URL; there is no HTTP
   * equivalent for it (yet).
   *
   * A multi-dimension request (e.g. `cpu` *and* `ram`) is handled as an intersection of one
   * lookup per dimension, never as a single wider lookup string. Because bucketing rounds down
   * on both the announcing and the querying side, a bucket match is a prefilter, not proof of
   * anything: a request for `cpu: 9` buckets to `8` and matches a provider whose real maximum
   * is exactly `8`. Every candidate surviving the intersection is therefore verified here
   * against its real compute environments before it is returned; `models` — a per-resource
   * qualifier such as a GPU name — is applied only at that step, never as part of a lookup
   * string, because nothing that discriminates within a resource is ever hashed.
   *
   * Never throws for "nothing found". A fleet that has not heard of a requested resource (or,
   * dimension by dimension, any resource) simply yields no providers for it, and `dimensions`
   * says exactly which requested resource that was — a caller is never left staring at a
   * silently empty result with no way to tell which part of the request came up short.
   */
  public async findComputeProviders(
    node: OceanNode,
    request: FindComputeProvidersRequest
  ): Promise<FindComputeProvidersResult> {
    if (!isP2pUri(node)) {
      throw new Error(
        'findComputeProviders: "node" must identify the P2P network (a peer id, a ' +
          'multiaddr, or a NodeP2P) — compute-provider discovery is a DHT lookup with no ' +
          'HTTP equivalent.'
      )
    }
    if (!Array.isArray(request.resources) || request.resources.length === 0) {
      throw new Error(
        'findComputeProviders: "request.resources" must have at least one entry'
      )
    }

    const { free, resources, models, signal } = request
    const dimensions: ComputeSearchDimensionResult[] = []
    // Last-seen multiaddrs per provider id, so verification below can dial a candidate
    // without a second DHT walk just to re-discover how to reach it.
    const recordsById = new Map<string, P2pProviderRecord>()
    let intersection: Set<string> | null = null

    // Every dimension is looked up in full even once the running intersection is already
    // empty. Stopping early would silence the one thing this breakdown exists to show: which
    // dimension(s), specifically, had nothing.
    for (const { resource, value } of resources) {
      const bucket = c2dBucketFor(resource, value)
      const content = c2dCapabilityContent({ free, resource, value: bucket })
      const records = await this.p2pProvider.getProvidersForString(content, signal)
      for (const record of records) recordsById.set(record.id, record)

      const partialRecord = records.find((record) => record.partial)
      dimensions.push({
        resource,
        value,
        bucket,
        providerIds: records.map((record) => record.id),
        ...(partialRecord ? { partial: true as const, error: partialRecord.error } : {})
      })

      const ids = new Set(records.map((record) => record.id))
      intersection =
        intersection === null
          ? ids
          : new Set([...intersection].filter((id) => ids.has(id)))
    }

    const providers: ComputeProviderMatch[] = []
    for (const id of intersection ?? []) {
      if (signal?.aborted) break
      const record = recordsById.get(id)
      if (!record) continue
      const candidateNode: NodeP2P = {
        nodeId: record.id,
        multiaddress: record.multiaddrs
      }

      let environments: ComputeEnvironment[]
      try {
        environments = await this.getComputeEnvironments(candidateNode, signal)
      } catch (err: any) {
        // A bucket match that cannot be verified is not a match. It is dropped rather than
        // reported, and the reason is logged rather than swallowed.
        LoggerInstance.debug(
          `[findComputeProviders] could not verify candidate ${id}: ${err?.message ?? err}`
        )
        continue
      }

      // A candidate matches only when a *single* environment satisfies every requested
      // resource dimension — not when the dimensions are spread across several
      // environments. So each environment is checked against the whole request, and the
      // candidate is pushed as soon as one environment clears all of them.
      const satisfiesAll = environments.some((env) =>
        resources.every(({ resource, value }) =>
          computeEnvironmentSatisfies(env, free, resource, value, models?.[resource])
        )
      )
      if (satisfiesAll) providers.push({ node: candidateNode, environments })
    }

    return { providers, dimensions }
  }

  /**
   * Finds nodes that index a given chain — a caller passes an ordinary chain id and gets typed
   * nodes back, never building a lookup string or seeing a content id. It is the client half of
   * ocean-node's "advertise indexing capability over the DHT": a node that is actively indexing
   * chain X `provide`s a content id derived from `{"indexing":{"chainId":X}}`, and this method
   * computes the same content id and asks the DHT who provides it.
   *
   * Unlike most methods on this class, this one takes no node/transport argument: indexing
   * discovery is a DHT lookup with no HTTP equivalent, so it always runs over the shared P2P
   * transport (`this.p2pProvider`). The caller passes only the `request`.
   *
   * A DHT announcement is only a prefilter, never proof, record can be stale. Every
   * candidate is therefore confirmed here against its live status before it is returned — and
   * crucially via *detailed* status, because the per-chain `indexer[]` list that carries the
   * confirmation is populated by detailed status only (basic status returns `[]`). A candidate
   * that cannot be reached, or whose status does not list the chain, is dropped rather than
   * returned.
   *
   * Never throws for "nothing found". A fleet where no node indexes the requested chain simply
   * yields no providers, and `providerIds` still reports who announced it (if anyone), so an
   * empty result is never a mystery.
   */
  public async findIndexingProviders(
    request: FindIndexingProvidersRequest
  ): Promise<FindIndexingProvidersResult> {
    const { chainId, signal } = request
    const content = indexingCapabilityContent({ chainId })
    // The result form of the lookup, not the plain array: a DHT walk that breaks *before*
    // yielding a single provider carries its failure here as `lookupError`, where an empty
    // `records` array could not. That keeps a broken lookup ("couldn't reach the network")
    // distinguishable from a genuine empty one ("no node indexes this chain") even at zero
    // hits — which the `partial`/`error` fields of this method's result then surface.
    const { records, error: lookupError } =
      await this.p2pProvider.getProvidersForStringResult(content, signal)

    const providerIds = records.map((record) => record.id)
    const wantedChainId = String(chainId)

    // Confirm one announcer against its live detailed status, returning the match or
    // `undefined`. Everything that touches an announcer's data lives inside this boundary: a
    // single unreachable, slow, or malformed node must never fail the whole search, only drop
    // itself.
    // Set the moment cancellation actually skips or cuts short a confirmation — never derived
    // from the signal's final state, so an abort that lands after all confirmations have
    // settled (or on a lookup with nothing to confirm) does not mislabel a complete result.
    let confirmationInterrupted = false
    const confirmCandidate = async (
      record: P2pProviderRecord
    ): Promise<IndexingProviderMatch | undefined> => {
      if (signal?.aborted) {
        confirmationInterrupted = true
        return undefined
      }
      const candidateNode: NodeP2P = {
        nodeId: record.id,
        multiaddress: record.multiaddrs
      }
      try {
        // Detailed status (3rd positional arg `true`): the per-chain `indexer[]` list that
        // confirms the announcement is populated only by detailed status; basic status
        // returns `[]`, which would silently drop every candidate.
        const status = await this.getNodeStatus(candidateNode, signal, true)
        // `status` is boundary data from an untrusted peer — tolerate a malformed shape
        // (non-array `indexer`, or null/garbage entries) by treating it as "no match" rather
        // than letting a `.find` on a non-array, or a field read on a null entry, throw out
        // of this boundary and reject the whole search. A malformed shape is logged (not
        // silently swallowed) so it is diagnosable, while a well-formed status that simply
        // does not list the chain is the normal, un-logged case.
        const indexerList = status?.indexer
        if (indexerList != null && !Array.isArray(indexerList)) {
          LoggerInstance.debug(
            `[findIndexingProviders] candidate ${record.id} returned a malformed status ` +
              `(indexer is ${typeof indexerList}, not an array); skipping`
          )
          return undefined
        }
        const entries = Array.isArray(indexerList) ? indexerList : []
        if (entries.some((entry) => entry == null || typeof entry.chainId !== 'string')) {
          LoggerInstance.debug(
            `[findIndexingProviders] candidate ${record.id} returned malformed indexer ` +
              `entries; ignoring the invalid ones`
          )
        }
        const indexer = entries.find(
          // The node reports chain ids as strings in its status; the request is a number.
          (entry) => entry != null && entry.chainId === wantedChainId
        )
        if (indexer) return { node: candidateNode, indexer }
      } catch (err: any) {
        // An announcement that cannot be confirmed is not a match. It is dropped rather than
        // reported, and the reason is logged rather than swallowed. If the failure is this
        // confirmation being cancelled mid-flight, that is a genuine interruption, not an
        // unreachable node — record it so the result is flagged partial.
        if (signal?.aborted) confirmationInterrupted = true
        LoggerInstance.debug(
          `[findIndexingProviders] could not confirm candidate ${record.id}: ${
            err?.message ?? err
          }`
        )
      }
      return undefined
    }

    // Confirm candidates concurrently but with a bounded fan-out. A chain can be announced by
    // many nodes, and a stale record (ocean-node #1658) points at a dead node that only fails
    // after a full timeout — confirming all at once would hold that many simultaneous hanging
    // dials open from this libp2p node, while confirming strictly one-at-a-time would make the
    // total wait the sum of every (possibly timing-out) status call. A small cap is the middle
    // ground. Results are written back by index so the returned order matches `records`.
    const CONFIRM_CONCURRENCY = 6
    const matches: Array<IndexingProviderMatch | undefined> = new Array(records.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor++
        if (index >= records.length) return
        // A candidate was waiting but cancellation stops us confirming it: a real skip.
        if (signal?.aborted) {
          confirmationInterrupted = true
          return
        }
        matches[index] = await confirmCandidate(records[index])
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(CONFIRM_CONCURRENCY, records.length) }, () =>
        worker()
      )
    )
    const providers = matches.filter(
      (match): match is IndexingProviderMatch => match !== undefined
    )

    // Two different things can cut this short. A broken DHT walk carries its failure as
    // `lookupError` (see above). The confirmation phase can also end early: if cancellation
    // skipped or interrupted a confirmation, `providers` is a truncated subset of what a full
    // run would have confirmed — just as partial as a broken walk, and silent without this. We
    // key off work actually missed (`confirmationInterrupted`), not the signal's final state,
    // so a result that finished before an abort landed is not mislabelled. `lookupError` is
    // the more specific cause, so it wins.
    const partialError =
      lookupError ??
      (confirmationInterrupted
        ? 'confirmation aborted before all candidates were checked'
        : null)

    return {
      providers,
      providerIds,
      ...(partialError == null ? {} : { partial: true as const, error: partialError })
    }
  }

  /**
   * Finds nodes that offer persistent storage of a given size — the client half of ocean-node's
   * "advertise storage capability over the DHT". A caller passes an ordinary desired size (and,
   * optionally, a payment token + chain) and gets back nodes that both announced a matching
   * capability on the DHT *and* confirm it via their live status.
   *
   * Like `findIndexingProviders`, it takes no node/transport argument: storage discovery is a DHT
   * lookup with no HTTP equivalent, so it always runs over the shared P2P transport.
   *
   * The DHT hit is only a coarse, lossy prefilter — the size is bucketed to a power of two and the
   * exact price/pack/access-list is not on the DHT at all. Every candidate is therefore confirmed
   * here against its live `status.persistentStorage`, and `providers` carries the exact packs (or
   * free size) that actually satisfy the request. A candidate that cannot be reached, or whose
   * status does not back the announcement, is dropped rather than returned.
   *
   * A **free** search (`free: true`) looks up both the sized free key *and* the bare free marker,
   * then unions the announcers — an unlimited free node advertises only the marker, so without the
   * union a sized free search would never find it.
   *
   * Never throws for "nothing found".
   */
  public async findStorageProviders(
    request: FindStorageProvidersRequest
  ): Promise<FindStorageProvidersResult> {
    const { sizeGB, free = false, chainId, token, signal } = request
    // Snapshot the matching criteria once, up front. The DHT lookup key is built from these fields
    // and the per-candidate confirmation must use the SAME values — read the live `request` object
    // again at confirmation time and a caller mutating it mid-await (it is still holding a reference,
    // e.g. to flip the AbortSignal) could make the two disagree, confirming a candidate the lookup
    // never searched for.
    const criteria: FindStorageProvidersRequest = { sizeGB, free, chainId, token }
    if (!Number.isInteger(sizeGB) || sizeGB < 1) {
      throw new Error(
        `findStorageProviders: "sizeGB" must be a positive integer, got ${sizeGB}`
      )
    }
    // The payment filter only applies to a paid search (free storage has no token to pay with), so
    // it is only validated — and only used — when `free` is falsy. A free search silently ignores a
    // stray chainId/token rather than rejecting the call.
    if (!free && (chainId == null) !== (token == null)) {
      throw new Error(
        'findStorageProviders: "chainId" and "token" must be provided together or not at all'
      )
    }
    const bucket = storageBucketFor(sizeGB)

    // The capability string(s) to look up. A paid search keys on Shape B when a payment filter was
    // given, else Shape A. A free search keys on the sized free string AND the bare free marker
    // (an unlimited free node advertises only the marker), and ignores any payment filter.
    const contents: string[] = []
    if (free) {
      contents.push(storageCapabilityContent({ free: true, size: bucket }))
      contents.push(STORAGE_FREE_MARKER)
    } else if (chainId != null && token != null) {
      contents.push(
        storageCapabilityContent({ free: false, size: bucket, chainId, token })
      )
    } else {
      contents.push(storageCapabilityContent({ free: false, size: bucket }))
    }

    // Walk every content on the DHT in parallel (a free search has two: the sized key and the bare
    // marker — doing them serially would double the DHT latency), then union the announcers by id
    // (a node can answer several of the queried strings but must be confirmed once). A walk that
    // broke before yielding anything carries its failure as `lookupError`, kept distinct from a
    // genuinely empty walk, exactly as findIndexingProviders does. Results are merged in the
    // queried order so `lookupError` is deterministic (first failing content wins).
    const lookups = await Promise.all(
      contents.map((content) =>
        this.p2pProvider.getProvidersForStringResult(content, signal)
      )
    )
    const recordsById = new Map<string, P2pProviderRecord>()
    let lookupError: string | null = null
    for (const { records, error } of lookups) {
      // Test for presence, not truthiness: a walk that broke on `new Error()` reports `error: ''`
      // (getProvidersForStringResult: `err?.message ?? String(err)`), and `''` is a real failure.
      // Dropping it here would make a broken lookup look like a genuinely empty one — no `partial`.
      if (error != null && lookupError == null) {
        lookupError = error.length > 0 ? error : 'storage DHT lookup failed'
      }
      for (const record of records) {
        if (!recordsById.has(record.id)) recordsById.set(record.id, record)
      }
    }
    const candidates = [...recordsById.values()]
    const providerIds = candidates.map((record) => record.id)

    let confirmationInterrupted = false
    const confirmCandidate = async (
      record: P2pProviderRecord
    ): Promise<StorageProviderMatch | undefined> => {
      if (signal?.aborted) {
        confirmationInterrupted = true
        return undefined
      }
      const candidateNode: NodeP2P = {
        nodeId: record.id,
        multiaddress: record.multiaddrs
      }
      try {
        const status = await this.getNodeStatus(candidateNode, signal)
        const ps = status?.persistentStorage
        if (ps == null || typeof ps !== 'object') return undefined
        const match = storageProviderMatch(candidateNode, ps, criteria)
        if (match) return match
      } catch (err: any) {
        if (signal?.aborted) confirmationInterrupted = true
        LoggerInstance.debug(
          `[findStorageProviders] could not confirm candidate ${record.id}: ${
            err?.message ?? err
          }`
        )
      }
      return undefined
    }

    // Bounded-concurrency confirmation, identical in shape to findIndexingProviders: a stale record
    // can point at a node that only fails after a full timeout, so cap the simultaneous hanging
    // dials rather than confirming all at once or strictly one at a time.
    const CONFIRM_CONCURRENCY = 6
    const matches: Array<StorageProviderMatch | undefined> = new Array(candidates.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor++
        if (index >= candidates.length) return
        if (signal?.aborted) {
          confirmationInterrupted = true
          return
        }
        matches[index] = await confirmCandidate(candidates[index])
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(CONFIRM_CONCURRENCY, candidates.length) }, () =>
        worker()
      )
    )
    const providers = matches.filter(
      (match): match is StorageProviderMatch => match !== undefined
    )

    const partialError =
      lookupError ??
      (confirmationInterrupted
        ? 'confirmation aborted before all candidates were checked'
        : null)

    return {
      providers,
      providerIds,
      ...(partialError == null ? {} : { partial: true as const, error: partialError })
    }
  }

  public async initialize(
    did: string,
    serviceId: string,
    fileIndex: number,
    consumerAddress: string,
    nodeUri: OceanNode,
    signal?: AbortSignal,
    userCustomParameters?: UserCustomParameters,
    computeEnv?: string,
    validUntil?: number
  ): Promise<ProviderInitialize> {
    return this.getImpl(nodeUri).initialize(
      did,
      serviceId,
      fileIndex,
      consumerAddress,
      nodeUri,
      signal,
      userCustomParameters,
      computeEnv,
      validUntil
    )
  }

  public async initializeCompute(
    assets: ComputeAsset[],
    algorithm: ComputeAlgorithm,
    computeEnv: string,
    token: string,
    validUntil: number,
    nodeUri: OceanNode,
    consumerAddress: string,
    resources: ComputeResourceRequest[],
    chainId: number,
    policyServer?: any,
    signal?: AbortSignal,
    queueMaxWaitTime?: number,
    dockerRegistryAuthData?: dockerRegistryAuth,
    output?: ComputeOutput
  ): Promise<ProviderComputeInitializeResults> {
    return this.getImpl(nodeUri).initializeCompute(
      assets,
      algorithm,
      computeEnv,
      token,
      validUntil,
      nodeUri,
      consumerAddress,
      resources,
      chainId,
      policyServer,
      signal,
      queueMaxWaitTime,
      dockerRegistryAuthData,
      output
    )
  }

  /**
   * @param signal Cancels the operation. On the P2P transport it covers the whole
   *   transfer — the nonce round-trip, the dial and every frame of the body — so a
   *   download already running stops when it fires. The HTTP transport returns a URL for
   *   the caller to fetch and so performs no transfer here, but building that URL from a
   *   `Signer` does fetch a nonce from the node, and the signal covers that request.
   *   Optional; omitting it keeps the previous behaviour.
   */
  public async getDownloadUrl(
    did: string,
    serviceId: string,
    fileIndex: number,
    transferTxId: string,
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    policyServer?: any,
    userCustomParameters?: UserCustomParameters,
    signal?: AbortSignal
  ): Promise<string | DownloadResponse> {
    return this.getImpl(nodeUri).getDownloadUrl(
      did,
      serviceId,
      fileIndex,
      transferTxId,
      nodeUri,
      signerOrAuthToken,
      policyServer,
      userCustomParameters,
      signal
    )
  }

  public async computeStart(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    computeEnv: string,
    datasets: ComputeAsset[],
    algorithm: ComputeAlgorithm,
    maxJobDuration: number,
    token: string,
    resources: ComputeResourceRequest[],
    chainId: number,
    metadata?: ComputeJobMetadata,
    additionalViewers?: string[],
    output?: ComputeOutput,
    policyServer?: any,
    signal?: AbortSignal,
    queueMaxWaitTime?: number,
    dockerRegistryAuth?: dockerRegistryAuth,
    outputBucketId?: string,
    subsidyProviders?: string[],
    buckets?: BucketMount[]
  ): Promise<ComputeJob | ComputeJob[]> {
    const jobs = await this.getImpl(nodeUri).computeStart(
      nodeUri,
      signerOrAuthToken,
      computeEnv,
      datasets,
      algorithm,
      maxJobDuration,
      token,
      resources,
      chainId,
      metadata,
      additionalViewers,
      output,
      policyServer,
      signal,
      queueMaxWaitTime,
      dockerRegistryAuth,
      outputBucketId,
      subsidyProviders,
      buckets
    )
    const job = Array.isArray(jobs) ? jobs[0] : jobs
    this.notifyIncentiveBackendJobStarted(nodeUri, computeEnv, job).catch(() => {})
    return jobs
  }

  public async freeComputeStart(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    computeEnv: string,
    datasets: ComputeAsset[],
    algorithm: ComputeAlgorithm,
    resources?: ComputeResourceRequest[],
    metadata?: ComputeJobMetadata,
    additionalViewers?: string[],
    output?: ComputeOutput,
    policyServer?: any,
    signal?: AbortSignal,
    queueMaxWaitTime?: number,
    dockerRegistryAuth?: dockerRegistryAuth,
    outputBucketId?: string,
    buckets?: BucketMount[]
  ): Promise<ComputeJob | ComputeJob[]> {
    const jobs = await this.getImpl(nodeUri).freeComputeStart(
      nodeUri,
      signerOrAuthToken,
      computeEnv,
      datasets,
      algorithm,
      resources,
      metadata,
      additionalViewers,
      output,
      policyServer,
      signal,
      queueMaxWaitTime,
      dockerRegistryAuth,
      outputBucketId,
      buckets
    )
    const job = Array.isArray(jobs) ? jobs[0] : jobs
    this.notifyIncentiveBackendJobStarted(nodeUri, computeEnv, job).catch(() => {})
    return jobs
  }

  /**
   * Resolves the node's peerId for the given nodeUri via the node STATUS command,
   * whose `id` field is the peerId.
   * @param {OceanNode} nodeUri The provider URI.
   * @return {Promise<string | undefined>} The peerId, or undefined if unresolved.
   */
  private async resolveNodePeerId(nodeUri: OceanNode): Promise<string | undefined> {
    try {
      const status = await this.getNodeStatus(nodeUri)
      return status?.id
    } catch {
      return undefined
    }
  }

  /**
   * @param {OceanNode} nodeUri The provider URI the job runs on.
   * @param {string} environment The compute environment the job runs in.
   * @param {ComputeJob} job The compute job just started.
   */
  private async notifyIncentiveBackendJobStarted(
    nodeUri: OceanNode,
    environment: string,
    job: ComputeJob
  ): Promise<void> {
    try {
      const incentiveBackendUrl = process.env.INCENTIVE_BACKEND_URL
      if (!incentiveBackendUrl || !job?.jobId) return

      const baseUrl = incentiveBackendUrl.replace(/\/+$/, '')
      const peerId = await this.resolveNodePeerId(nodeUri)

      const dashIndex = job.jobId.indexOf('-')
      const bareJobId = dashIndex > 0 ? job.jobId.slice(dashIndex + 1) : job.jobId

      await fetch(`${baseUrl}/jobs/${encodeURIComponent(bareJobId)}/started`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          peerId,
          owner: job.owner,
          status: job.status,
          statusText: job.statusText,
          dateCreated: job.dateCreated,
          environment,
          maxJobDuration: (job as NodeComputeJob).maxJobDuration,
          jobName: job.metadata?.name
        })
      })
    } catch (e) {
      LoggerInstance.error('Failed to notify incentive backend about started job:')
      LoggerInstance.error(e)
    }
  }

  /**
   * @param {OceanNode} nodeUri The provider URI the service runs on.
   * @param {ServiceJob} service The service job just started.
   */
  private async notifyIncentiveBackendServiceStarted(
    nodeUri: OceanNode,
    service: ServiceJob
  ): Promise<void> {
    try {
      const incentiveBackendUrl = process.env.INCENTIVE_BACKEND_URL
      if (!incentiveBackendUrl || !service?.serviceId) return

      const baseUrl = incentiveBackendUrl.replace(/\/+$/, '')
      const peerId = await this.resolveNodePeerId(nodeUri)

      await fetch(
        `${baseUrl}/services/${encodeURIComponent(service.serviceId)}/started`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            peerId,
            clusterHash: service.clusterHash,
            owner: service.owner,
            status: service.status,
            statusText: service.statusText,
            environment: service.environment,
            image: service.image,
            tag: service.tag,
            dockerCmd: service.dockerCmd,
            exposedPorts: service.exposedPorts,
            endpoints: service.endpoints,
            resources: service.resources,
            duration: service.duration,
            expiresAt: service.expiresAt,
            payment: service.payment,
            metadata: service.metadata,
            dateCreated: service.dateCreated
          })
        }
      )
    } catch (e) {
      LoggerInstance.error('Failed to notify incentive backend about started service:')
      LoggerInstance.error(e)
    }
  }

  // Patches the incentive backend's record with the restarted service's new launch command
  // (the backend derives the model from it), so a model edit isn't stuck on the first-start model.
  private async notifyIncentiveBackendServiceRestarted(
    serviceId: string,
    params: ServiceRestartParams
  ): Promise<void> {
    try {
      const incentiveBackendUrl = process.env.INCENTIVE_BACKEND_URL
      if (!incentiveBackendUrl || !serviceId) return

      const baseUrl = incentiveBackendUrl.replace(/\/+$/, '')

      const response = await fetch(
        `${baseUrl}/services/${encodeURIComponent(serviceId)}/restarted`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            image: params.image,
            tag: params.tag,
            dockerCmd: params.dockerCmd
          })
        }
      )
      if (!response.ok) throw new Error(`incentive backend responded ${response.status}`)
    } catch (e) {
      LoggerInstance.error('Failed to notify incentive backend about restarted service:')
      LoggerInstance.error(e)
    }
  }

  public async computeStreamableLogs(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    signal?: AbortSignal
  ): Promise<any> {
    return this.getImpl(nodeUri).computeStreamableLogs(
      nodeUri,
      signerOrAuthToken,
      jobId,
      signal
    )
  }

  public async computeStop(
    jobId: string,
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    agreementId?: string,
    signal?: AbortSignal
  ): Promise<ComputeJob | ComputeJob[]> {
    return this.getImpl(nodeUri).computeStop(
      jobId,
      nodeUri,
      signerOrAuthToken,
      agreementId,
      signal
    )
  }

  /**
   * Get compute status for a specific jobId/documentId/owner.
   * @param {boolean} includeMetrics Owner-only runtime metrics (`runtimeMetrics`) on the
   *   returned job(s). To receive them, the node needs owner credentials: an auth token
   *   (`signerOrAuthToken` as a string) is ALWAYS sent, regardless of this flag; a `Signer`'s
   *   nonce+signature is only computed and sent when this flag is `true` (skipped otherwise
   *   to avoid an extra nonce round-trip on every plain status poll). Omitted (default): the
   *   node attaches metrics silently if valid owner credentials made it into the request
   *   (true automatically for token callers, false for `Signer` callers unless this flag is
   *   set), and returns exactly today's response otherwise. `true`: metrics are required —
   *   this method also computes the `Signer`'s signature, and the node answers 400/401 if
   *   credentials don't verify. `false`: metrics are never attached.
   */
  public async computeStatus(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId?: string,
    agreementId?: string,
    signal?: AbortSignal,
    includeMetrics?: boolean
  ): Promise<NodeComputeJob | NodeComputeJob[]> {
    return this.getImpl(nodeUri).computeStatus(
      nodeUri,
      signerOrAuthToken,
      jobId,
      agreementId,
      signal,
      includeMetrics
    )
  }

  /**
   * A fetchable URL for a compute result.
   *
   * HTTP-transport only. A P2P peer answers with the result bytes themselves and the
   * protocol carries no location for them, so this rejects for a P2P target — use
   * {@link getComputeResult} there, which returns the bytes as an async iterable.
   *
   * @param signal Cancels the nonce round-trip the URL is built from. Only reaches the
   *   network when `signerOrAuthToken` is a `Signer`; a token or a pre-made signature
   *   needs no nonce and this becomes pure string assembly. Optional; omitting it keeps
   *   the previous behaviour.
   */
  public async getComputeResultUrl(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    index: number,
    signal?: AbortSignal
  ): Promise<string> {
    return this.getImpl(nodeUri).getComputeResultUrl(
      nodeUri,
      signerOrAuthToken,
      jobId,
      index,
      signal
    )
  }

  /**
   * @param signal Cancels the operation. On the P2P transport it covers the whole
   *   transfer — the nonce round-trip, the dial and every frame the returned generator
   *   reads — so a result already being transferred stops when it fires. The HTTP
   *   transport covers the same ground: the nonce round-trip, the request and the
   *   response body. On both, aborting mid-transfer makes the iterable throw rather than
   *   end quietly. Optional; omitting it keeps the previous behaviour.
   */
  public async getComputeResult(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    index: number,
    offset: number = 0,
    signal?: AbortSignal
  ): Promise<ComputeResultStream> {
    return this.getImpl(nodeUri).getComputeResult(
      nodeUri,
      signerOrAuthToken,
      jobId,
      index,
      offset,
      signal
    )
  }

  /**
   * Mint a JWT auth token.
   *
   * BREAKING (v10): this now mints a **node-scoped v2 token** and **requires an explicit
   * `validUntil`** (epoch ms) in `options` — an old no-arg `generateAuthToken(consumer, nodeUri)`
   * call throws. It also verifies the node's identity (OJ-03) before signing. Scope a token with
   * `{ audience, scope, validUntil }`, or pass `{ audience: 'any', validUntil }` for an unrestricted
   * token. To mint WITH cancellation, pass `options` 3rd and the `AbortSignal` 4th —
   * `generateAuthToken(consumer, nodeUri, { validUntil }, signal)`. A bare `AbortSignal` is still
   * accepted as the 3rd argument for backward compatibility (disambiguated by
   * `normalizeAuthTokenArgs`), but on its own it supplies no `validUntil`, so that signal-only form
   * can no longer mint a v2 token — it throws.
   */
  public async generateAuthToken(
    consumer: SignerOrSignatureFunction,
    nodeUri: OceanNode,
    options?: AuthTokenOptions | AbortSignal,
    signal?: AbortSignal
  ): Promise<string> {
    return this.getImpl(nodeUri).generateAuthToken(consumer, nodeUri, options, signal)
  }

  /**
   * Read the node's auth-token policy (plan §10.3) so apps/UIs can show what the node
   * requires/accepts (max lifetime, cross-node federation, revocation posture) before minting or
   * presenting a token. Throws when the node is unreachable (status is null); returns `undefined`
   * only when the node responded but predates scoped tokens (no `authTokenPolicy`).
   */
  public async getNodeAuthTokenPolicy(
    nodeUri: OceanNode,
    signal?: AbortSignal
  ): Promise<AuthTokenPolicy | undefined> {
    const status = await this.getImpl(nodeUri).getNodeStatus(nodeUri, signal)
    if (!status) {
      throw new Error('Could not reach node to read its auth-token policy')
    }
    return status.authTokenPolicy
  }

  public async generateSignedAuthToken(
    address: string,
    signature: string,
    nonce: string,
    nodeUri: OceanNode,
    validUntil?: number,
    signal?: AbortSignal
  ): Promise<string> {
    return this.p2pProvider.generateSignedAuthToken(
      address,
      signature,
      nonce,
      nodeUri,
      validUntil,
      signal
    )
  }

  public async invalidateAuthToken(
    consumer: SignerOrSignatureFunction,
    token: string,
    nodeUri: OceanNode,
    signal?: AbortSignal,
    // Required for a smart-account (ERC-1271) signer: the node pins this chain's RPC to verify the
    // signature. Ignored for EOA signers. Not part of the signed message.
    chainId?: number
  ): Promise<{ success: boolean }> {
    return this.getImpl(nodeUri).invalidateAuthToken(
      consumer,
      token,
      nodeUri,
      signal,
      chainId
    )
  }

  public async resolveDdo(
    nodeUri: OceanNode,
    did: string,
    signal?: AbortSignal,
    authorization?: string
  ): Promise<any> {
    return this.getImpl(nodeUri).resolveDdo(nodeUri, did, signal, authorization)
  }

  public async validateDdo(
    nodeUri: OceanNode,
    ddo: DDO,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    signal?: AbortSignal
  ): Promise<ValidateMetadata> {
    return this.getImpl(nodeUri).validateDdo(nodeUri, ddo, signerOrAuthToken, signal)
  }

  /** @deprecated POST /api/query keeps the request of 6.0.0; use queryAssets, queryOrders or queryTags. */
  public async query(
    nodeUri: OceanNode,
    request: SearchQuery,
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult> {
    return this.getImpl(nodeUri).query(nodeUri, request, signal, authorization)
  }

  // The query items of the node: POST /api/query/{item} over HTTP, the command
  // query{Item} over P2P. Each answers { results, totalResults }.

  /** The assets that match the filter, one page; v4 and v5 DDOs in one sorted list. */
  public async queryAssets(
    nodeUri: OceanNode,
    request: AssetsQuery = {},
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult<Asset>> {
    return this.getImpl(nodeUri).sendQueryItem(
      nodeUri,
      QueryItem.ASSETS,
      request,
      signal,
      authorization
    )
  }

  /** The orders of an account or an asset, the newest first. */
  public async queryOrders(
    nodeUri: OceanNode,
    request: OrdersQuery,
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult<OrderRecord>> {
    return this.getImpl(nodeUri).sendQueryItem(
      nodeUri,
      QueryItem.ORDERS,
      request,
      signal,
      authorization
    )
  }

  /** The top tags of the assets that match, in lower case. */
  public async queryTags(
    nodeUri: OceanNode,
    request: TagsQuery = {},
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult<TagStats>> {
    return this.getImpl(nodeUri).sendQueryItem(
      nodeUri,
      QueryItem.TAGS,
      request,
      signal,
      authorization
    )
  }

  /** The top publishers of the assets that match, in lower case. */
  public async queryOwners(
    nodeUri: OceanNode,
    request: OwnersQuery = {},
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult<OwnerStats>> {
    return this.getImpl(nodeUri).sendQueryItem(
      nodeUri,
      QueryItem.OWNERS,
      request,
      signal,
      authorization
    )
  }

  /** The number of assets and the sum of their orders, for each chain. */
  public async queryStats(
    nodeUri: OceanNode,
    request: StatsQuery = {},
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult<ChainStats>> {
    return this.getImpl(nodeUri).sendQueryItem(
      nodeUri,
      QueryItem.STATS,
      request,
      signal,
      authorization
    )
  }

  /** The escrow events that match, one page, the newest block first. */
  public async queryEscrowEvents(
    nodeUri: OceanNode,
    request: EscrowEventsQuery = {},
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult<EscrowEventRecord>> {
    const node = this.getImpl(nodeUri)
    return node.sendQueryItem(
      nodeUri,
      QueryItem.ESCROW_EVENTS,
      request,
      signal,
      authorization
    )
  }

  /** The access list contracts that match, with their users, the newest deployment first. */
  public async queryAccessLists(
    nodeUri: OceanNode,
    request: AccessListsQuery = {},
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult<AccessListRecord>> {
    const node = this.getImpl(nodeUri)
    return node.sendQueryItem(
      nodeUri,
      QueryItem.ACCESS_LISTS,
      request,
      signal,
      authorization
    )
  }

  /** Waits for the DDO (or its `txid` update); null after `maxRetries` (max 500). */
  public async waitForIndexer(
    nodeUri: OceanNode,
    did: string,
    txid?: string,
    signal?: AbortSignal,
    interval: number = 30000,
    maxRetries: number = 100,
    authorization?: string
  ): Promise<Asset> {
    for (let attempt = 0; attempt < Math.min(maxRetries, 500); attempt++) {
      try {
        const ddo = await this.resolveDdo(nodeUri, did, signal, authorization)
        if (ddo?.version) {
          const { indexedMetadata } = DDOManager.getDDOClass(ddo).getAssetFields()
          if (!txid || indexedMetadata?.event?.txid === txid) return ddo as Asset
        }
      } catch {}
      await sleep(interval)
    }
    return null
  }

  public async isValidProvider(url: OceanNode, signal?: AbortSignal): Promise<boolean> {
    return this.getImpl(url).isValidProvider(url, signal)
  }

  public async PolicyServerPassthrough(
    nodeUri: OceanNode,
    request: PolicyServerPassthroughCommand,
    signal?: AbortSignal
  ): Promise<any> {
    return this.getImpl(nodeUri).PolicyServerPassthrough(nodeUri, request, signal)
  }

  public async initializePSVerification(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    request: PolicyServerInitializeCommand,
    signal?: AbortSignal
  ): Promise<any> {
    return this.getImpl(nodeUri).initializePSVerification(
      nodeUri,
      signerOrAuthToken,
      request,
      signal
    )
  }

  public async downloadNodeLogs(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    startTime: string,
    endTime: string,
    maxLogs?: number,
    moduleName?: string,
    level?: string,
    page?: number,
    signal?: AbortSignal
  ): Promise<NodeLogEntry[]> {
    return this.getImpl(nodeUri).downloadNodeLogs(
      nodeUri,
      signerOrAuthToken,
      startTime,
      endTime,
      maxLogs,
      moduleName,
      level,
      page,
      signal
    )
  }

  /**
   * Enables or disables the node's maintenance (drain) mode. Admin only.
   * While enabled the node rejects new compute/service requests with
   * `code: 'MAINTENANCE_MODE'` (detect with `isMaintenanceError`); running jobs continue.
   * Works over HTTP (`POST /api/admin/maintenance`) and P2P.
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer / auth token.
   * @param {boolean} enabled - true to start draining, false to resume.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<{ maintenance: boolean }>} The node's resulting maintenance state.
   */
  public async setMaintenance(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    enabled: boolean,
    signal?: AbortSignal
  ): Promise<{ maintenance: boolean }> {
    return this.getImpl(nodeUri).setMaintenance(
      nodeUri,
      signerOrAuthToken,
      enabled,
      signal
    )
  }

  /**
   * Stops the node process. Admin only: the signer must be in the node's ALLOWED_ADMINS / admin access list; auth tokens are not accepted (signature-only).
   * The node replies, then calls process.exit() about 2 seconds later; it only comes back if a
   * supervisor restarts it. Over P2P, a transport error after the command was sent can mean the
   * node has already stopped.
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer (a string auth token is rejected).
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<void>}
   */
  public async stopNode(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    signal?: AbortSignal
  ): Promise<void> {
    return this.getImpl(nodeUri).stopNode(nodeUri, signerOrAuthToken, signal)
  }
  /**
   * Stops a compute job of any owner (admin override of `computeStop`). Admin only: the signer must be in the node's ALLOWED_ADMINS / admin access list; auth tokens are not accepted (signature-only).
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer (a string auth token is rejected).
   * @param {string} jobId - Composite `<clusterHash>-<jobId>`; the node answers 400 without a `-`.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<any>} The node's reply.
   */
  public async adminStopJob(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    signal?: AbortSignal
  ): Promise<any> {
    return this.getImpl(nodeUri).adminStopJob(nodeUri, signerOrAuthToken, jobId, signal)
  }
  /**
   * Reindexes a single transaction. Admin only: the signer must be in the node's ALLOWED_ADMINS / admin access list; auth tokens are not accepted (signature-only).
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer (a string auth token is rejected).
   * @param {number} chainId - A chain the node supports and indexes.
   * @param {string} txId - Transaction hash (`0x` + 64 hex chars; validated by the node).
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<NodeAdminJobStatus>} The node's job descriptor.
   */
  public async reindexTx(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    chainId: number,
    txId: string,
    signal?: AbortSignal
  ): Promise<NodeAdminJobStatus> {
    return this.getImpl(nodeUri).reindexTx(
      nodeUri,
      signerOrAuthToken,
      chainId,
      txId,
      signal
    )
  }
  /**
   * Reindexes a chain. Admin only: the signer must be in the node's ALLOWED_ADMINS / admin access list; auth tokens are not accepted (signature-only).
   * Without `block` the node reindexes from the deployment block, which stalls indexing for a while.
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer (a string auth token is rejected).
   * @param {number} chainId - A chain the node supports and indexes.
   * @param {number} [block] - Block to start from; omit for the deployment block (0 is sent as 0).
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<NodeAdminJobStatus>} The node's job descriptor.
   */
  public async reindexChain(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    chainId: number,
    block?: number,
    signal?: AbortSignal
  ): Promise<NodeAdminJobStatus> {
    return this.getImpl(nodeUri).reindexChain(
      nodeUri,
      signerOrAuthToken,
      chainId,
      block,
      signal
    )
  }
  /**
   * Starts or stops the node's indexing thread. Admin only: the signer must be in the node's ALLOWED_ADMINS / admin access list; auth tokens are not accepted (signature-only).
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer (a string auth token is rejected).
   * @param {IndexingThreadAction} action - `START_THREAD` or `STOP_THREAD`.
   * @param {number} [chainId] - Chain to act on; omit to act on every chain.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<void>}
   */
  public async handleIndexingThread(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    action: IndexingThreadAction,
    chainId?: number,
    signal?: AbortSignal
  ): Promise<void> {
    return this.getImpl(nodeUri).handleIndexingThread(
      nodeUri,
      signerOrAuthToken,
      action,
      chainId,
      signal
    )
  }
  /**
   * Transfers collected node fees to a destination address. Admin only: the signer must be in the node's ALLOWED_ADMINS / admin access list; auth tokens are not accepted (signature-only).
   * Omitting `tokenAmount` sweeps the node's whole balance of the token; `0` transfers zero.
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer (a string auth token is rejected).
   * @param {CollectFeesParams} params - chainId, tokenAddress, destinationAddress, optional tokenAmount.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<CollectFeesResult>} The transaction hash and a message.
   */
  public async collectFees(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    params: CollectFeesParams,
    signal?: AbortSignal
  ): Promise<CollectFeesResult> {
    return this.getImpl(nodeUri).collectFees(nodeUri, signerOrAuthToken, params, signal)
  }
  /**
   * Fetches one node log entry by id. Admin only: accepts a signer or a scoped auth token (the token's `scope` must include this command, and its address must be an allowed admin).
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer or scoped auth token.
   * @param {string} logId - The log entry id.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<NodeLogEntry>} The log entry.
   */
  public async getNodeLog(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    logId: string,
    signal?: AbortSignal
  ): Promise<NodeLogEntry> {
    return this.getImpl(nodeUri).getNodeLog(nodeUri, signerOrAuthToken, logId, signal)
  }
  /**
   * Fetches the node's configuration (secrets are masked by the node). Admin only: accepts a signer or a scoped auth token (the token's `scope` must include this command, and its address must be an allowed admin).
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer or scoped auth token.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<Record<string, any>>} The node configuration.
   */
  public async getNodeConfig(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    signal?: AbortSignal
  ): Promise<Record<string, any>> {
    return this.getImpl(nodeUri).getNodeConfig(nodeUri, signerOrAuthToken, signal)
  }
  /**
   * Updates the node's configuration. Admin only: the signer must be in the node's ALLOWED_ADMINS / admin access list; auth tokens are not accepted (signature-only).
   * The node shallow-merges the top-level keys over its config file, validates, writes the file,
   * reloads and re-adds C2D engines. A `keys` block replaces the node's keys wholesale.
   * @param {OceanNode} nodeUri - The node URI / peerId / multiaddr.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer (a string auth token is rejected).
   * @param {Record<string, any>} config - Top-level config keys to set.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<Record<string, any>>} The node's reply.
   */
  public async setNodeConfig(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    config: Record<string, any>,
    signal?: AbortSignal
  ): Promise<Record<string, any>> {
    return this.getImpl(nodeUri).setNodeConfig(nodeUri, signerOrAuthToken, config, signal)
  }

  /**
   * @param detailed when true, requests the node's DETAILED status (adds `indexer`,
   * `c2dClusters`, `supportedSchemas`). Basic status (the default) stays cheap and returns
   * `indexer: []`. Mirrors ocean-node's `status` vs `detailedStatus` split.
   */
  public async getNodeStatus(
    nodeUri: OceanNode,
    signal?: AbortSignal,
    detailed: boolean = false
  ): Promise<NodeStatus> {
    // The impl signature is (nodeUri, signal, clientChallenge?, detailed). The public facade never
    // issues an OJ-03 challenge (only generateAuthToken does, directly on the impl), so clientChallenge
    // is omitted here and `detailed` is forwarded in the 4th slot.
    return this.getImpl(nodeUri).getNodeStatus(nodeUri, signal, undefined, detailed)
  }

  public async getNodeJobs(
    nodeUri: OceanNode,
    fromTimestamp?: number,
    signal?: AbortSignal
  ): Promise<NodeComputeJob[]> {
    return this.getImpl(nodeUri).getNodeJobs(nodeUri, fromTimestamp, signal)
  }

  /**
   * Queries indexed escrow events from a node. A public read — no auth is sent. Routes to HTTP
   * (`GET /api/services/escrow/events`) or P2P (GET_ESCROW_EVENTS) depending on the node target.
   * Returns a single page (default size 100, max 250 server-side); use `getAllEscrowEvents` to
   * walk every page.
   * @param {OceanNode} nodeUri - node HTTP endpoint, peerId or multiaddr
   * @param {EscrowEventsFilter} [filter] - optional equality / range filters and pagination
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<EscrowEventRecord[]>} the matching event rows, or [] on failure
   * @deprecated the node keeps this route as in 6.0.0; use `queryEscrowEvents`
   */
  public async getEscrowEvents(
    nodeUri: OceanNode,
    filter: EscrowEventsFilter = {},
    signal?: AbortSignal
  ): Promise<EscrowEventRecord[]> {
    return this.getImpl(nodeUri).getEscrowEvents(nodeUri, filter, signal)
  }

  /**
   * Like `getEscrowEvents` but transparently walks every page until a short page is returned.
   * Exact for `block`/`chainId` ranges (store-side); a very selective uint256 amount range can
   * still be incomplete, since the node applies a bounded scan per page.
   * @param {OceanNode} nodeUri - node HTTP endpoint, peerId or multiaddr
   * @param {EscrowEventsFilter} [filter] - optional equality / range filters and starting offset
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<EscrowEventRecord[]>} all matching event rows, or [] on failure
   * @deprecated it pages the deprecated `getEscrowEvents`; page `queryEscrowEvents`
   */
  public async getAllEscrowEvents(
    nodeUri: OceanNode,
    filter: EscrowEventsFilter = {},
    signal?: AbortSignal
  ): Promise<EscrowEventRecord[]> {
    const pageSize = Math.min(
      filter.size && filter.size >= 1 ? Math.floor(filter.size) : 250,
      250
    )
    const out: EscrowEventRecord[] = []
    let offset = filter.offset && filter.offset > 0 ? filter.offset : 0
    for (;;) {
      const page = await this.getEscrowEvents(
        nodeUri,
        { ...filter, offset, size: pageSize },
        signal
      )
      out.push(...page)
      if (page.length < pageSize) break
      offset += pageSize
    }
    return out
  }

  /**
   * Queries indexed subsidy-provider events from a node (6.1.0+), over HTTP or P2P. Throws on
   * failure; a node error keeps its status as `httpStatus` (501 = older node without the command).
   * @param {OceanNode} nodeUri - node HTTP endpoint, peerId or multiaddr
   * @param {SubsidyEventsFilter} [filter] - optional equality / range filters and pagination
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<SubsidyEventRecord[]>} the matching event rows; throws on failure
   */
  public async getSubsidyEvents(
    nodeUri: OceanNode,
    filter: SubsidyEventsFilter = {},
    signal?: AbortSignal
  ): Promise<SubsidyEventRecord[]> {
    return this.getImpl(nodeUri).getSubsidyEvents(nodeUri, filter, signal)
  }

  /**
   * Queries the indexed subsidy-provider registry from a node (6.1.0+), over HTTP or P2P.
   * Throws on failure; a node error keeps its status as `httpStatus`.
   * @param {OceanNode} nodeUri - node HTTP endpoint, peerId or multiaddr
   * @param {SubsidyProvidersFilter} [filter] - optional equality filters and pagination
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<SubsidyProviderRecord[]>} the matching provider rows; throws on failure
   */
  public async getSubsidyProviders(
    nodeUri: OceanNode,
    filter: SubsidyProvidersFilter = {},
    signal?: AbortSignal
  ): Promise<SubsidyProviderRecord[]> {
    return this.getImpl(nodeUri).getSubsidyProviders(nodeUri, filter, signal)
  }

  /**
   * Returns the live per-node resource metrics snapshot. Routes to HTTP (`GET /nodeMetrics`)
   * or P2P (GET_NODE_METRICS command) depending on the node target.
   * @param {OceanNode} nodeUri - node HTTP endpoint, peerId or multiaddr
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<NodeMetricsSnapshot | null>} the snapshot, or null if unavailable
   */
  public async getNodeMetrics(
    nodeUri: OceanNode,
    signal?: AbortSignal
  ): Promise<NodeMetricsSnapshot | null> {
    return this.getImpl(nodeUri).getNodeMetrics(nodeUri, signal)
  }

  /**
   * Returns the hourly per-node resource history. Bounds are optional (epoch ms or ISO-8601).
   * Routes to HTTP (`GET /nodeMetrics/history`) or P2P (GET_NODE_METRICS_HISTORY command).
   * @param {OceanNode} nodeUri - node HTTP endpoint, peerId or multiaddr
   * @param {number | string} [startTime] - optional range start (epoch ms or ISO-8601)
   * @param {number | string} [stopTime] - optional range end (epoch ms or ISO-8601)
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<NodeMetricsHistoryResult | null>} the history, or null if unavailable
   */
  public async getNodeMetricsHistory(
    nodeUri: OceanNode,
    startTime?: number | string,
    stopTime?: number | string,
    signal?: AbortSignal
  ): Promise<NodeMetricsHistoryResult | null> {
    return this.getImpl(nodeUri).getNodeMetricsHistory(
      nodeUri,
      startTime,
      stopTime,
      signal
    )
  }

  public async setupP2P(config: P2PConfig): Promise<void> {
    return this.p2pProvider.setupP2P(config)
  }

  public getLibp2pNode() {
    return this.p2pProvider.getLibp2pNode()
  }

  /**
   * Stop the shared libp2p node: close connections and release the node, so nothing
   * keeps the process alive. Long-lived Node.js processes should call this on
   * shutdown. There is no relay reservation to release — ocean.js listens on nothing
   * and only ever *dials* through a relay. Safe to call when P2P was never started,
   * and safe to call twice.
   */
  public async stopP2P(): Promise<void> {
    return this.p2pProvider.stopP2P()
  }

  /** Alias for {@link stopP2P}. */
  public async dispose(): Promise<void> {
    return this.p2pProvider.dispose()
  }

  /**
   * Every peer this client knows about, with the state of the connection to it.
   *
   * `peerId` and `multiaddrs` are unchanged; the connection fields are added. They are
   * what tells a known peer apart from a reachable one — a peer can sit in the peer store
   * with three addresses and be unreachable, or be connected only over a circuit relay
   * that will cut the connection off after a byte budget.
   */
  public async getDiscoveredNodes(): Promise<
    Awaited<ReturnType<P2pProvider['getDiscoveredNodes']>>
  > {
    return this.p2pProvider.getDiscoveredNodes()
  }

  /**
   * Whether P2P can do anything, as opposed to whether it is switched on: routing-table
   * size, DHT mode, the peer store lifetimes the running node applies, and the resolution
   * lanes.
   *
   * The routing table is the one to read first. A DHT lookup against an empty table finds
   * nothing however many connections are open, because a connection to a peer that does
   * not speak the DHT protocol is not a place a walk can start.
   */
  public getP2pDiagnostics(): ReturnType<P2pProvider['getP2pDiagnostics']> {
    return this.p2pProvider.getP2pDiagnostics()
  }

  public async getMultiaddrFromPeerId(peerId: string): Promise<string> {
    return this.p2pProvider.getMultiaddrFromPeerId(peerId)
  }

  /**
   * Which tier answered each peer-address resolution — an open connection, the peer
   * store, or a DHT walk — plus cache hits, misses and invalidations.
   *
   * Read this to see whether the peer store is doing its job: an address now lives
   * there as long as the DHT provider record that names it, and the visible effect of
   * that should be resolutions moving out of the `dht` lane and into `peer-store`.
   */
  public getPeerResolutionStats(): Record<string, number> {
    return this.p2pProvider.getPeerResolutionStats()
  }

  /**
   * Forgets the cached addresses for a peer, so the next call to it resolves afresh.
   * Failed dials already do this; call it directly when something outside the library
   * knows a node has moved.
   */
  public invalidatePeerResolution(peerId: string): void {
    this.p2pProvider.invalidatePeerResolution(peerId)
  }

  public async createPersistentStorageBucket(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    payload: PersistentStorageCreateBucketRequest,
    signal?: AbortSignal
  ): Promise<PersistentStorageCreateBucketResponse> {
    return this.getImpl(nodeUri).createPersistentStorageBucket(
      nodeUri,
      signerOrAuthToken,
      payload,
      signal
    )
  }

  public async updatePersistentStorageBucket(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    // Accepts a bare `string | null` label for back-compat with the pre-sharing signature.
    update: PersistentStorageUpdateBucketRequest | string | null,
    signal?: AbortSignal
  ): Promise<PersistentStorageUpdateBucketResponse> {
    return this.getImpl(nodeUri).updatePersistentStorageBucket(
      nodeUri,
      signerOrAuthToken,
      bucketId,
      update,
      signal
    )
  }

  // List the paid-storage packs the node offers (public read; no auth).
  public async listPersistentStoragePacks(
    nodeUri: OceanNode,
    chainId?: number,
    signal?: AbortSignal
  ): Promise<PersistentStoragePacksResponse> {
    return this.getImpl(nodeUri).listPersistentStoragePacks(nodeUri, chainId, signal)
  }

  // Quote the escrow payment for a pack (new bucket when bucketId is omitted; renewal otherwise).
  public async initializePersistentStoragePayment(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    selection: PersistentStoragePackSelection,
    bucketId?: string,
    signal?: AbortSignal
  ): Promise<PersistentStoragePaymentQuote> {
    return this.getImpl(nodeUri).initializePersistentStoragePayment(
      nodeUri,
      signerOrAuthToken,
      selection,
      bucketId,
      signal
    )
  }

  // Renew/upgrade a bucket by paying for a pack again (owner only; escrow must be funded first).
  public async payPersistentStorageBucket(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    selection: PersistentStoragePackSelection,
    signal?: AbortSignal
  ): Promise<PersistentStorageCreateBucketResponse> {
    return this.getImpl(nodeUri).payPersistentStorageBucket(
      nodeUri,
      signerOrAuthToken,
      bucketId,
      selection,
      signal
    )
  }

  public async getPersistentStorageBuckets(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    owner: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageBucket[]> {
    return this.getImpl(nodeUri).getPersistentStorageBuckets(
      nodeUri,
      signerOrAuthToken,
      owner,
      signal
    )
  }

  public async listPersistentStorageFiles(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageFileEntry[]> {
    return this.getImpl(nodeUri).listPersistentStorageFiles(
      nodeUri,
      signerOrAuthToken,
      bucketId,
      signal
    )
  }

  public async getPersistentStorageFileObject(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageObject> {
    return this.getImpl(nodeUri).getPersistentStorageFileObject(
      nodeUri,
      signerOrAuthToken,
      bucketId,
      fileName,
      signal
    )
  }

  public async uploadPersistentStorageFile(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    content: P2PRequestBodyStream,
    signal?: AbortSignal
  ): Promise<PersistentStorageFileEntry> {
    return this.getImpl(nodeUri).uploadPersistentStorageFile(
      nodeUri,
      signerOrAuthToken,
      bucketId,
      fileName,
      content,
      signal
    )
  }

  public async deletePersistentStorageFile(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageDeleteFileResponse> {
    return this.getImpl(nodeUri).deletePersistentStorageFile(
      nodeUri,
      signerOrAuthToken,
      bucketId,
      fileName,
      signal
    )
  }

  /**
   * Downloads a file stored in a persistent-storage bucket, dispatching to the HTTP
   * or P2P transport based on `nodeUri`.
   * @param {OceanNode} nodeUri The provider target (HTTP URL, or peerId / multiaddr for P2P).
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken Signer, JWT auth token, or precomputed signature used to authenticate the request.
   * @param {string} bucketId The bucket holding the file.
   * @param {string} fileName The name of the file to download.
   * @param {number} [offset=0] Byte offset to resume the download from. Must be a non-negative safe integer. Over HTTP this becomes a `Range` request (server must answer 206 starting at `offset`); over P2P it is sent in the request payload.
   * @param {AbortSignal} [signal] Abort signal that cancels the download.
   * @return {Promise<ComputeResultStream>} An async-iterable stream of the file body starting at `offset`.
   */
  public async downloadPersistentStorageFile(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    offset: number = 0,
    signal?: AbortSignal
  ): Promise<ComputeResultStream> {
    return this.getImpl(nodeUri).downloadPersistentStorageFile(
      nodeUri,
      signerOrAuthToken,
      bucketId,
      fileName,
      offset,
      signal
    )
  }

  // ── Service on Demand ────────────────────────────────────────────────

  public async getServiceTemplates(
    nodeUri: OceanNode,
    chainId?: number,
    signal?: AbortSignal
  ): Promise<ServiceTemplatePublic[]> {
    return this.getImpl(nodeUri).getServiceTemplates(nodeUri, chainId, signal)
  }

  public async serviceStart(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    params: ServiceStartParams,
    signal?: AbortSignal
  ): Promise<ServiceJob[]> {
    const services = await this.getImpl(nodeUri).serviceStart(
      nodeUri,
      signerOrAuthToken,
      params,
      signal
    )
    const startedServices = Array.isArray(services) ? services : [services]
    startedServices.forEach((service) => {
      this.notifyIncentiveBackendServiceStarted(nodeUri, service).catch(() => {})
    })
    return services
  }

  public async serviceStop(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    signal?: AbortSignal
  ): Promise<ServiceJob[]> {
    return this.getImpl(nodeUri).serviceStop(
      nodeUri,
      signerOrAuthToken,
      serviceId,
      signal
    )
  }

  public async serviceExtend(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    additionalDuration: number,
    payment: ServicePayment,
    signal?: AbortSignal,
    subsidyProviders?: string[]
  ): Promise<ServiceJob[]> {
    return this.getImpl(nodeUri).serviceExtend(
      nodeUri,
      signerOrAuthToken,
      serviceId,
      additionalDuration,
      payment,
      signal,
      subsidyProviders
    )
  }

  public async serviceRestart(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    params?: ServiceRestartParams,
    signal?: AbortSignal
  ): Promise<ServiceJob[]> {
    const services = await this.getImpl(nodeUri).serviceRestart(
      nodeUri,
      signerOrAuthToken,
      serviceId,
      params,
      signal
    )
    // A restart can swap the model (dockerCmd) or the image/tag; patch the record when it does.
    if (
      params?.image !== undefined ||
      params?.tag !== undefined ||
      params?.dockerCmd !== undefined
    ) {
      this.notifyIncentiveBackendServiceRestarted(serviceId, params).catch(() => {})
    }
    return services
  }

  /**
   * Returns the caller's service jobs (userData stripped). Filter by `serviceId`,
   * or omit it to list all of the caller's services. Requires a signature.
   * @param {boolean} includeMetrics Owner-only runtime metrics (`runtimeMetrics`) on the
   *   returned service(s). This command is already authenticated, so metrics are included
   *   BY DEFAULT (omitted / `undefined`); pass `false` to opt out.
   */
  public async getServiceStatus(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId?: string,
    signal?: AbortSignal,
    includeMetrics?: boolean
  ): Promise<ServiceJob[]> {
    return this.getImpl(nodeUri).getServiceStatus(
      nodeUri,
      signerOrAuthToken,
      serviceId,
      signal,
      includeMetrics
    )
  }

  public async getServices(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    filters?: ServiceListFilters,
    signal?: AbortSignal
  ): Promise<ServiceJobListed[]> {
    return this.getImpl(nodeUri).getServices(nodeUri, signerOrAuthToken, filters, signal)
  }

  public async serviceGetStreamableLogs(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    since?: string,
    signal?: AbortSignal
  ): Promise<any> {
    return this.getImpl(nodeUri).serviceGetStreamableLogs(
      nodeUri,
      signerOrAuthToken,
      serviceId,
      since,
      signal
    )
  }

  /**
   * Downloads a service's /data/outputs as a zip, dispatching to the HTTP or P2P transport based
   * on `nodeUri`. Only for a service started without an output bucket (its results are in the
   * bucket otherwise); owner-only.
   *
   * - `index`: one of the zips the node took whenever a container of the service was removed
   *   (stop, expiry, restart, recovery), listed as `outputArchives` by getServiceStatus. Works in
   *   any status until the node's storage expiry deletes it; resumable with `offset`.
   * - `'live'`: a zip of the running container's /data/outputs, built as it is read — while the
   *   service is Running (or Error before teardown). Not resumable; files being written at that
   *   moment may come out partial.
   * @param {OceanNode} nodeUri The provider target (HTTP URL, or peerId / multiaddr for P2P).
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken Signer, JWT auth token, or precomputed signature used to authenticate the request.
   * @param {string} serviceId The service.
   * @param {number | 'live'} index An archive index, or `'live'`.
   * @param {number} [offset=0] Byte offset to resume an archive download from.
   * @param {AbortSignal} [signal] Abort signal that cancels the download.
   * @return {Promise<ComputeResultStream>} An async-iterable stream of the zip, starting at `offset`.
   */
  public async serviceGetResult(
    nodeUri: OceanNode,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    index: number | 'live',
    offset: number = 0,
    signal?: AbortSignal
  ): Promise<ComputeResultStream> {
    return this.getImpl(nodeUri).serviceGetResult(
      nodeUri,
      signerOrAuthToken,
      serviceId,
      index,
      offset,
      signal
    )
  }

  /**
   * @deprecated Use {@link getNodeConfig}, which signs internally — pass the credential
   * directly instead of a pre-signed payload:
   * `getNodeConfig(nodeUri, adminSignerOrAuthToken)`.
   */
  public async fetchConfig(
    nodeUri: OceanNode,
    payload: Record<string, any>
  ): Promise<any> {
    return this.p2pProvider.fetchConfig(nodeUri, payload)
  }

  /**
   * @deprecated Use {@link setNodeConfig}, which signs internally — pass the credential and
   * the config separately instead of a single pre-signed payload:
   * `setNodeConfig(nodeUri, adminSigner, { unsafeURLs: [] })`.
   */
  public async pushConfig(
    nodeUri: OceanNode,
    payload: Record<string, any>
  ): Promise<any> {
    return this.p2pProvider.pushConfig(nodeUri, payload)
  }
}
