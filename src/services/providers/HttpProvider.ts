import { isAddress } from 'ethers'
import { LoggerInstance } from '../../utils/Logger.js'
import { OceanNodeProviderError } from '../../utils/ProviderErrors.js'
import { redactSensitiveFields, buildCollectFeesParams } from '../../utils/General.js'
import {
  StorageObject,
  BucketMount,
  FileInfo,
  ComputeJob,
  ComputeOutput,
  ComputeAlgorithm,
  ComputeAsset,
  ComputeEnvironment,
  ProviderInitialize,
  ProviderComputeInitializeResults,
  UserCustomParameters,
  ComputeResourceRequest,
  ComputeJobMetadata,
  PolicyServerInitializeCommand,
  PolicyServerPassthroughCommand,
  dockerRegistryAuth,
  ComputeResultStream,
  NodeStatus,
  NodeComputeJob,
  NodeLogEntry,
  NodeAdminJobStatus,
  IndexingThreadAction,
  CollectFeesParams,
  CollectFeesResult,
  NodeMetricsSnapshot,
  NodeMetricsHistoryResult,
  PersistentStorageBucket,
  PersistentStorageCreateBucketRequest,
  PersistentStorageCreateBucketResponse,
  PersistentStorageDeleteFileResponse,
  PersistentStorageFileEntry,
  PersistentStorageObject,
  PersistentStoragePacksResponse,
  PersistentStoragePackSelection,
  PersistentStoragePaymentQuote,
  PersistentStorageUpdateBucketRequest,
  PersistentStorageUpdateBucketResponse,
  ServiceJob,
  ServiceJobListed,
  ServiceListFilters,
  ServiceRestartParams,
  ServiceTemplatePublic,
  ServiceStartParams,
  ServiceUserData,
  ServicePayment,
  SignerOrAuthTokenOrSignatureOrSignatureFunction,
  SignerOrSignatureFunction,
  CompleteSignature,
  EscrowEventRecord,
  EscrowEventsFilter,
  SearchQuery,
  QueryItem,
  QueryResult,
  SubsidyEventRecord,
  SubsidyEventsFilter,
  SubsidyProviderRecord,
  SubsidyProvidersFilter
} from '../../@types/index.js'
import { PROTOCOL_COMMANDS, AuthTokenOptions } from '../../@types/Provider.js'
import { type DDO, type ValidateMetadata } from '@oceanprotocol/ddo-js'
import { eciesencrypt } from '../../utils/eciesencrypt.js'
import { prepareAuthTokenRequest, normalizeAuthTokenArgs } from '../../utils/AuthToken.js'
import {
  generateClientChallenge,
  resolveVerifiedIssuer
} from '../../utils/NodeIdentity.js'
import { responseBodyToAsyncIterable } from '../../utils/bytes.js'
import { assertServiceResultTarget } from './serviceResult.js'
import {
  getConsumerAddress,
  getSignature,
  getAuthorization,
  isAgentSignature,
  assertAdminSigner,
  signAuthTokenMessage,
  normalizeBucketUpdate
} from './BaseProvider.js'
import { type P2PRequestBodyStream } from './P2pProvider.js'

export class HttpProvider {
  protected getAuthorization(s: SignerOrAuthTokenOrSignatureOrSignatureFunction) {
    return getAuthorization(s)
  }

  // Strips any trailing slash(es) from nodeUri so a route can just be appended to it.
  private baseUrl(nodeUri: string): string {
    return nodeUri.replace(/\/+$/, '')
  }

  // `getNodeStatus` swallows a fetch AbortError into a null id, so when the signal has
  // already fired the missing-peerId branch would otherwise mask the cancellation behind
  // a generic error. Re-derive the abort from the signal and surface its reason instead.
  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw signal.reason ?? new Error('The operation was aborted.')
    }
  }

  private async getSignedCommandParams(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    command: string,
    signal?: AbortSignal
  ): Promise<CompleteSignature> {
    if (isAgentSignature(signerOrAuthToken)) {
      return {
        consumerAddress: signerOrAuthToken.consumerAddress,
        nonce: signerOrAuthToken.nonce,
        signature: signerOrAuthToken.signature
      }
    }
    if (typeof signerOrAuthToken === 'string') {
      return {
        consumerAddress: await getConsumerAddress(signerOrAuthToken),
        nonce: undefined,
        signature: undefined
      }
    }
    const consumerAddress = await getConsumerAddress(signerOrAuthToken)
    const nonce = ((await this.getNonce(nodeUri, consumerAddress, signal)) + 1).toString()
    // Bind the target node's peerId into the signed message (anti-replay): a signature made for
    // one node cannot be replayed against another. The node verifies every command this way.
    const issuerPeerId = (await this.getNodeStatus(nodeUri, signal))?.id
    if (!issuerPeerId) {
      this.throwIfAborted(signal)
      throw new Error('Could not resolve node peerId for signature.')
    }
    // Pass the already-resolved consumerAddress so the signed message and the submitted address
    // cannot diverge if the credential's address is mutated during the awaits above.
    const signature = await getSignature(
      signerOrAuthToken,
      nonce,
      command,
      issuerPeerId,
      consumerAddress
    )
    if (!signature) throw new Error(`Could not sign ${command} request.`)
    return { consumerAddress, nonce, signature }
  }

  public async getNodeStatus(
    nodeUri: string,
    signal?: AbortSignal,
    // OJ-03 (plan §8.1): when provided, the node answers with `signedChallenge` proving it controls
    // its peerId. Backward compatible — omitted ⇒ today's response.
    clientChallenge?: string,
    detailed: boolean = false
  ): Promise<NodeStatus> {
    // The root endpoint is the HTTP alias of the `status` command (ocean-node #1622):
    // GET / returns the full node status object (id, publicKey, address, provider[], ...).
    // `?detailed=true` opts into the extended status (indexer + c2dClusters + supportedSchemas);
    // basic status (the default) returns `indexer: []` and never reads the node's metadata DB.
    // `?clientChallenge=…` opts into the OJ-03 identity proof — status moved to a GET (no body),
    // so the challenge that used to ride the POST body is now a query param.
    const params = new URLSearchParams()
    if (detailed) params.set('detailed', 'true')
    if (clientChallenge) params.set('clientChallenge', clientChallenge)
    const query = params.toString()
    const path = this.baseUrl(nodeUri) + '/' + (query ? `?${query}` : '')
    try {
      const response = await fetch(path, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
      if (!response?.ok) {
        throw new Error(`Node status request failed with HTTP ${response?.status}`)
      }
      return response.json()
    } catch (e) {
      LoggerInstance.error('getNodeStatus failed:', e)
      throw e
    }
  }

  public async getNodeJobs(
    nodeUri: string,
    fromTimestamp?: number,
    signal?: AbortSignal
  ): Promise<NodeComputeJob[]> {
    let url = this.baseUrl(nodeUri) + '/api/services/jobs/:job'
    if (fromTimestamp) url += `?fromTimestamp=${fromTimestamp}`
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
      if (response?.ok) {
        const data = await response.json()
        return Array.isArray(data?.jobs) ? data.jobs : []
      }
      return []
    } catch (e) {
      LoggerInstance.error('getNodeJobs failed:', e)
      return []
    }
  }

  /**
   * Returns the live per-node resource metrics snapshot via `GET /nodeMetrics`.
   * @param {string} nodeUri - node HTTP endpoint
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<NodeMetricsSnapshot | null>} the snapshot, or null if unavailable
   */
  public async getNodeMetrics(
    nodeUri: string,
    signal?: AbortSignal
  ): Promise<NodeMetricsSnapshot | null> {
    const url = this.baseUrl(nodeUri) + '/nodeMetrics'
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
      if (response?.ok) return response.json()
      return null
    } catch (e) {
      // A caller-driven cancellation is not a compatibility failure: surface it.
      if (signal?.aborted) throw e
      LoggerInstance.error('getNodeMetrics failed:', e)
      return null
    }
  }

  /**
   * Returns the hourly per-node resource history via `GET /nodeMetrics/history`.
   * @param {string} nodeUri - node HTTP endpoint
   * @param {number | string} startTime - optional range start (epoch ms or ISO-8601)
   * @param {number | string} stopTime - optional range end (epoch ms or ISO-8601)
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<NodeMetricsHistoryResult | null>} the history, or null if unavailable
   */
  public async getNodeMetricsHistory(
    nodeUri: string,
    startTime?: number | string,
    stopTime?: number | string,
    signal?: AbortSignal
  ): Promise<NodeMetricsHistoryResult | null> {
    let url = this.baseUrl(nodeUri) + '/nodeMetrics/history'
    const params = new URLSearchParams()
    if (startTime !== undefined) params.append('startTime', String(startTime))
    if (stopTime !== undefined) params.append('stopTime', String(stopTime))
    const query = params.toString()
    if (query) url += `?${query}`
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
      if (response?.ok) return response.json()
      return null
    } catch (e) {
      // A caller-driven cancellation is not a compatibility failure: surface it.
      if (signal?.aborted) throw e
      LoggerInstance.error('getNodeMetricsHistory failed:', e)
      return null
    }
  }

  /**
   * Queries indexed escrow events via the REST route `GET /api/services/escrow/events`.
   * Equality filters go on the query string; `ranges` are flattened to `<field>Min`/`<field>Max`.
   * The REST route reads only `min`/`max`, so any `gt`/`lt` bound is dropped (with a warning) —
   * use the P2P transport for exclusive bounds. A public read: no auth is sent.
   * @param {string} nodeUri - node HTTP endpoint
   * @param {EscrowEventsFilter} [filter] - optional equality / range filters and pagination
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<EscrowEventRecord[]>} the matching event rows, or [] on failure
   */
  public async getEscrowEvents(
    nodeUri: string,
    filter: EscrowEventsFilter = {},
    signal?: AbortSignal
  ): Promise<EscrowEventRecord[]> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(filter)) {
      if (value === undefined || value === null || key === 'ranges') continue
      params.set(key, String(value))
    }
    let droppedExclusiveBound = false
    for (const [field, range] of Object.entries(filter.ranges ?? {})) {
      if (range.min !== undefined) params.set(`${field}Min`, String(range.min))
      if (range.max !== undefined) params.set(`${field}Max`, String(range.max))
      if (range.gt !== undefined || range.lt !== undefined) droppedExclusiveBound = true
    }
    if (droppedExclusiveBound) {
      LoggerInstance.warn(
        'getEscrowEvents: gt/lt range bounds are not supported over HTTP (REST reads only min/max) and were ignored. Use the P2P transport for exclusive bounds.'
      )
    }
    let url = this.baseUrl(nodeUri) + '/api/services/escrow/events'
    const query = params.toString()
    if (query) url += `?${query}`
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
      if (response?.ok) {
        const data = await response.json()
        return Array.isArray(data) ? data : []
      }
      return []
    } catch (e) {
      // A caller-driven cancellation is not a compatibility failure: surface it.
      if (signal?.aborted) throw e
      LoggerInstance.error('getEscrowEvents failed:', e)
      return []
    }
  }

  /**
   * Queries indexed subsidy-provider events via REST (node 6.1.0+). `gt`/`lt` range bounds are
   * dropped with a warning: REST reads only `min`/`max`. Throws on failure, with `httpStatus`.
   * @param {string} nodeUri - node HTTP endpoint
   * @param {SubsidyEventsFilter} [filter] - optional equality / range filters and pagination
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<SubsidyEventRecord[]>} the matching event rows; throws on failure
   */
  public async getSubsidyEvents(
    nodeUri: string,
    filter: SubsidyEventsFilter = {},
    signal?: AbortSignal
  ): Promise<SubsidyEventRecord[]> {
    return this.getSubsidyRows(
      'getSubsidyEvents',
      nodeUri,
      '/api/query/subsidy/events',
      filter,
      signal
    )
  }

  /**
   * Queries the indexed subsidy-provider registry via REST (node 6.1.0+).
   * Throws on failure, with `httpStatus`.
   * @param {string} nodeUri - node HTTP endpoint
   * @param {SubsidyProvidersFilter} [filter] - optional equality filters and pagination
   * @param {AbortSignal} [signal] - optional abort signal to cancel the request
   * @return {Promise<SubsidyProviderRecord[]>} the matching provider rows; throws on failure
   */
  public async getSubsidyProviders(
    nodeUri: string,
    filter: SubsidyProvidersFilter = {},
    signal?: AbortSignal
  ): Promise<SubsidyProviderRecord[]> {
    return this.getSubsidyRows(
      'getSubsidyProviders',
      nodeUri,
      '/api/query/subsidy/providers',
      filter,
      signal
    )
  }

  private async getSubsidyRows(
    name: string,
    nodeUri: string,
    route: string,
    filter: SubsidyEventsFilter | SubsidyProvidersFilter,
    signal?: AbortSignal
  ): Promise<any[]> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(filter)) {
      if (value === undefined || value === null || key === 'ranges') continue
      params.set(key, String(value))
    }
    let droppedExclusiveBound = false
    const ranges = (filter as SubsidyEventsFilter).ranges ?? {}
    for (const [field, range] of Object.entries(ranges)) {
      if (range.min !== undefined) params.set(`${field}Min`, String(range.min))
      if (range.max !== undefined) params.set(`${field}Max`, String(range.max))
      if (range.gt !== undefined || range.lt !== undefined) droppedExclusiveBound = true
    }
    if (droppedExclusiveBound) {
      LoggerInstance.warn(
        `${name}: gt/lt range bounds are not supported over HTTP (REST reads only min/max) and were ignored. Use the P2P transport for exclusive bounds.`
      )
    }
    let url = this.baseUrl(nodeUri) + route
    const query = params.toString()
    if (query) url += `?${query}`
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal
    })
    if (!response?.ok) throw await this.toProviderError(response)
    const data = await response.json()
    if (!Array.isArray(data)) throw new Error(`${name}: the node reply is not an array`)
    return data
  }

  /**
   * Returns the node public key
   * @return {string} The node public key
   */
  private async getNodePublicKey(nodeUri: string): Promise<string> {
    const status = await this.getNodeStatus(nodeUri)
    if (!status?.publicKey) {
      throw new Error('Node status did not include a publicKey; cannot encrypt payload.')
    }
    return status.publicKey
  }

  /**
   * Get current nonce from the provider.
   * @param {string} nodeUri provider uri address
   * @param {string} consumerAddress Publisher address
   * @param {AbortSignal} signal abort signal
   * @return {Promise<string>} urlDetails
   */
  public async getNonce(
    nodeUri: string,
    consumerAddress: string,
    signal?: AbortSignal
  ): Promise<number> {
    const path = this.baseUrl(nodeUri) + '/api/services/nonce'
    try {
      const response = await fetch(path + `?userAddress=${consumerAddress}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
      const { nonce } = await response.json()
      const sanitizedNonce = !nonce || nonce === null ? 0 : Number(nonce)
      return sanitizedNonce
    } catch (e) {
      LoggerInstance.error(e)
      throw new Error(e.message)
    }
  }

  /**
   * Encrypt data using the Provider's own symmetric key
   * @param {string} data data in json format that needs to be sent , it can either be a DDO or a File array
   * @param {number} chainId network's id so provider can choose the corresponding Signer object
   * @param {string} nodeUri provider uri address
   * @param {AbortSignal} signal abort signal
   * @return {Promise<string>} urlDetails
   */
  public async encrypt(
    data: any,
    chainId: number,
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    policyServer?: any,
    signal?: AbortSignal
  ): Promise<string> {
    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.ENCRYPT,
      signal
    )

    let path = this.baseUrl(nodeUri) + '/api/services/encrypt' + `?chainId=${chainId}`
    if (nonce) path += `&nonce=${nonce}`
    if (consumerAddress) path += `&consumerAddress=${consumerAddress}`
    if (signature) path += `&signature=${signature}`

    try {
      const response = await fetch(path, {
        method: 'POST',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/octet-stream' },
        signal
      })
      return await response.text()
    } catch (e) {
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }
  }

  /**
   * Get file details for a given DID and service ID.
   * @param {string} did - The DID to check.
   * @param {string} serviceId - The service ID to check.
   * @param {string} nodeUri - The URI of the provider.
   * @param {boolean} [withChecksum=false] - Whether or not to include a checksum.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<FileInfo[]>} A promise that resolves with an array of file info objects.
   */
  public async checkDidFiles(
    did: string,
    serviceId: string,
    nodeUri: string,
    withChecksum: boolean = false,
    signal?: AbortSignal
  ): Promise<FileInfo[]> {
    const args = { did, serviceId, checksum: withChecksum }
    const files: FileInfo[] = []
    const path = this.baseUrl(nodeUri) + '/api/services/fileInfo'
    let response
    try {
      response = await fetch(path, {
        method: 'POST',
        body: JSON.stringify(args),
        headers: { 'Content-Type': 'application/json' },
        signal
      })
    } catch (e) {
      LoggerInstance.error('File info call failed: ')
      LoggerInstance.error(e)
      throw new Error(e)
    }
    if (response?.ok) {
      const results: FileInfo[] = await response.json()
      for (const result of results) {
        files.push(result)
      }
      return files
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'File info call failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /**
   * Get File details (if possible)
   * @param {StorageObject} file one of the supported file structures
   * @param {string} nodeUri uri of the provider that will be used to check the file
   * @param {boolean} [withChecksum=false] - Whether or not to include a checksum.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<FileInfo[]>} A promise that resolves with an array of file info objects.
   */
  public async getFileInfo(
    file: StorageObject,
    nodeUri: string,
    withChecksum: boolean = false,
    signal?: AbortSignal
  ): Promise<FileInfo[]> {
    const args = { ...file, checksum: withChecksum }
    const files: FileInfo[] = []
    const path = this.baseUrl(nodeUri) + '/api/services/fileInfo'
    let response
    try {
      response = await fetch(path, {
        method: 'POST',
        body: JSON.stringify(args),
        headers: { 'Content-Type': 'application/json' },
        signal
      })
    } catch (e) {
      LoggerInstance.error('File info call failed: ')
      LoggerInstance.error(e)
      throw new Error(e)
    }
    if (response?.ok) {
      const results: FileInfo[] = await response.json()
      for (const result of results) {
        files.push(result)
      }
      return files
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'File info call failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /**
   * Returns compute environments from a provider.
   * @param {string} nodeUri - The URI of the provider.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<ComputeEnvironment[]>} A promise that resolves with compute environments.
   */
  public async getComputeEnvironments(
    nodeUri: string,
    signal?: AbortSignal
  ): Promise<ComputeEnvironment[]> {
    const path = this.baseUrl(nodeUri) + '/api/services/computeEnvironments'
    let response
    try {
      response = await fetch(path, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Fetch compute env failed: ')
      LoggerInstance.error(e)
      throw new Error(e)
    }
    if (response?.ok) {
      const result = response.json()
      return result
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Fetch compute env failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /**
   * Initializes the provider for a service request.
   * @param {string} did - The asset DID .
   * @param {string} serviceId - The asset service ID.
   * @param {number} fileIndex - The file index.
   * @param {string} consumerAddress - The consumer address.
   * @param {string} nodeUri - The URI of the provider.
   * @param {AbortSignal} [signal] - The abort signal if any.
   * @param {UserCustomParameters} [userCustomParameters] - The custom parameters if any.
   * @param {string} [computeEnv] - The compute environment if any.
   * @param {number} [validUntil] - The validity time if any.
   * @returns {Promise<ProviderInitialize>} A promise that resolves with ProviderInitialize response.
   */
  public async initialize(
    did: string,
    serviceId: string,
    fileIndex: number,
    consumerAddress: string,
    nodeUri: string,
    signal?: AbortSignal,
    userCustomParameters?: UserCustomParameters,
    computeEnv?: string,
    validUntil?: number
  ): Promise<ProviderInitialize> {
    let initializeUrl = this.baseUrl(nodeUri) + '/api/services/initialize'
    initializeUrl += `?documentId=${did}`
    initializeUrl += `&serviceId=${serviceId}`
    initializeUrl += `&fileIndex=${fileIndex}`
    initializeUrl += `&consumerAddress=${consumerAddress}`
    if (userCustomParameters)
      initializeUrl += '&userdata=' + encodeURI(JSON.stringify(userCustomParameters))
    if (computeEnv) initializeUrl += '&environment=' + encodeURI(computeEnv)
    if (validUntil) initializeUrl += '&validUntil=' + validUntil
    let response
    try {
      response = await fetch(initializeUrl, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Provider initialized failed: ')
      LoggerInstance.error(e)
      throw new Error(`Provider initialize failed url: ${initializeUrl} `)
    }
    if (response?.status === 200) {
      const results: ProviderInitialize = await response.json()
      return results
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Provider initialized failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /** Initializes the provider for a compute request.
   * @param {ComputeAsset[]} assets The datasets array to initialize compute request.
   * @param {ComputeAlgorithmber} algorithm The algorithm to use.
   * @param {string} computeEnv The compute environment.
   * @param {string} token The payment token address.
   * @param {number} validUntil  The job expiration date.
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthToken} signerOrAuthToken Signer or auth token
   * @param {ComputeResourceRequest[]} resources The resources to start compute job with.
   * @param {number} chainId The chain used to do payments
   * @param {any} policyServer Policy server data.
   * @param {AbortSignal} signal abort signal
   * @param {dockerRegistryAuth} dockerRegistryAuth Docker registry authentication data.
   * @return {Promise<ProviderComputeInitialize>} ProviderComputeInitialize data
   */
  public async initializeCompute(
    assets: ComputeAsset[],
    algorithm: ComputeAlgorithm,
    computeEnv: string,
    token: string,
    validUntil: number,
    nodeUri: string,
    consumerAddress: string,
    resources: ComputeResourceRequest[],
    chainId: number,
    policyServer?: any,
    signal?: AbortSignal,
    queueMaxWaitTime?: number,
    dockerRegistryAuthData?: dockerRegistryAuth,
    output?: ComputeOutput
  ): Promise<ProviderComputeInitializeResults> {
    const initializeUrl = this.baseUrl(nodeUri) + '/api/services/initializeCompute'

    const providerData: Record<string, any> = {
      datasets: assets,
      algorithm,
      environment: computeEnv,
      payment: {
        chainId,
        token,
        resources
      },
      maxJobDuration: validUntil,
      consumerAddress
    }
    if (policyServer) providerData.policyServer = policyServer
    if (queueMaxWaitTime) providerData.queueMaxWaitTime = queueMaxWaitTime
    if (dockerRegistryAuthData) {
      const nodeKey = await this.getNodePublicKey(nodeUri)
      if (nodeKey) {
        providerData.encryptedDockerRegistryAuth = eciesencrypt(
          nodeKey,
          JSON.stringify(dockerRegistryAuthData)
        )
      }
    }
    if (output) {
      const nodeKey = await this.getNodePublicKey(nodeUri)
      if (nodeKey) providerData.output = eciesencrypt(nodeKey, JSON.stringify(output))
    }

    let response
    try {
      response = await fetch(initializeUrl, {
        method: 'POST',
        body: JSON.stringify(providerData),
        headers: {
          'Content-Type': 'application/json'
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Initialize compute failed: ')
      LoggerInstance.error(e)
      throw new Error(`ComputeJob cannot be initialized: ${e.message}.`)
    }
    if (response?.ok) {
      const params = await response.json()
      return params
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Initialize compute failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    LoggerInstance.error(
      'Payload was:',
      JSON.stringify(redactSensitiveFields(providerData))
    )
    throw new OceanNodeProviderError(resolvedResponse, response.status)
  }

  /**
   * Gets the download URL.
   * @param {string} did - The DID.
   * @param {string} serviceId - The service ID.
   * @param {number} fileIndex - The file index.
   * @param {string} transferTxId - The transfer transaction ID.
   * @param {string} nodeUri - The provider URI.
   * @param {SignerOrAuthToken} signerOrAuthToken - The signer or auth token.
   * @param {any} policyServer Policy server data.
   * @param {UserCustomParameters} userCustomParameters - The user custom parameters.
   * @returns {Promise<any>} The download URL.
   */
  /**
   * @param {AbortSignal} signal Cancels the nonce round-trip. No download is performed
   *   here — the return value is a URL the caller fetches itself — but building that URL
   *   from a `Signer` requires a nonce from the node, and that request was uncancellable.
   */
  public async getDownloadUrl(
    did: string,
    serviceId: string,
    fileIndex: number,
    transferTxId: string,
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    policyServer?: any,
    userCustomParameters?: UserCustomParameters,
    signal?: AbortSignal
  ): Promise<any> {
    const downloadUrl = this.baseUrl(nodeUri) + '/api/services/download'
    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.DOWNLOAD,
      signal
    )
    let consumeUrl = downloadUrl
    consumeUrl += `?fileIndex=${fileIndex}`
    consumeUrl += `&documentId=${did}`
    consumeUrl += `&transferTxId=${transferTxId}`
    consumeUrl += `&serviceId=${serviceId}`
    if (consumerAddress) consumeUrl += `&consumerAddress=${consumerAddress}`
    if (nonce) consumeUrl += `&nonce=${nonce}`
    if (signature) consumeUrl += `&signature=${signature}`
    if (policyServer) {
      consumeUrl += '&policyServer=' + encodeURI(JSON.stringify(policyServer))
    }

    if (userCustomParameters)
      consumeUrl += '&userdata=' + encodeURI(JSON.stringify(userCustomParameters))
    return consumeUrl
  }

  /** Instruct the provider to start a PAYED compute job
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthToken} signerOrAuthToken The consumer signer object or auth token.
   * @param {string} computeEnv The compute environment.
   * @param {ComputeAsset} datasets The dataset to start compute on + additionalDatasets (the additional datasets if that is the case)
   * @param {ComputeAlgorithm} algorithm The algorithm to start compute with.
   * @param {number} maxJobDuration The compute job max execution time.
   * @param {string} token The token address for compute payment.
   * @param {ComputeResourceRequest} resources The resources to start compute job with.
   * @param {chainId} chainId The chain used to do payments
   * @param {ComputeJobMetadata} metadata The compute job metadata. Additional metadata to be stored in the database.
   * @param {ComputeOutput} output The compute job output settings.
   * @param {any} policyServer Policy server data.
   * @param {AbortSignal} signal abort signal
   * @param {number} queueMaxWaitTime Maximum time in seconds to wait in the compute queue if resources are not available
   * @param {dockerRegistryAuth} dockerRegistryAuth Docker registry authentication data.
   * @param {string} outputBucketId Persistent-storage bucket id to store job results in, mounted at /data/outputs. Mutually exclusive with output.
   * @param {string[]} subsidyProviders Optional consumer-selected subsidy provider addresses; resolved tri-state by the node (omit = node default, [] = none, populated = only these). See ocean-node #1485.
   * @return {Promise<ComputeJob | ComputeJob[]>} The compute job or jobs.
   */
  public async computeStart(
    nodeUri: string,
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
    const computeStartUrl = this.baseUrl(nodeUri) + '/api/services/compute'

    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.COMPUTE_START,
      signal
    )
    const payload = Object()
    payload.consumerAddress = consumerAddress
    payload.signature = signature
    payload.nonce = nonce
    payload.environment = computeEnv
    payload.maxJobDuration = maxJobDuration
    payload.resources = resources
    // kept for backwards compatibility (tests running against existing provider)
    payload.dataset = datasets[0]
    // new field for C2D v2
    payload.datasets = datasets
    payload.algorithm = algorithm
    payload.chainId = chainId
    payload.payment = {
      chainId,
      token,
      maxJobDuration,
      resources
    }
    if (dockerRegistryAuth) {
      const nodeKey = await this.getNodePublicKey(nodeUri)
      if (nodeKey) {
        payload.encryptedDockerRegistryAuth = eciesencrypt(
          nodeKey,
          JSON.stringify(dockerRegistryAuth)
        )
      }
    }
    if (resources) payload.resources = resources
    if (metadata) payload.metadata = metadata
    if (additionalViewers) payload.additionalViewers = additionalViewers
    if (output) {
      const nodeKey = await this.getNodePublicKey(nodeUri)
      if (nodeKey) {
        payload.output = eciesencrypt(nodeKey, JSON.stringify(output))
      }
    }
    if (outputBucketId) payload.outputBucketId = outputBucketId
    if (buckets) payload.buckets = buckets
    if (subsidyProviders) payload.subsidyProviders = subsidyProviders
    if (policyServer) payload.policyServer = policyServer
    if (queueMaxWaitTime) payload.queueMaxWaitTime = queueMaxWaitTime
    let response
    try {
      const authHeader = this.getAuthorization(signerOrAuthToken)
      response = await fetch(computeStartUrl, {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Compute start failed:')
      LoggerInstance.error(e)
      LoggerInstance.error('Payload was:', redactSensitiveFields(payload))
      throw new Error('HTTP request failed calling Provider')
    }
    if (response?.ok) {
      const params = await response.json()
      return params
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Compute start failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    LoggerInstance.error('Payload was:', redactSensitiveFields(payload))
    throw new OceanNodeProviderError(resolvedResponse, response.status)
  }

  /** Instruct the provider to start a FREE compute job
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthToken} signerOrAuthToken The consumer signer object or auth token.
   * @param {string} computeEnv The compute environment.
   * @param {ComputeAsset} datasets The dataset to start compute on + additionalDatasets (the additional datasets if that is the case)
   * @param {ComputeAlgorithm} algorithm The algorithm to start compute with.
   * @param {ComputeResourceRequest} resources The resources to start compute job with.
   * @param {ComputeJobMetadata} metadata The compute job metadata. Additional metadata to be stored in the database.
   * @param {ComputeOutput} output The compute job output settings.
   * @param {any} policyServer Policy server data.
   * @param {AbortSignal} signal abort signal
   * @param {number} queueMaxWaitTime Maximum time in seconds to wait in the compute queue if resources are not available
   * @param {dockerRegistryAuth} dockerRegistryAuth Docker registry authentication data.
   * @param {string} outputBucketId Persistent-storage bucket id to store job results in, mounted at /data/outputs. Mutually exclusive with output.
   * @return {Promise<ComputeJob | ComputeJob[]>} The compute job or jobs.
   */
  public async freeComputeStart(
    nodeUri: string,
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
    const computeStartUrl = this.baseUrl(nodeUri) + '/api/services/freeCompute'

    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.FREE_COMPUTE_START,
      signal
    )
    const payload = Object()
    payload.consumerAddress = consumerAddress
    payload.signature = signature
    payload.nonce = nonce
    payload.environment = computeEnv
    payload.resources = resources
    // kept for backwards compatibility (tests running against existing provider)
    payload.dataset = datasets[0]
    // new field for C2D v2
    payload.datasets = datasets
    payload.algorithm = algorithm
    if (metadata) payload.metadata = metadata
    if (additionalViewers) payload.additionalViewers = additionalViewers
    if (dockerRegistryAuth) {
      const nodeKey = await this.getNodePublicKey(nodeUri)
      if (nodeKey) {
        payload.encryptedDockerRegistryAuth = eciesencrypt(
          nodeKey,
          JSON.stringify(dockerRegistryAuth)
        )
      }
    }
    if (output) {
      const nodeKey = await this.getNodePublicKey(nodeUri)
      if (nodeKey) {
        payload.output = eciesencrypt(nodeKey, JSON.stringify(output))
      }
    }
    if (outputBucketId) payload.outputBucketId = outputBucketId
    if (buckets) payload.buckets = buckets

    if (policyServer) payload.policyServer = policyServer
    if (queueMaxWaitTime) payload.queueMaxWaitTime = queueMaxWaitTime
    let response
    try {
      const authHeader = this.getAuthorization(signerOrAuthToken)
      response = await fetch(computeStartUrl, {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Compute start failed:')
      LoggerInstance.error(e)
      LoggerInstance.error('Payload was:', redactSensitiveFields(payload))
      throw new Error('HTTP request failed calling Provider')
    }
    if (response?.ok) {
      const params = await response.json()
      return params
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Compute start failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    LoggerInstance.error('Payload was:', redactSensitiveFields(payload))
    throw new OceanNodeProviderError(resolvedResponse, response.status)
  }

  /**
   * @param nodeUri provider URL
   * @param signerOrAuthToken signer or auth token
   * @param jobId jobId
   * @param signal abort signal
   * @returns logs response
   */
  public async computeStreamableLogs(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    signal?: AbortSignal
  ): Promise<any> {
    const computeStreamableLogs =
      this.baseUrl(nodeUri) + '/api/services/computeStreamableLogs'
    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.COMPUTE_GET_STREAMABLE_LOGS,
      signal
    )

    let url = `?jobId=${jobId}`
    if (consumerAddress) url += `&consumerAddress=${consumerAddress}`
    if (signature) url += `&signature=${signature}`
    if (nonce) url += `&nonce=${nonce}`

    let response
    try {
      const authHeader = this.getAuthorization(signerOrAuthToken)
      response = await fetch(computeStreamableLogs + url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('computeStreamableLogs failed:')
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }
    if (response?.ok || response?.status === 200) {
      return responseBodyToAsyncIterable(response.body)
    }
    LoggerInstance.error(
      'computeStreamableLogs failed: ',
      response.status,
      response.statusText,
      await response.json()
    )
    return null
  }

  /** Instruct the provider to Stop the execution of a to stop a compute job.
   * @param {string} jobId the compute job id
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthToken} signerOrAuthToken The consumer signer or auth token.
   * @param {string} agreementId The agreement id.
   * @param {AbortSignal} signal abort signal
   * @return {Promise<ComputeJob | ComputeJob[]>}
   */
  public async computeStop(
    jobId: string,
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    agreementId?: string,
    signal?: AbortSignal
  ): Promise<ComputeJob | ComputeJob[]> {
    const computeStopUrl = this.baseUrl(nodeUri) + '/api/services/compute'

    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.COMPUTE_STOP,
      signal
    )
    const queryParams = new URLSearchParams()
    if (consumerAddress) queryParams.set('consumerAddress', consumerAddress)
    if (nonce) queryParams.set('nonce', nonce)
    if (signature) queryParams.set('signature', signature)
    queryParams.set('jobId', jobId)

    if (agreementId) queryParams.set('agreementId', agreementId)

    const queryString = queryParams.toString()
    if (!queryString) return null
    let response
    try {
      const authHeader = this.getAuthorization(signerOrAuthToken)
      response = await fetch(computeStopUrl + '?' + queryString, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Compute stop failed:')
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }

    if (response?.ok) {
      const params = await response.json()
      return params
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Compute stop failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /** Get compute status for a specific jobId/documentId/owner.
   * @param {string} nodeUri The URI of the provider we want to query
   * @param {string} consumerAddress The consumer ethereum address
   * @param {string} jobId The ID of a compute job.
   * @param {string} agreementId The ID of the service agreement (tx id)
   * @param {AbortSignal} signal abort signal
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
   * @return {Promise<NodeComputeJob | NodeComputeJob[]>}
   */
  public async computeStatus(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId?: string,
    agreementId?: string,
    signal?: AbortSignal,
    includeMetrics?: boolean
  ): Promise<NodeComputeJob | NodeComputeJob[]> {
    const computeStatusUrl = this.baseUrl(nodeUri) + '/api/services/compute'
    let consumerAddress: string
    let nonce: string
    let signature: string
    if (includeMetrics === true) {
      ;({ consumerAddress, nonce, signature } = await this.getSignedCommandParams(
        nodeUri,
        signerOrAuthToken,
        PROTOCOL_COMMANDS.COMPUTE_GET_STATUS,
        signal
      ))
    } else {
      consumerAddress = await getConsumerAddress(signerOrAuthToken)
    }

    let url = `?consumerAddress=${consumerAddress}`
    url += (agreementId && `&agreementId=${agreementId}`) || ''
    url += (jobId && `&jobId=${jobId}`) || ''
    url += includeMetrics !== undefined ? `&includeMetrics=${includeMetrics}` : ''
    url += nonce ? `&nonce=${nonce}` : ''
    url += signature ? `&signature=${signature}` : ''

    let response
    try {
      const authHeader = this.getAuthorization(signerOrAuthToken)
      response = await fetch(computeStatusUrl + url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Get compute status failed')
      LoggerInstance.error(e)
      throw new Error(e)
    }
    if (response?.ok) {
      const params = await response.json()
      return params
    }
    LoggerInstance.error(
      'Get compute status failed:',
      response.status,
      response.statusText
    )
    if (response?.ok) {
      const params = await response.json()
      return params
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Get compute status failed:',
      response.status,
      response.statusText,
      resolvedResponse
    )
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /** Get compute result url
   * @param {string} nodeUri The URI of the provider we want to query
   * @param {SignerOrAuthToken} signerOrAuthToken signer or auth token
   * @param {string} jobId The ID of a compute job.
   * @param {number} index Result index
   * @param {AbortSignal} signal Cancels the nonce round-trip. This method is often
   *   described as pure string assembly, and that is only true when a token or a
   *   pre-made signature is supplied: given a `Signer` it fetches a nonce from the node
   *   first, and that request had no cancellation at all.
   * @return {Promise<string>}
   */
  public async getComputeResultUrl(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    index: number,
    signal?: AbortSignal
  ): Promise<string> {
    const isAuthToken = typeof signerOrAuthToken === 'string'
    const computeResultUrl = this.baseUrl(nodeUri) + '/api/services/computeResult'

    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.COMPUTE_GET_RESULT,
      signal
    )
    let resultUrl = computeResultUrl
    resultUrl += `?consumerAddress=${consumerAddress}`
    resultUrl += `&jobId=${jobId}`
    resultUrl += `&index=${index.toString()}`
    if (!isAuthToken) {
      resultUrl += `&nonce=${nonce}`
      resultUrl += `&signature=${signature}`
    }
    return resultUrl
  }

  /**
   * @param {AbortSignal} signal Cancels the whole operation: the nonce round-trip, the
   *   request, and the response body. Aborting mid-transfer makes the returned iterable
   *   throw rather than end quietly, so a partially read result is never mistaken for a
   *   complete one.
   */
  public async getComputeResult(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    index: number,
    offset: number = 0,
    signal?: AbortSignal
  ): Promise<ComputeResultStream> {
    const resultUrl = await this.getComputeResultUrl(
      nodeUri,
      signerOrAuthToken,
      jobId,
      index,
      signal
    )
    if (!resultUrl) throw new Error('Could not retrieve compute result URL')
    const response = await fetch(resultUrl, {
      headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
      signal
    })
    if (!response.ok)
      throw new Error(`Failed to fetch compute result: ${response.status}`)
    return responseBodyToAsyncIterable(response.body)
  }

  /** Generates an auth token.
   *
   * By default (plan §10.1) this now mints a **node-scoped v2 token** proving the issuer identity
   * first (OJ-03) and requiring an explicit `validUntil`. BREAKING: a call with no `options` (or
   * only a `signal`) now throws unless `validUntil` is supplied in `options`. Pass
   * `{ audience: 'any', validUntil }` to mint an unrestricted token (old behaviour).
   *
   * @param {Signer | SignatureFunction} consumer consumer Signer or SignatureFunction (e.g. an ERC-1271 smart account)
   * @param {string} nodeUri The URI of the provider we want to query
   * @param {AuthTokenOptions} [options] audience / scope / validUntil / allowUnverifiedIssuer.
   *        For backward compatibility an AbortSignal may be passed here instead.
   * @param {AbortSignal} [signal] abort signal
   * @return {Promise<string>}
   */
  public async generateAuthToken(
    consumer: SignerOrSignatureFunction,
    nodeUri: string,
    options?: AuthTokenOptions | AbortSignal,
    signal?: AbortSignal
  ): Promise<string> {
    // Backward compat: old call sites pass `(consumer, nodeUri, signal)`.
    const { opts, abortSignal } = normalizeAuthTokenArgs(options, signal)
    // Snapshot chainId before any await: the caller still holds `options`, and mutating its chainId
    // while the signing callback is pending must not retarget the request to a different chain.
    const chainId = opts?.chainId
    const consumerAddress = await getConsumerAddress(consumer)
    const url = this.baseUrl(nodeUri) + '/api/services/auth/token'
    const nonce = (
      (await this.getNonce(nodeUri, consumerAddress, abortSignal)) + 1
    ).toString()

    // OJ-03: fetch status WITH a fresh challenge and verify the issuer identity before signing.
    const clientChallenge = generateClientChallenge()
    const status = await this.getNodeStatus(nodeUri, abortSignal, clientChallenge)
    // getNodeStatus swallows a fetch AbortError into a null status; surface the real abort
    // reason before resolveVerifiedIssuer masks it as a generic verification failure.
    this.throwIfAborted(abortSignal)
    const issuerPeerId = await resolveVerifiedIssuer(status, clientChallenge, opts)

    const prepared = prepareAuthTokenRequest({
      consumerAddress,
      nonce,
      issuerPeerId,
      options: opts,
      maxTokenLifetime: status?.authTokenPolicy?.maxTokenLifetime
    })
    // A Signer keccak-pre-hashes via signRequest; a SignatureFunction (e.g. an ERC-1271 smart
    // account) signs the raw prepared message itself. signAuthTokenMessage dispatches on which.
    const signature = await signAuthTokenMessage(consumer, prepared.message)

    // chainId is NOT signed — the node uses it only to pick the RPC for the ERC-1271 check, which
    // it skips on the token path when no chainId is pinned. Required for a smart-account signer.
    const body =
      chainId !== undefined
        ? { ...prepared.body, signature, chainId }
        : { ...prepared.body, signature }

    try {
      const response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
        signal: abortSignal
      })

      if (!response?.ok) {
        throw new Error(
          `Failed to generate auth token: ${response.status} ${response.statusText}`
        )
      }
      const params = await response.json()
      return params?.token
    } catch (e) {
      LoggerInstance.error('Generate auth token failed:')
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }
  }

  /** Invalidates an auth token
   * @param {Signer | SignatureFunction} consumer consumer Signer or SignatureFunction (e.g. an ERC-1271 smart account)
   * @param {string} token The auth token to invalidate
   * @param {string} nodeUri The URI of the provider we want to query
   * @param {AbortSignal} signal abort signal
   * @return {Promise<{ success: boolean }>}
   */
  public async invalidateAuthToken(
    consumer: SignerOrSignatureFunction,
    token: string,
    nodeUri: string,
    signal?: AbortSignal,
    chainId?: number
  ): Promise<{ success: boolean }> {
    const consumerAddress = await getConsumerAddress(consumer)
    const url = this.baseUrl(nodeUri) + '/api/services/auth/token/invalidate'
    const nonce = ((await this.getNonce(nodeUri, consumerAddress, signal)) + 1).toString()

    // The node binds EVERY signed command's message to its own peerId (OJ-03), not just
    // createAuthToken. Resolve + verify the issuer peerId and include it in the signed message,
    // or the node reconstructs `address+nonce+command+peerId` and rejects our empty-peerId signature.
    const clientChallenge = generateClientChallenge()
    const status = await this.getNodeStatus(nodeUri, signal, clientChallenge)
    // getNodeStatus swallows a fetch AbortError into a null status; surface the real abort
    // reason before resolveVerifiedIssuer masks it as a generic verification failure.
    this.throwIfAborted(signal)
    const issuerPeerId = await resolveVerifiedIssuer(status, clientChallenge)

    const signature = await getSignature(
      consumer,
      nonce,
      PROTOCOL_COMMANDS.INVALIDATE_AUTH_TOKEN,
      issuerPeerId,
      consumerAddress
    )

    // chainId (unsigned) lets the node verify a smart-account ERC-1271 signature; omitted for EOAs.
    const body: Record<string, any> = {
      address: consumerAddress,
      signature,
      token,
      nonce
    }
    if (chainId !== undefined) body.chainId = chainId

    try {
      const response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
        signal
      })

      if (!response?.ok) {
        throw new Error(
          `Failed to invalidate auth token: ${response.status} ${response.statusText}`
        )
      }
      const params = await response.json()
      return params
    } catch (e) {
      LoggerInstance.error('Generate auth token failed:')
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }
  }

  /** Check for a valid provider at URL
   * @param {String} url provider uri address
   * @param {AbortSignal} signal abort signal
   * @return {Promise<boolean>} valid or not
   */
  public async isValidProvider(url: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal
      })
      if (response?.ok) {
        const params = await response.json()
        // Post #1622 the root endpoint returns the status shape, whose node ETH address
        // is `address`; older nodes used `providerAddress`/`providerAddresses`.
        if (
          params &&
          (params.address || params.providerAddress || params.providerAddresses)
        )
          return true
      }
      return false
    } catch (error) {
      LoggerInstance.error(`Error validating provider: ${error.message}`)
      return false
    }
  }

  /** Sends a PolicyServer request to node to be passthrough to PS
   * @param {string} nodeUri The provider URI.
   * @param {PolicyServerPassthroughCommand} request The request to be passed through to the Policy Server.
   * @param {AbortSignal} signal abort signal
   */
  public async PolicyServerPassthrough(
    nodeUri: string,
    request: PolicyServerPassthroughCommand,
    signal?: AbortSignal
  ): Promise<any> {
    // the node injects fields into this object, so it has to be a keyed object. arrays are
    // objects too, and would be forwarded as {"0":..,"1":..} with no action
    if (
      !request?.policyServerPassthrough ||
      typeof request.policyServerPassthrough !== 'object' ||
      Array.isArray(request.policyServerPassthrough)
    )
      throw new Error(
        'PolicyServerPassthrough failed: "policyServerPassthrough" must be an object.'
      )
    const initializeUrl = this.baseUrl(nodeUri) + '/api/services/PolicyServerPassthrough'

    let response
    try {
      response = await fetch(initializeUrl, {
        method: 'POST',
        body: JSON.stringify(request),
        headers: {
          'Content-Type': 'application/json'
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('PolicyServerPassthrough failed: ')
      LoggerInstance.error(e)
      throw new Error(`PolicyServerPassthrough failed: ${e.message}.`)
    }
    if (response?.ok) {
      const params = await response.json()
      return params
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'PolicyServerPassthrough failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    LoggerInstance.error('Payload was:', JSON.stringify(redactSensitiveFields(request)))
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /** Initialize Policy Server verification
   *
   * Authenticated exactly like `PolicyServerPassthrough`, but it is a distinct command, so
   * the signed message uses its own command string:
   * `consumerAddress + nonce + "PolicyServerInitialize"`. A signature is therefore scoped to
   * one endpoint and cannot be replayed against the other.
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken The consumer signer object, auth token or signature.
   * @param {PolicyServerInitializeCommand} request The request to be sent to the Policy Server.
   * @param {AbortSignal} signal abort signal
   */
  public async initializePSVerification(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    request: PolicyServerInitializeCommand,
    signal?: AbortSignal
  ): Promise<any> {
    if (!signerOrAuthToken)
      throw new Error(
        'initializePSVerification failed: a signer, auth token or signature is required.'
      )
    const initializeUrl = this.baseUrl(nodeUri) + '/api/services/initializePSVerification'

    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.POLICY_SERVER_INITIALIZE,
      signal
    )
    if (!isAddress(consumerAddress))
      throw new Error(
        `initializePSVerification failed: could not resolve a valid web3 "consumerAddress" (got "${consumerAddress}") from the supplied credential.`
      )
    const body = { ...request, consumerAddress, nonce, signature }
    const authHeader = this.getAuthorization(signerOrAuthToken)

    let response
    try {
      response = await fetch(initializeUrl, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('initializePSVerification failed: ')
      LoggerInstance.error(e)
      throw new Error(`initializePSVerification failed: ${e.message}.`)
    }
    if (response?.ok) {
      const params = await response.json()
      return params
    }
    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'initializePSVerification failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    LoggerInstance.error('Payload was:', JSON.stringify(redactSensitiveFields(body)))
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /**
   * Download node logs as an admin.
   * @param {string} nodeUri - The provider URI.
   * @param {Signer} signer - The admin signer.
   * @param {string} startTime - Start time (epoch ms) to get logs from.
   * @param {string} endTime - End time (epoch ms) to get logs to.
   * @param {number} [maxLogs] - Maximum number of logs to retrieve (default: 100, max: 1000).
   * @param {string} [moduleName] - Filter logs by module name.
   * @param {string} [level] - Filter logs by log level.
   * @param {number} [page] - Pagination page number.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<any>} The logs response body stream.
   */
  public async downloadNodeLogs(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    startTime: string,
    endTime: string,
    maxLogs?: number,
    moduleName?: string,
    level?: string,
    page?: number,
    signal?: AbortSignal
  ): Promise<NodeLogEntry[]> {
    const logsUrl = this.baseUrl(nodeUri) + '/logs'
    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.GET_LOGS,
      signal
    )
    const query = new URLSearchParams({ startTime, endTime })
    if (maxLogs) query.set('maxLogs', String(maxLogs))
    if (moduleName) query.set('moduleName', moduleName)
    if (level) query.set('level', level)
    if (page) query.set('page', String(page))
    const url = `${logsUrl}?${query.toString()}`

    let response
    try {
      const authHeader = this.getAuthorization(signerOrAuthToken)
      response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify({
          signature,
          nonce,
          address: consumerAddress
        }),
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Download node logs failed:')
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }

    if (response?.ok) {
      return (await response.json()) as NodeLogEntry[]
    }

    const resolvedResponse = await response.json()
    LoggerInstance.error(
      'Download node logs failed: ',
      response.status,
      response.statusText,
      resolvedResponse
    )
    throw new Error(JSON.stringify(resolvedResponse))
  }

  /**
   * Builds the typed error for a non-ok response whose body is read as text. The message
   * stays the raw text (as before); `code`/`body` are populated when the text is JSON.
   */
  private async toProviderError(response: {
    status: number
    text: () => Promise<string>
  }): Promise<OceanNodeProviderError> {
    const text = await response.text()
    let body: any = text
    try {
      body = JSON.parse(text)
    } catch {}
    return new OceanNodeProviderError(body, response.status, text)
  }

  /**
   * Sends a signed (or, for read-only commands, token-authenticated) admin command through
   * POST /directCommand. Returns the parsed JSON reply, or the raw text when the reply is not
   * JSON ("OK"). Throws OceanNodeProviderError on a non-2xx reply (the body is plain text there).
   *
   * @param allowAuthToken - false (default) for mutating admin commands: a string auth token is
   *   rejected up front. true for the read-only commands (FETCH_CONFIG, GET_LOGS): a JWT is accepted
   *   and sent in the Authorization header; getSignedCommandParams then returns an undefined
   *   nonce/signature and no peerId round-trip happens (the token carries the auth).
   */
  private async sendAdminCommand(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    command: string,
    params: Record<string, any>,
    signal?: AbortSignal,
    allowAuthToken = false
  ): Promise<any> {
    if (!allowAuthToken) assertAdminSigner(signerOrAuthToken, command)
    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      command,
      signal
    )
    // For a signer this is undefined and the body signature authenticates; for a read-only token
    // it is the raw JWT (getAuthorization adds no "Bearer " prefix) and nonce/signature are
    // undefined.
    const authHeader = this.getAuthorization(signerOrAuthToken)
    let response
    try {
      response = await fetch(this.baseUrl(nodeUri) + '/directCommand', {
        method: 'POST',
        // The `/directCommand` dispatcher authenticates off the parsed request body, so a
        // read-only token must ride IN the body as `authorization` (exactly as the P2P
        // transport sends it) — the Authorization header alone is not read for this route, and
        // the node would otherwise fall through to demanding nonce/address/signature. The
        // header is kept too for any middleware that reads it. For a signer `authHeader` is
        // undefined, so nothing is added and the body signature authenticates as before.
        body: JSON.stringify({
          command,
          ...params,
          address: consumerAddress,
          nonce,
          signature,
          ...(authHeader ? { authorization: authHeader } : {})
        }),
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error(`Admin command ${command} failed:`)
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }
    if (!response?.ok) {
      const error = await this.toProviderError(response)
      LoggerInstance.error(
        `Admin command ${command} failed: `,
        response.status,
        error.body
      )
      throw error
    }
    const text = await response.text()
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }

  /** Admin: stops the node process (mutating, signer only). The node exits about 2 seconds after replying. */
  public async stopNode(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    signal?: AbortSignal
  ): Promise<void> {
    await this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.STOP_NODE,
      {},
      signal
    )
  }

  /** Admin: stops a compute job of any owner. `jobId` is `<clusterHash>-<jobId>` (mutating, signer only). */
  public async adminStopJob(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    jobId: string,
    signal?: AbortSignal
  ): Promise<any> {
    return this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.STOP_JOB,
      { jobId },
      signal
    )
  }

  /** Admin: reindexes one transaction (mutating, signer only). */
  public async reindexTx(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    chainId: number,
    txId: string,
    signal?: AbortSignal
  ): Promise<NodeAdminJobStatus> {
    return this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.REINDEX_TX,
      { chainId, txId },
      signal
    )
  }

  /** Admin: reindexes a chain, optionally from `block` (mutating, signer only). */
  public async reindexChain(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    chainId: number,
    block?: number,
    signal?: AbortSignal
  ): Promise<NodeAdminJobStatus> {
    const params: Record<string, any> = { chainId }
    if (block !== undefined && block !== null) params.block = block
    return this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.REINDEX_CHAIN,
      params,
      signal
    )
  }

  /** Admin: starts or stops the indexing thread, optionally for one chain (mutating, signer only). */
  public async handleIndexingThread(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    action: IndexingThreadAction,
    chainId?: number,
    signal?: AbortSignal
  ): Promise<void> {
    const params: Record<string, any> = { action }
    if (chainId !== undefined && chainId !== null) params.chainId = chainId
    await this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.HANDLE_INDEXING_THREAD,
      params,
      signal
    )
  }

  /** Admin: transfers collected fees; omitting `tokenAmount` sweeps the balance (mutating, signer only). */
  public async collectFees(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    p: CollectFeesParams,
    signal?: AbortSignal
  ): Promise<CollectFeesResult> {
    return this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.COLLECT_FEES,
      buildCollectFeesParams(p),
      signal
    )
  }

  /** Admin: fetches one log entry by id (read-only: accepts a signer or a scoped auth token). */
  public async getNodeLog(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    logId: string,
    signal?: AbortSignal
  ): Promise<NodeLogEntry> {
    return this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.GET_LOGS,
      { logId },
      signal,
      true
    )
  }

  /** Admin: fetches the node config (read-only: accepts a signer or a scoped auth token). */
  public async getNodeConfig(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    signal?: AbortSignal
  ): Promise<Record<string, any>> {
    return this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.FETCH_CONFIG,
      {},
      signal,
      true
    )
  }

  /** Admin: shallow-merges `config` into the node config (mutating, signer only). */
  public async setNodeConfig(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    config: Record<string, any>,
    signal?: AbortSignal
  ): Promise<Record<string, any>> {
    return this.sendAdminCommand(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PUSH_CONFIG,
      { config },
      signal
    )
  }

  /**
   * Enables or disables the node's maintenance (drain) mode. Admin only: the caller must
   * be in the node's ALLOWED_ADMINS / admin access list.
   *
   * While enabled the node rejects new commitment (`computeStart`, `freeComputeStart`,
   * `initializeCompute`, `serviceStart`, `serviceExtend`) with HTTP 503 and
   * `code: 'MAINTENANCE_MODE'` (see `isMaintenanceError`); running jobs and services
   * continue. Read progress via `getNodeStatus` (`maintenance`).
   *
   * Calls `POST /api/admin/maintenance`. The request is signed over
   * `address + nonce + 'setMaintenance'`; `enabled` is sent as a real JSON boolean, which
   * the node requires.
   * @param {string} nodeUri - The node URI.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken - Admin signer / auth token.
   * @param {boolean} enabled - true to start draining, false to resume.
   * @param {AbortSignal} [signal] - An optional abort signal.
   * @returns {Promise<{ maintenance: boolean }>} The node's resulting maintenance state.
   */
  public async setMaintenance(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    enabled: boolean,
    signal?: AbortSignal
  ): Promise<{ maintenance: boolean }> {
    const url = this.baseUrl(nodeUri) + '/api/admin/maintenance'
    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SET_MAINTENANCE,
      signal
    )

    let response
    try {
      const authHeader = this.getAuthorization(signerOrAuthToken)
      response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify({
          enabled,
          signature,
          nonce,
          address: consumerAddress
        }),
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        signal
      })
    } catch (e) {
      LoggerInstance.error('Set maintenance failed:')
      LoggerInstance.error(e)
      throw new Error('HTTP request failed calling Provider')
    }

    if (response?.ok) {
      return (await response.json()) as { maintenance: boolean }
    }

    const error = await this.toProviderError(response)
    LoggerInstance.error(
      'Set maintenance failed: ',
      response.status,
      response.statusText,
      error.body
    )
    throw error
  }

  private noZeroX(input: string): string {
    return this.zeroXTransformer(input, false)
  }

  private zeroXTransformer(input = '', zeroOutput: boolean): string {
    const { valid, output } = this.inputMatch(
      input,
      /^(?:0x)*([a-f0-9]+)$/i,
      'zeroXTransformer'
    )
    return (zeroOutput && valid ? '0x' : '') + output
  }

  private inputMatch(
    input: string,
    regexp: RegExp,
    conversorName: string
  ): { valid: boolean; output: string } {
    if (typeof input !== 'string') {
      LoggerInstance.debug('Not input string:')
      LoggerInstance.debug(input)
      throw new Error(`[${conversorName}] Expected string, input type: ${typeof input}`)
    }
    const match = input.match(regexp)
    if (!match) {
      LoggerInstance.warn(`[${conversorName}] Input transformation failed.`)
      return { valid: false, output: input }
    }
    return { valid: true, output: match[1] }
  }

  public async resolveDdo(
    nodeUri: string,
    did: string,
    signal?: AbortSignal,
    authorization?: string
  ): Promise<any> {
    const path = this.baseUrl(nodeUri) + '/api/ddo/' + did
    const response = await fetch(path, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(authorization ? { Authorization: authorization } : {})
      },
      signal
    })
    if (response.ok) return response.json()
    return null
  }

  public async validateDdo(
    nodeUri: string,
    ddo: DDO,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    signal?: AbortSignal
  ): Promise<ValidateMetadata> {
    const {
      consumerAddress: publisherAddress,
      nonce,
      signature
    } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.VALIDATE_DDO,
      signal
    )

    const authHeader = this.getAuthorization(signerOrAuthToken)
    const response = await fetch(`${this.baseUrl(nodeUri)}/api/ddo/validate`, {
      method: 'POST',
      body: JSON.stringify({ ddo, publisherAddress, nonce, signature }),
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {})
      },
      signal
    })
    if (!response.ok) return null
    const j = await response.json()
    return {
      valid: true,
      hash: j.hash,
      proof: { validatorAddress: j.publicKey, r: j.r[0], s: j.s[0], v: j.v }
    } as ValidateMetadata
  }

  public async query(
    nodeUri: string,
    request: SearchQuery,
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult> {
    const response = await this.postQuery(
      nodeUri,
      'query',
      request,
      signal,
      authorization
    )
    if (!response.ok) {
      throw new Error(`Query failed: ${response.status} ${await response.text()}`)
    }
    return response.json()
  }

  // a query item of the node; ProviderInstance.queryAssets, queryTags, ... give it its types
  public async sendQueryItem(
    nodeUri: string,
    item: QueryItem,
    request: object,
    signal?: AbortSignal,
    authorization?: string
  ): Promise<QueryResult> {
    const path = `query/${item}`
    const response = await this.postQuery(nodeUri, path, request, signal, authorization)
    if (!response.ok) throw await this.toProviderError(response)
    return response.json()
  }

  private postQuery(
    nodeUri: string,
    path: string,
    request: object,
    signal?: AbortSignal,
    authorization?: string
  ): Promise<Response> {
    return fetch(`${this.baseUrl(nodeUri)}/api/${path}`, {
      method: 'POST',
      body: JSON.stringify(request),
      headers: {
        'Content-Type': 'application/json',
        ...(authorization ? { Authorization: authorization } : {})
      },
      signal
    })
  }

  // Create a bucket. On a paid node pass the pack fields (chainId/feeToken/packId) and authorize the
  // escrow first (see initializePersistentStoragePayment); the node settles the payment on create.
  // IMPORTANT: if the result has `pendingRecovery: true` the escrow WAS charged but validity could not
  // be finalized — the bucket exists; finish it with `payPersistentStorageBucket(bucketId, ...)`, and
  // NEVER re-create (that double-charges). To make a paid create itself retry-safe, pass a stable
  // `payload.idempotencyKey` (a UUIDv4, reused across retries): the node uses it as the bucketId, so a
  // retry after a lost response returns the same bucket instead of charging again.
  public async createPersistentStorageBucket(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    payload: PersistentStorageCreateBucketRequest,
    signal?: AbortSignal
  ): Promise<PersistentStorageCreateBucketResponse> {
    const route = this.baseUrl(nodeUri) + '/api/services/persistentStorage/buckets'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
      signal
    )
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }
    const response = await fetch(route, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...authPayload,
        accessLists: payload.accessLists ?? [],
        writeAccessLists: payload.writeAccessLists ?? [],
        label: payload.label,
        // Paid mode: the node settles the escrow for this pack on create. Omitted on a free node.
        chainId: payload.chainId,
        feeToken: payload.feeToken,
        packId: payload.packId,
        subsidyProviders: payload.subsidyProviders,
        // Optional idempotency key (becomes the bucketId) so a retry after a lost response is safe.
        idempotencyKey: payload.idempotencyKey
      }),
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  // List the storage packs this node offers (public read — no auth). Optional `chainId` filter.
  public async listPersistentStoragePacks(
    nodeUri: string,
    chainId?: number,
    signal?: AbortSignal
  ): Promise<PersistentStoragePacksResponse> {
    const route = this.baseUrl(nodeUri) + '/api/services/persistentStorage/packs'
    const url =
      chainId === undefined ? route : `${route}?chainId=${encodeURIComponent(chainId)}`
    const response = await fetch(url, { method: 'GET', signal })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  // Quote the escrow payment for a pack. For a NEW bucket omit `bucketId`; to renew/upgrade an
  // existing bucket pass its `bucketId`. Returns the escrow address/payee/token + the amount to
  // authorize and the min lock window. The quote's `cost`/`amount` are HUMAN token units (NOT wei):
  // pass `amount` straight to the escrow helper (e.g. EscrowContract.verifyFundsForEscrowPayment),
  // which converts to base units internally — do NOT run it through `unitsToAmount`/`parseUnits`
  // (that would under-fund the escrow by 10^decimals; unlike the compute flow, the node already
  // returns human units here). Read-only; charges nothing. Note: the quote always reflects the full
  // pack price — `selection.subsidyProviders` does not affect it and is ignored by this call (it
  // takes effect only at create/pay settlement).
  public async initializePersistentStoragePayment(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    selection: PersistentStoragePackSelection,
    bucketId?: string,
    signal?: AbortSignal
  ): Promise<PersistentStoragePaymentQuote> {
    const route = bucketId
      ? this.baseUrl(nodeUri) +
        `/api/services/persistentStorage/buckets/${encodeURIComponent(
          bucketId
        )}/payment/initialize`
      : this.baseUrl(nodeUri) + '/api/services/persistentStorage/payment/initialize'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
      signal
    )
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }
    const response = await fetch(route, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...authPayload,
        chainId: selection.chainId,
        feeToken: selection.feeToken,
        packId: selection.packId
      }),
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  // Renew or upgrade an existing bucket by paying for a pack again (owner only; same-or-larger pack).
  // The payer must have funded + authorized escrow first (see initializePersistentStoragePayment).
  // Also the recovery path for a create that returned `pendingRecovery: true`: calling pay credits the
  // already-claimed payment without charging again.
  public async payPersistentStorageBucket(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    selection: PersistentStoragePackSelection,
    signal?: AbortSignal
  ): Promise<PersistentStorageCreateBucketResponse> {
    const route =
      this.baseUrl(nodeUri) +
      `/api/services/persistentStorage/buckets/${encodeURIComponent(bucketId)}/pay`
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_PAY_BUCKET,
      signal
    )
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }
    const response = await fetch(route, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...authPayload,
        chainId: selection.chainId,
        feeToken: selection.feeToken,
        packId: selection.packId,
        subsidyProviders: selection.subsidyProviders
      }),
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  public async getPersistentStorageBuckets(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    owner: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageBucket[]> {
    const route = this.baseUrl(nodeUri) + '/api/services/persistentStorage/buckets'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_BUCKETS,
      signal
    )
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }
    const query = this.buildQuery({ ...authPayload, owner })
    const response = await fetch(`${route}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  public async listPersistentStorageFiles(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageFileEntry[]> {
    const routeBase =
      this.baseUrl(nodeUri) +
      `/api/services/persistentStorage/buckets/${encodeURIComponent(bucketId)}/files`
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_FILES,
      signal
    )
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }
    const query = this.buildQuery({ ...authPayload })

    const response = await fetch(`${routeBase}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  public async getPersistentStorageFileObject(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageObject> {
    const routeBase =
      this.baseUrl(nodeUri) +
      `/api/services/persistentStorage/buckets/${encodeURIComponent(
        bucketId
      )}/files/${encodeURIComponent(fileName)}/object`
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_FILE_OBJECT,
      signal
    )
    const query = this.buildQuery({ ...authPayload })
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }
    const response = await fetch(`${routeBase}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  /**
   * Downloads a file stored in a persistent-storage bucket over HTTP.
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken Signer, JWT auth token, or precomputed signature used to authenticate the request.
   * @param {string} bucketId The bucket holding the file.
   * @param {string} fileName The name of the file to download.
   * @param {number} [offset=0] Byte offset to resume the download from. When greater than 0 a `Range: bytes=<offset>-` header is sent and the server must answer with `206 Partial Content` starting at that offset. Must be a non-negative safe integer.
   * @param {AbortSignal} [signal] Abort signal that cancels the in-flight request.
   * @return {Promise<ComputeResultStream>} An async-iterable stream of the file body starting at `offset`.
   */
  public async downloadPersistentStorageFile(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    offset: number = 0,
    signal?: AbortSignal
  ): Promise<ComputeResultStream> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error(`Invalid offset: ${offset}. Must be a non-negative safe integer.`)
    }
    const routeBase =
      this.baseUrl(nodeUri) +
      `/api/services/persistentStorage/buckets/${encodeURIComponent(
        bucketId
      )}/files/${encodeURIComponent(fileName)}`
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DOWNLOAD_FILE,
      signal
    )
    const query = this.buildQuery({ ...authPayload })
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }
    if (offset > 0) headers.Range = `bytes=${offset}-`
    const response = await fetch(`${routeBase}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    if (offset > 0) {
      // A server that ignores the Range header answers 200 with the full body;
      // consuming it as if it started at `offset` would corrupt a resumed download,
      // so require a 206 whose Content-Range begins exactly at the requested offset.
      if (response.status !== 206) {
        throw new Error(
          `Persistent storage range request was not honored: expected 206 Partial Content, got ${response.status}`
        )
      }
      const contentRange = response.headers.get('content-range')
      const match = contentRange?.match(/bytes\s+(\d+)-/i)
      if (!match || Number(match[1]) !== offset) {
        throw new Error(
          `Persistent storage range request returned an unexpected Content-Range: ${
            contentRange ?? 'none'
          } (requested offset ${offset})`
        )
      }
    }
    return responseBodyToAsyncIterable(response.body)
  }

  public async uploadPersistentStorageFile(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    content: P2PRequestBodyStream,
    signal?: AbortSignal
  ): Promise<PersistentStorageFileEntry> {
    const routeBase =
      this.baseUrl(nodeUri) +
      `/api/services/persistentStorage/buckets/${encodeURIComponent(
        bucketId
      )}/files/${encodeURIComponent(fileName)}`
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE,
      signal
    )
    const query = this.buildQuery({ ...authPayload })

    // Stream the request body as a WHATWG ReadableStream in both Node (undici) and the
    // browser. undici accepts a streamed body only with `duplex: 'half'` (not in the DOM
    // RequestInit type, so the init object is cast below).
    const RS = (globalThis as any).ReadableStream as
      (new (opts: any) => ReadableStream) | undefined
    if (typeof RS !== 'function') {
      throw new Error('ReadableStream is not available in this environment')
    }
    const encoder = new TextEncoder()
    const iterator = (content as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    const body = new RS({
      async pull(controller: any) {
        try {
          const { value, done } = await iterator.next()
          if (done) {
            controller.close()
            return
          }
          if (value instanceof Uint8Array) {
            controller.enqueue(value)
            return
          }
          if (typeof value === 'string') {
            controller.enqueue(encoder.encode(value))
            return
          }
          if (value && typeof value === 'object' && ArrayBuffer.isView(value as any)) {
            const v = value as ArrayBufferView
            controller.enqueue(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
            return
          }
          throw new Error('Unsupported chunk type for HTTP persistent storage upload')
        } catch (e) {
          // The stream won't call cancel() when pull() rejects, so close the source
          // iterator here to release it before propagating the error.
          if (typeof iterator.return === 'function') {
            await iterator.return().catch(() => {})
          }
          throw e
        }
      },
      async cancel() {
        if (typeof iterator.return === 'function') {
          await iterator.return()
        }
      }
    }) as unknown as BodyInit

    const authHeader = this.getAuthorization(signerOrAuthToken)
    const response = await fetch(`${routeBase}?${query.toString()}`, {
      method: 'POST',
      body,
      duplex: 'half',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(authHeader ? { Authorization: authHeader } : {})
      },
      signal
    } as RequestInit)
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  public async deletePersistentStorageFile(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    fileName: string,
    signal?: AbortSignal
  ): Promise<PersistentStorageDeleteFileResponse> {
    const routeBase =
      this.baseUrl(nodeUri) +
      `/api/services/persistentStorage/buckets/${encodeURIComponent(
        bucketId
      )}/files/${encodeURIComponent(fileName)}`
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DELETE_FILE,
      signal
    )
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }

    const query = this.buildQuery({ ...authPayload })
    const response = await fetch(`${routeBase}?${query.toString()}`, {
      method: 'DELETE',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  // Owner-only update of a bucket's label and/or access lists. Only the fields present in `update`
  // are changed on the node (bucket sharing must be enabled on the node for the access-list fields).
  public async updatePersistentStorageBucket(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    bucketId: string,
    // Back-compat: a bare `string | null` is treated as the label (the pre-sharing signature), so
    // callers written against the old `label`-only API keep working. New callers pass the object.
    update: PersistentStorageUpdateBucketRequest | string | null,
    signal?: AbortSignal
  ): Promise<PersistentStorageUpdateBucketResponse> {
    const patch = normalizeBucketUpdate(update)
    const routeBase =
      this.baseUrl(nodeUri) +
      `/api/services/persistentStorage/buckets/${encodeURIComponent(bucketId)}`
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPDATE_BUCKET,
      signal
    )
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (typeof signerOrAuthToken === 'string') {
      headers.Authorization = signerOrAuthToken
    }

    const query = this.buildQuery({ ...authPayload })
    // Undefined fields are dropped by JSON.stringify, so the node leaves them unchanged.
    const response = await fetch(`${routeBase}?${query.toString()}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        label: patch.label,
        accessLists: patch.accessLists,
        writeAccessLists: patch.writeAccessLists
      }),
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }

  // ── Service on Demand ────────────────────────────────────────────────

  // Encrypts userData to the node's public key (ECIES): JSON-encode then encrypt.
  private async encryptServiceUserData(
    nodeUri: string,
    userData?: ServiceUserData
  ): Promise<string | undefined> {
    if (userData === undefined || userData === null) return undefined
    const nodeKey = await this.getNodePublicKey(nodeUri)
    if (!nodeKey) throw new Error('Cannot resolve node public key to encrypt userData')
    return eciesencrypt(nodeKey, JSON.stringify(userData))
  }

  // Builds a query string, dropping undefined/null values. For auth-token credentials
  // nonce/signature are undefined, and URLSearchParams would otherwise serialize them
  // as the literal string "undefined".
  private buildQuery(params: Record<string, string | undefined | null>): URLSearchParams {
    return new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null) as [
        string,
        string
      ][]
    )
  }

  /**
   * Lists the service templates published by the node. Public — no signature.
   * @param {string} nodeUri The provider URI.
   * @param {number} chainId Optional chain filter.
   * @param {AbortSignal} signal abort signal.
   * @return {Promise<ServiceTemplatePublic[]>} The sanitized template catalogue.
   */
  public async getServiceTemplates(
    nodeUri: string,
    chainId?: number,
    signal?: AbortSignal
  ): Promise<ServiceTemplatePublic[]> {
    const route = this.baseUrl(nodeUri) + '/api/services/serviceTemplates'
    const url = chainId !== undefined ? `${route}?chainId=${chainId}` : route
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    return Array.isArray(data) ? data : []
  }

  /**
   * Starts an on-demand service container on a compute environment.
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken consumer signer / auth token.
   * @param {ServiceStartParams} params Service start parameters.
   * @param {AbortSignal} signal abort signal.
   * @return {Promise<ServiceJob[]>} The created service job (single-element array).
   */
  public async serviceStart(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    params: ServiceStartParams,
    signal?: AbortSignal
  ): Promise<ServiceJob[]> {
    const route = this.baseUrl(nodeUri) + '/api/services/serviceStart'
    const { consumerAddress, nonce, signature } = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_START,
      signal
    )
    const { userData, ...rest } = params
    const body: Record<string, any> = {
      consumerAddress,
      nonce,
      signature,
      ...rest,
      userData: await this.encryptServiceUserData(nodeUri, userData)
    }
    const authHeader = this.getAuthorization(signerOrAuthToken)
    const response = await fetch(route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {})
      },
      body: JSON.stringify(body),
      signal
    })
    if (!response.ok) throw await this.toProviderError(response)
    const data = await response.json()
    return Array.isArray(data) ? data : [data]
  }

  /**
   * Stops a running service.
   * @return {Promise<ServiceJob[]>} The stopped service job (single-element array).
   */
  public async serviceStop(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    signal?: AbortSignal
  ): Promise<ServiceJob[]> {
    const route = this.baseUrl(nodeUri) + '/api/services/serviceStop'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_STOP,
      signal
    )
    const authHeader = this.getAuthorization(signerOrAuthToken)
    const response = await fetch(route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {})
      },
      body: JSON.stringify({ ...authPayload, serviceId }),
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    return Array.isArray(data) ? data : [data]
  }

  /**
   * Extends a running service's expiry by paying for additional duration.
   * @param {string[]} subsidyProviders Optional consumer-selected subsidy provider addresses; resolved tri-state by the node (omit = node default, [] = none, populated = only these). See ocean-node #1485.
   * @return {Promise<ServiceJob[]>} The updated service job (single-element array).
   */
  public async serviceExtend(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    additionalDuration: number,
    payment: ServicePayment,
    signal?: AbortSignal,
    subsidyProviders?: string[]
  ): Promise<ServiceJob[]> {
    const route = this.baseUrl(nodeUri) + '/api/services/serviceExtend'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_EXTEND,
      signal
    )
    const authHeader = this.getAuthorization(signerOrAuthToken)
    const response = await fetch(route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {})
      },
      body: JSON.stringify({
        ...authPayload,
        serviceId,
        additionalDuration,
        payment,
        ...(subsidyProviders ? { subsidyProviders } : {})
      }),
      signal
    })
    if (!response.ok) throw await this.toProviderError(response)
    const data = await response.json()
    return Array.isArray(data) ? data : [data]
  }

  /**
   * Restarts a running service (recreates the container) while keeping the same serviceId,
   * payment, resources, host port(s) and expiry.
   *
   * The node treats the restart atomically. Passing no container-spec fields in `params`
   * (REUSE mode) bounces the container on its stored spec unchanged. Passing ANY of
   * `image`/`tag`/`checksum`/`dockerfile`/`additionalDockerFiles` (RESPEC mode) rebuilds the
   * container entirely from `params`: `image` becomes mandatory, exactly one of
   * `tag`/`checksum`/`dockerfile` applies, and a `dockerfile` requires `allowImageBuild` on
   * the env (else the node replies 403). `userData`/`dockerCmd`/`dockerEntrypoint` are only
   * sent when supplied — an omitted override reuses the node's stored value, whereas an
   * explicit value (including `[]`) REPLACES it (matches ocean-node's restartService semantics).
   *
   * `params.metadata` is an optional owner-supplied label bag that, when supplied, REPLACES the
   * stored metadata (and does NOT force RESPEC mode). Unlike `userData`, it is transmitted
   * WITHOUT application-level encryption, so it must not contain sensitive values.
   * @return {Promise<ServiceJob[]>} The restarted service job (single-element array).
   */
  public async serviceRestart(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    params?: ServiceRestartParams,
    signal?: AbortSignal
  ): Promise<ServiceJob[]> {
    const {
      image,
      tag,
      checksum,
      dockerfile,
      additionalDockerFiles,
      userData,
      dockerCmd,
      dockerEntrypoint,
      metadata,
      secureTls,
      ports,
      wipeCache
    } = params ?? {}
    const route = this.baseUrl(nodeUri) + '/api/services/serviceRestart'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_RESTART,
      signal
    )
    const authHeader = this.getAuthorization(signerOrAuthToken)
    const response = await fetch(route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {})
      },
      body: JSON.stringify({
        ...authPayload,
        serviceId,
        userData: await this.encryptServiceUserData(nodeUri, userData),
        // Only send when supplied — an omitted field reuses the node's stored value, whereas an
        // explicit value REPLACES it (matches ocean-node's restartService REUSE/RESPEC semantics).
        ...(image !== undefined ? { image } : {}),
        ...(tag !== undefined ? { tag } : {}),
        ...(checksum !== undefined ? { checksum } : {}),
        ...(dockerfile !== undefined ? { dockerfile } : {}),
        ...(additionalDockerFiles !== undefined ? { additionalDockerFiles } : {}),
        ...(dockerCmd !== undefined ? { dockerCmd } : {}),
        ...(dockerEntrypoint !== undefined ? { dockerEntrypoint } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(secureTls !== undefined ? { secureTls } : {}),
        // Port change — independent of REUSE/RESPEC; omitted ⇒ keep current ports. The node
        // reads only `ports` on restart (never the legacy `exposedPorts`).
        ...(ports !== undefined ? { ports } : {}),
        // Cache wipe — independent of REUSE/RESPEC; omitted ⇒ keep the current cache (except
        // after a DiskQuotaExceeded stop, where the node wipes it on restart regardless). When
        // true the node deletes the service cache volume before re-creating the container.
        ...(wipeCache !== undefined ? { wipeCache } : {})
      }),
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    return Array.isArray(data) ? data : [data]
  }

  /**
   * Returns the caller's service jobs (userData stripped). Filter by `serviceId`,
   * or omit it to list all of the caller's services. Requires a signature.
   * @param {boolean} includeMetrics Owner-only runtime metrics (`runtimeMetrics`) on the
   *   returned service(s). This command is already authenticated, so metrics are included
   *   BY DEFAULT (omitted / `undefined`); pass `false` to opt out.
   * @return {Promise<ServiceJob[]>} The matching service jobs.
   */
  public async getServiceStatus(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId?: string,
    signal?: AbortSignal,
    includeMetrics?: boolean
  ): Promise<ServiceJob[]> {
    const route = this.baseUrl(nodeUri) + '/api/services/serviceStatus'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
      signal
    )
    const query = this.buildQuery({
      ...authPayload,
      ...(serviceId ? { serviceId } : {}),
      ...(includeMetrics !== undefined ? { includeMetrics: String(includeMetrics) } : {})
    })
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') headers.Authorization = signerOrAuthToken
    const response = await fetch(`${route}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    return Array.isArray(data) ? data : []
  }

  /**
   * Node-wide service listing (SERVICE_LIST). Authenticated but NOT owner-scoped: any
   * consumer identity sees every owner's services, listing-sanitized (no userData, no
   * dockerCmd/dockerEntrypoint, no Dockerfile). Default (no filters) returns only the
   * services currently holding a resource reservation; see ServiceListFilters.
   * @return {Promise<ServiceJobListed[]>} The matching service jobs.
   */
  public async getServices(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    filters?: ServiceListFilters,
    signal?: AbortSignal
  ): Promise<ServiceJobListed[]> {
    const route = this.baseUrl(nodeUri) + '/api/services/serviceList'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_LIST,
      signal
    )
    const query = this.buildQuery({
      ...authPayload,
      ...(filters?.status !== undefined ? { status: String(filters.status) } : {}),
      ...(filters?.includeAllStatuses ? { includeAllStatuses: 'true' } : {}),
      ...(filters?.fromTimestamp ? { fromTimestamp: filters.fromTimestamp } : {}),
      ...(filters?.updatedSince ? { updatedSince: filters.updatedSince } : {})
    })
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') headers.Authorization = signerOrAuthToken
    const response = await fetch(`${route}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    return Array.isArray(data) ? data : []
  }

  public async serviceGetStreamableLogs(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    since?: string,
    signal?: AbortSignal
  ): Promise<any> {
    const route = this.baseUrl(nodeUri) + '/api/services/serviceStreamableLogs'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_GET_STREAMABLE_LOGS,
      signal
    )
    const query = this.buildQuery({
      ...authPayload,
      serviceId,
      ...(since ? { since } : {})
    })
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') headers.Authorization = signerOrAuthToken
    const response = await fetch(`${route}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (response?.ok || response?.status === 200) {
      return responseBodyToAsyncIterable(response.body)
    }
    LoggerInstance.error(
      'serviceGetStreamableLogs failed: ',
      response.status,
      response.statusText
    )
    return null
  }

  /**
   * Downloads a service's /data/outputs as a zip over HTTP — for a service started without an
   * output bucket. Owner-only.
   * @param {string} nodeUri The provider URI.
   * @param {SignerOrAuthTokenOrSignatureOrSignatureFunction} signerOrAuthToken Signer, JWT auth token, or precomputed signature used to authenticate the request.
   * @param {string} serviceId The service.
   * @param {number | 'live'} index An `index` from the service's `outputArchives` (see getServiceStatus), or `'live'` for a zip of the running container's /data/outputs, built as it is read.
   * @param {number} [offset=0] Byte offset to resume an archive download from, sent as the `offset` query parameter (the node answers 200 with the bytes from there on). Must be a non-negative safe integer; not supported with `'live'`.
   * @param {AbortSignal} [signal] Abort signal that cancels the in-flight request.
   * @return {Promise<ComputeResultStream>} An async-iterable stream of the zip, starting at `offset`.
   */
  public async serviceGetResult(
    nodeUri: string,
    signerOrAuthToken: SignerOrAuthTokenOrSignatureOrSignatureFunction,
    serviceId: string,
    index: number | 'live',
    offset: number = 0,
    signal?: AbortSignal
  ): Promise<ComputeResultStream> {
    assertServiceResultTarget(index, offset)
    const route = this.baseUrl(nodeUri) + '/api/services/serviceResult'
    const authPayload = await this.getSignedCommandParams(
      nodeUri,
      signerOrAuthToken,
      PROTOCOL_COMMANDS.SERVICE_GET_RESULT,
      signal
    )
    const query = this.buildQuery({
      ...authPayload,
      serviceId,
      ...(index === 'live'
        ? { live: 'true' }
        : { index: String(index), ...(offset > 0 ? { offset: String(offset) } : {}) })
    })
    const headers: Record<string, string> = {}
    if (typeof signerOrAuthToken === 'string') headers.Authorization = signerOrAuthToken
    const response = await fetch(`${route}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal
    })
    if (!response.ok) throw new Error(await response.text())
    return responseBodyToAsyncIterable(response.body)
  }
}
