/**
 * Chooses a compute environment for an on-demand service: which environments can run a
 * template (or an explicit resource request), on which payment token, for how long, with
 * which resources, at what estimated cost, and whether the consumer is allowed to use them.
 *
 * selectServiceEnvironments() is pure: no network, no node config. The only I/O in this
 * file is checkEnvAccess(), which reads access-list contracts through a provider the caller
 * supplies. Callers own fetching environments and templates, payment and the start call.
 *
 * Rules shared with ocean-node and every client:
 * - An environment is open when it has neither allow-listed addresses nor access-list
 *   contracts. Otherwise the consumer must be allow-listed or hold a token (balanceOf > 0)
 *   of at least one listed contract (ocean-node validateAccess).
 * - Cost comes from estimateServiceCost() (utils/ServiceCost), the node's own arithmetic.
 * - The node compares the fee token with ===, so a plan always carries the environment's
 *   own spelling of the token address.
 * - A duration outside [minServiceDuration, maxServiceDuration] is rejected by the node,
 *   never clamped or billed at the floor.
 */
import { Contract, Provider, Signer } from 'ethers'
import type {
  ComputeEnvironment,
  ComputeResource,
  ComputeResourceRequest,
  ServiceCostEstimate
} from '../@types/Compute.js'
import type { GpuLayout, TemplateResourceRequirement } from '../@types/Services.js'
import { estimateServiceCost } from './ServiceCost.js'
import {
  assertSingleGpuGroup,
  grantableAmount,
  GpuResourceRequirement,
  isPooledGpuResource,
  planGpuLayouts,
  sizeSharedResources
} from './ServiceResources.js'

/** Duration used when the caller gives none, before clamping to the environment's bounds. */
export const DEFAULT_SERVICE_DURATION_SECONDS = 3600

// ── Access ────────────────────────────────────────────────────────────

/** Whether a consumer may use an environment; 'unknown' = a contract could not be read. */
export type EnvAccessVerdict = 'allowed' | 'denied' | 'unknown'

/** The static part of an environment's access rule, for one consumer. */
export interface EnvAccessRequirements {
  /** No restriction configured. */
  open: boolean
  /** The consumer is in the environment's address allow-list. */
  addressListed: boolean
  /** Access-list contracts to check on-chain (any one grants access). */
  lists: Array<{ chainId: number; address: string }>
}

/**
 * Answers "does `consumerAddress` hold a token of this access-list contract?".
 * true / false, or null when it cannot be read (no RPC for the chain, call failed).
 */
export type AccessListCheck = (
  chainId: number,
  accessListAddress: string,
  consumerAddress: string
) => Promise<boolean | null>

/** Returns a provider or signer able to read `chainId`, or undefined when none is configured. */
export type ChainReader = (
  chainId: number
) => Provider | Signer | undefined | Promise<Provider | Signer | undefined>

const ACCESS_LIST_BALANCE_ABI = [
  'function balanceOf(address owner) view returns (uint256)'
]

/**
 * Builds the default AccessListCheck: one `balanceOf` view call per distinct contract.
 * A definitive true/false is cached for the lifetime of the returned function; a null
 * (no reader yet, or a failed call) is not cached, so the next call retries. Never throws.
 * @param {ChainReader} getReader provider/signer per chain; undefined = chain not available
 * @returns {AccessListCheck} the check, to pass to checkEnvAccess()
 */
export function createAccessListCheck(getReader: ChainReader): AccessListCheck {
  const cache = new Map<string, Promise<boolean | null>>()
  return (chainId, accessListAddress, consumerAddress) => {
    const key = `${chainId}:${String(accessListAddress).toLowerCase()}:${String(consumerAddress).toLowerCase()}`
    let pending = cache.get(key)
    if (!pending) {
      pending = (async () => {
        try {
          const reader = await getReader(chainId)
          if (!reader) return null
          const contract = new Contract(
            accessListAddress,
            ACCESS_LIST_BALANCE_ABI,
            reader
          )
          return BigInt(await contract.balanceOf(consumerAddress)) > 0n
        } catch {
          return null
        }
      })()
      cache.set(key, pending)
      // Cache only a definitive true/false; evict a null so a transient failure
      // (no reader yet, RPC error) is retried next call instead of sticking.
      void pending.then((v) => {
        if (v === null) cache.delete(key)
      })
    }
    return pending
  }
}

/**
 * Reads an environment's access rule for one consumer, without any network call.
 * `access.accessLists` is `[{ "<chainId>": ["0x...", ...] }, ...]` or null.
 * @param {ComputeEnvironment} env the environment
 * @param {string} consumerAddress the address that will start the service
 * @returns {EnvAccessRequirements} open / allow-listed flags and the contracts left to check
 */
export function getEnvAccessRequirements(
  env: ComputeEnvironment,
  consumerAddress: string
): EnvAccessRequirements {
  // `addresses` comes from a remote node: guard the array (as accessLists is below).
  const rawAddresses = env.access?.addresses
  const addresses = (Array.isArray(rawAddresses) ? rawAddresses : []).map((a) =>
    String(a).toLowerCase()
  )
  const lists: Array<{ chainId: number; address: string }> = []
  const raw: unknown = env.access?.accessLists
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || typeof entry !== 'object') continue
    for (const [chain, contracts] of Object.entries(entry)) {
      for (const address of Array.isArray(contracts) ? contracts : []) {
        if (typeof address === 'string') lists.push({ chainId: Number(chain), address })
      }
    }
  }
  return {
    open: addresses.length === 0 && lists.length === 0,
    addressListed: addresses.includes(String(consumerAddress).toLowerCase()),
    lists
  }
}

/**
 * Decides whether a consumer may use an environment, asking `isOnList` only when the static
 * rule does not settle it. Never throws: a check that throws or returns null yields 'unknown'.
 * @param {ComputeEnvironment} env the environment
 * @param {string} consumerAddress the address that will start the service
 * @param {AccessListCheck} isOnList on-chain membership check (see createAccessListCheck)
 * @returns {Promise<EnvAccessVerdict>} allowed, denied, or unknown
 */
export async function checkEnvAccess(
  env: ComputeEnvironment,
  consumerAddress: string,
  isOnList: AccessListCheck
): Promise<EnvAccessVerdict> {
  const needs = getEnvAccessRequirements(env, consumerAddress)
  if (needs.open || needs.addressListed) return 'allowed'
  const results = await Promise.all(
    needs.lists.map((l) =>
      // Tolerate a callback that throws synchronously, returns a non-promise, or yields a
      // non-boolean: anything but an explicit true/false becomes null (i.e. 'unknown').
      Promise.resolve()
        .then(() => isOnList(l.chainId, l.address, consumerAddress))
        .then((r) => (r === true ? true : r === false ? false : null))
        .catch((): null => null)
    )
  )
  if (results.includes(true)) return 'allowed'
  // No contract at all means an address allow-list the consumer is not on.
  return results.includes(null) ? 'unknown' : 'denied'
}

// ── Selection ─────────────────────────────────────────────────────────

/** An environment plus whatever the caller needs to find it again (node id, URL, row…). */
export interface ServiceEnvCandidate<T = unknown> {
  env: ComputeEnvironment
  ref?: T
}

/** Why an environment cannot be used. Stable: clients may switch on it. */
export type ServiceEnvRejectionCode =
  | 'EXCLUDED' // the caller's own `exclude` rule
  | 'SERVICES_DISABLED'
  | 'ACCESS_DENIED'
  | 'NO_PRICING_ON_CHAIN'
  | 'TOKEN_NOT_ACCEPTED'
  | 'TOKEN_AMBIGUOUS' // several tokens on the chain and none requested
  | 'DURATION_INVALID' // not a finite, positive number of seconds
  | 'DURATION_BELOW_MIN'
  | 'DURATION_ABOVE_MAX'
  | 'SHARED_RESOURCES' // cpu/ram/disk cannot be granted
  | 'RESOURCE_OVER_MAX' // an explicit request exceeds the resource's max
  | 'RESOURCE_CONSTRAINT' // a cross-resource constraint cannot be satisfied
  | 'GPU_LAYOUT' // no declared GPU layout fits the free GPUs

/** A complete, bookable way to run the service on one environment. */
export interface ServiceEnvPlan<T = unknown> {
  candidate: ServiceEnvCandidate<T>
  /** Fee token in the environment's spelling. */
  paymentToken: string
  durationSeconds: number
  /** Exactly what to send as `resources` in serviceStart(). */
  resources: ComputeResourceRequest[]
  /** GPUs booked by the plan; null when it books none or resources were given explicitly. */
  gpu: { count: number; layout: GpuLayout; groupKey: string } | null
  /** Declared cpu/ram/disk the environment grants less of than recommended. */
  shortfalls: Array<{ id: string; recommended: number; allocated: number }>
  cost: ServiceCostEstimate
  access: EnvAccessVerdict
}

export interface ServiceEnvRejection<T = unknown> {
  candidate: ServiceEnvCandidate<T>
  code: ServiceEnvRejectionCode
  /** English, lower-case, no trailing period; fit for "<env>: <reason>". */
  reason: string
}

/** Inputs shared by planServiceOnEnv() and selectServiceEnvironments(). */
export interface ServiceEnvRequest {
  /** Payment / escrow chain. */
  chainId: number
  /** The template's recommendedResources; ignored when `resources` is given. */
  requirements?: TemplateResourceRequirement[]
  /**
   * Explicit resources: skips template sizing and GPU layout planning, but is still normalized
   * against the environment exactly as the node's checkAndFillMissingResources does — omitted
   * resources are filled to their min, below-min (and negative) amounts are raised to the min,
   * an amount above a resource's max is rejected (RESOURCE_OVER_MAX), an amount that cannot be
   * granted now is rejected (SHARED_RESOURCES), and an id the environment does not advertise is
   * dropped. So `resources` and `cost` match what the node will book.
   */
  resources?: ComputeResourceRequest[]
  /**
   * One token, or several in order of preference (the first the environment accepts wins).
   * Omitted: the environment's only token on the chain, else TOKEN_AMBIGUOUS.
   */
  paymentToken?: string | string[]
  /** Omitted: DEFAULT_SERVICE_DURATION_SECONDS clamped into the environment's bounds. */
  durationSeconds?: number
  /** Exact GPU width the runtime will use (the template's gpuCountEnv value). */
  forcedGpuCount?: number
}

/** Inputs of selectServiceEnvironments(). */
export interface SelectServiceEnvParams<T = unknown> extends ServiceEnvRequest {
  candidates: Array<ServiceEnvCandidate<T>>
  /** Access verdict per candidate (see checkEnvAccess). Omitted or undefined = 'allowed'. */
  access?: (candidate: ServiceEnvCandidate<T>) => EnvAccessVerdict | undefined
  /** Caller-specific rule (benchmark env, node allow-list…): a reason rejects the candidate. */
  exclude?: (candidate: ServiceEnvCandidate<T>) => string | null | undefined
  /**
   * Orders plans whose access verdict is equal. Default: cost ascending, then environment id.
   * Verified access always ranks before 'unknown'.
   */
  compare?: (a: ServiceEnvPlan<T>, b: ServiceEnvPlan<T>) => number
}

/** Result of selectServiceEnvironments(). */
export interface ServiceEnvSelection<T = unknown> {
  /** Usable environments, best first. */
  plans: Array<ServiceEnvPlan<T>>
  /** plans[0], or null when nothing fits. */
  best: ServiceEnvPlan<T> | null
  /** Every candidate that cannot be used, in input order, with the reason. */
  rejected: Array<ServiceEnvRejection<T>>
}

/**
 * The GPU member of a template's recommendedResources, if any.
 * @param {TemplateResourceRequirement[]} requirements the template's recommendedResources
 * @returns {GpuResourceRequirement | undefined} the GPU requirement
 */
export function gpuRequirementOf(
  requirements?: TemplateResourceRequirement[]
): GpuResourceRequirement | undefined {
  return (requirements ?? []).find(
    (r): r is GpuResourceRequirement => 'type' in r && r.type === 'gpu'
  )
}

/**
 * Default service duration for an environment: DEFAULT_SERVICE_DURATION_SECONDS clamped
 * into [minServiceDuration, maxServiceDuration].
 * @param {ComputeEnvironment} env the environment
 * @returns {number} seconds
 */
export function defaultServiceDuration(env: ComputeEnvironment): number {
  const min = env.minServiceDuration ?? 0
  const max = env.maxServiceDuration ?? Number.POSITIVE_INFINITY
  return Math.min(Math.max(DEFAULT_SERVICE_DURATION_SECONDS, min), max)
}

/**
 * Normalizes an explicit resource request against an environment, mirroring ocean-node's
 * `checkAndFillMissingResources` (compute_engine_base): it walks the environment's own resources
 * (so an id the environment does not advertise is dropped, as the node never looks at it), fills
 * an omitted or zero request to the resource's min, raises a below-min or negative amount to the
 * min, and rejects an amount above the resource's max. It also rejects an amount that cannot be
 * granted right now, matching the node's separate availability gate. Zero amounts are omitted.
 * @param {ComputeResource[]} envResources the environment's resources
 * @param {ComputeResourceRequest[]} requested the caller's explicit resources
 * @returns {{ resources: ComputeResourceRequest[] } | { code: ServiceEnvRejectionCode; reason:
 * string }} the normalized requests, or the first reason it cannot be booked
 */
export function normalizeExplicitResources(
  envResources: ComputeResource[],
  requested: ComputeResourceRequest[]
):
  | { resources: ComputeResourceRequest[] }
  | { code: ServiceEnvRejectionCode; reason: string } {
  const out: ComputeResourceRequest[] = []
  for (const res of envResources) {
    const amount = requested.find((r) => r.id === res.id)?.amount
    const min = (res.min ?? 0) > 0 ? (res.min ?? 0) : 0
    const max = res.max ?? 0
    let desired: number
    // `!amount` (node's `!desired`) is true for an absent, zero or NaN amount -> fill to min; a
    // negative amount is truthy, so it falls through and is raised to the min below.
    if (!amount) {
      desired = min
    } else {
      desired = amount < min ? min : amount
      if (desired > max)
        return {
          code: 'RESOURCE_OVER_MAX',
          reason: `not enough ${res.id}: requested ${amount}, but max is ${max}`
        }
    }
    if (desired <= 0) continue
    if (grantableAmount(res) < desired)
      return {
        code: 'SHARED_RESOURCES',
        reason: `${res.id} cannot be granted now (needs ${desired})`
      }
    out.push({ id: res.id, amount: desired })
  }
  return { resources: out }
}

/** A constraint failure, or null when the phase passed (side effects already applied). */
type ConstraintFailure = { code: ServiceEnvRejectionCode; reason: string } | null

/**
 * Applies an environment's cross-resource `constraints` to a resource request, mirroring
 * ocean-node's checkResourceConstraints (compute_engine_base). It runs the same two-phase
 * settle, so the result does not depend on the order resources appear in the environment: every
 * floor first (direct per-parent minima, then aggregate minima summed across parents), raising a
 * target up to its floor (inserting it when the request omitted it), then every ceiling,
 * rejecting a request that exceeds one. A floor that needs more than the target's own max is
 * unsatisfiable. Operates on a copy; the input is not mutated.
 * @param {ComputeEnvironment} env the environment (reads resources[].constraints, min, max, inUse)
 * @param {ComputeResourceRequest[]} resources the request to settle
 * @returns {{ resources: ComputeResourceRequest[] } | { code: ServiceEnvRejectionCode; reason:
 * string }} the settled requests (zero amounts omitted), or the first constraint it cannot meet
 */
export function applyResourceConstraints(
  env: ComputeEnvironment,
  resources: ComputeResourceRequest[]
):
  | { resources: ComputeResourceRequest[] }
  | { code: ServiceEnvRejectionCode; reason: string } {
  const envResources = env.resources ?? []
  const out: ComputeResourceRequest[] = resources.map((r) => ({ ...r }))

  const amountOf = (id: string): number => out.find((r) => r.id === id)?.amount ?? 0
  const setAmount = (id: string, amount: number): void => {
    const found = out.find((r) => r.id === id)
    if (found) found.amount = amount
    else out.push({ id, amount })
  }
  const maxOf = (id: string): number => envResources.find((r) => r.id === id)?.max ?? 0
  const groupIds = (type: string): string[] =>
    envResources.filter((r) => r.type === type).map((r) => r.id)
  const groupAmount = (ids: string[]): number =>
    ids.reduce((sum, id) => sum + amountOf(id), 0)
  const groupMax = (ids: string[]): number => ids.reduce((sum, id) => sum + maxOf(id), 0)
  // Raise members of a group until their combined amount grows by `deficit`, preferring the most
  // available (lowest inUse) then config order, never exceeding any member's own max.
  const bumpGroupToFloor = (ids: string[], deficit: number): void => {
    let remaining = deficit
    const candidates = ids
      .map((id) => ({
        id,
        current: amountOf(id),
        headroom: maxOf(id) - amountOf(id),
        inUse: envResources.find((r) => r.id === id)?.inUse ?? 0
      }))
      .filter((c) => c.headroom > 0)
      .sort((a, b) => a.inUse - b.inUse)
    for (const c of candidates) {
      if (remaining <= 0) break
      const bump = Math.min(c.headroom, remaining)
      setAmount(c.id, c.current + bump)
      remaining -= bump
    }
  }

  // Non-aggregate constraints, one phase: 'min' raises targets to their floor (rejecting when a
  // floor exceeds the target's max), 'max' rejects a ceiling violation.
  const direct = (phase: 'min' | 'max'): ConstraintFailure => {
    for (const parent of envResources) {
      if (!parent.constraints?.length) continue
      const parentAmount = amountOf(parent.id)
      if (parentAmount <= 0) continue
      for (const c of parent.constraints) {
        if (c.aggregate) continue
        const perUnit = c.perUnit !== false
        const isGroup = c.type !== undefined
        const targetIds = isGroup ? groupIds(c.type as string) : [c.id as string]
        const label = isGroup ? `${c.type} resources` : String(c.id)
        const current = isGroup ? groupAmount(targetIds) : amountOf(c.id as string)
        if (phase === 'min' && c.min !== undefined) {
          const requiredMin = perUnit ? parentAmount * c.min : c.min
          if (current < requiredMin) {
            const targetMax = isGroup ? groupMax(targetIds) : maxOf(c.id as string)
            if (requiredMin > targetMax)
              return {
                code: 'RESOURCE_CONSTRAINT',
                reason: `${parentAmount} ${parent.id} requires at least ${requiredMin} ${label}, but max is ${targetMax}`
              }
            if (isGroup) bumpGroupToFloor(targetIds, requiredMin - current)
            else setAmount(c.id as string, requiredMin)
          }
        }
        if (phase === 'max' && c.max !== undefined) {
          const requiredMax = perUnit ? parentAmount * c.max : c.max
          if (current > requiredMax)
            return {
              code: 'RESOURCE_CONSTRAINT',
              reason: `too much ${label} for ${parentAmount} ${parent.id}: max allowed ${requiredMax}, requested ${current}`
            }
        }
      }
    }
    return null
  }

  // Aggregate constraints sum each parent's contribution into one shared single-`id` target.
  const aggregate = (): ConstraintFailure => {
    const summedMin = new Map<string, number>()
    const summedMax = new Map<string, number>()
    for (const parent of envResources) {
      if (!parent.constraints?.length) continue
      const parentAmount = amountOf(parent.id)
      if (parentAmount <= 0) continue
      for (const c of parent.constraints) {
        if (!c.aggregate || c.id === undefined) continue
        const perUnit = c.perUnit !== false
        if (c.min !== undefined)
          summedMin.set(
            c.id,
            (summedMin.get(c.id) ?? 0) + (perUnit ? parentAmount * c.min : c.min)
          )
        if (c.max !== undefined)
          summedMax.set(
            c.id,
            (summedMax.get(c.id) ?? 0) + (perUnit ? parentAmount * c.max : c.max)
          )
      }
    }
    for (const [targetId, requiredMin] of summedMin) {
      if (amountOf(targetId) < requiredMin) {
        const targetMax = maxOf(targetId)
        if (requiredMin > targetMax)
          return {
            code: 'RESOURCE_CONSTRAINT',
            reason: `aggregate constraint requires at least ${requiredMin} ${targetId}, but max is ${targetMax}`
          }
        setAmount(targetId, requiredMin)
      }
    }
    for (const [targetId, requiredMax] of summedMax) {
      if (amountOf(targetId) > requiredMax)
        return {
          code: 'RESOURCE_CONSTRAINT',
          reason: `too much ${targetId}: aggregate max allowed ${requiredMax}, requested ${amountOf(targetId)}`
        }
    }
    return null
  }

  const failure = direct('min') ?? aggregate() ?? direct('max')
  if (failure) return failure
  return { resources: out.filter((r) => r.amount > 0) }
}

/**
 * Plans the service on one environment.
 * @param {ServiceEnvCandidate} candidate the environment (and the caller's ref)
 * @param {ServiceEnvRequest} request chain, requirements or resources, token, duration
 * @param {EnvAccessVerdict} access the consumer's access verdict; default 'allowed'
 * @returns {ServiceEnvPlan | ServiceEnvRejection} a plan (has `resources`) or a rejection
 * (has `code`)
 */
export function planServiceOnEnv<T = unknown>(
  candidate: ServiceEnvCandidate<T>,
  request: ServiceEnvRequest,
  access: EnvAccessVerdict = 'allowed'
): ServiceEnvPlan<T> | ServiceEnvRejection<T> {
  const { env } = candidate
  const { chainId } = request
  const reject = (
    code: ServiceEnvRejectionCode,
    reason: string
  ): ServiceEnvRejection<T> => ({ candidate, code, reason })

  if (env.features?.services === false)
    return reject('SERVICES_DISABLED', 'services are disabled')
  if (access === 'denied')
    return reject(
      'ACCESS_DENIED',
      "the consumer is not on this environment's access list"
    )

  const schedules = env.fees?.[String(chainId)] ?? []
  const tokens = schedules.map((f) => f.feeToken)
  if (!tokens.length)
    return reject('NO_PRICING_ON_CHAIN', `no pricing on chain ${chainId}`)

  let paymentToken: string | undefined
  const wanted =
    request.paymentToken === undefined
      ? []
      : Array.isArray(request.paymentToken)
        ? request.paymentToken
        : [request.paymentToken]
  if (wanted.length) {
    for (const w of wanted) {
      paymentToken = tokens.find((t) => t.toLowerCase() === String(w).toLowerCase())
      if (paymentToken) break
    }
    if (!paymentToken)
      return reject(
        'TOKEN_NOT_ACCEPTED',
        `does not accept ${wanted.join(' or ')} on chain ${chainId} (accepts: ${tokens.join(', ')})`
      )
  } else if (tokens.length === 1) {
    ;[paymentToken] = tokens
  } else {
    return reject(
      'TOKEN_AMBIGUOUS',
      `accepts several payment tokens on chain ${chainId} (${tokens.join(', ')}); choose one`
    )
  }

  const durationSeconds = request.durationSeconds ?? defaultServiceDuration(env)
  // NaN/Infinity/<=0 would slip past the min/max checks below (NaN < min is false) and
  // reach the node with a NaN cost that corrupts ranking; reject it up front.
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
    return reject(
      'DURATION_INVALID',
      `duration ${durationSeconds}s is not a positive number of seconds`
    )
  if (env.minServiceDuration !== undefined && durationSeconds < env.minServiceDuration)
    return reject(
      'DURATION_BELOW_MIN',
      `duration ${durationSeconds}s is below the environment minimum of ${env.minServiceDuration}s`
    )
  if (env.maxServiceDuration !== undefined && durationSeconds > env.maxServiceDuration)
    return reject(
      'DURATION_ABOVE_MAX',
      `duration ${durationSeconds}s is above the environment maximum of ${env.maxServiceDuration}s`
    )

  let resources: ComputeResourceRequest[]
  let gpu: ServiceEnvPlan<T>['gpu'] = null
  let shortfalls: ServiceEnvPlan<T>['shortfalls'] = []
  if (request.resources) {
    const normalized = normalizeExplicitResources(env.resources ?? [], request.resources)
    if ('code' in normalized) return reject(normalized.code, normalized.reason)
    ;({ resources } = normalized)
  } else {
    const envResources = env.resources ?? []
    const sizing = sizeSharedResources(envResources, request.requirements)
    if (sizing === null)
      return reject(
        'SHARED_RESOURCES',
        "insufficient cpu/ram/disk for the template's recommended resources"
      )
    // sizeSharedResources only sizes the ids the template declares. The node, though,
    // force-books every non-GPU resource with min > 0 that a request leaves out and bills it
    // (the same rule the GPU block below applies to mandatory GPUs), so a template that omits
    // cpu/ram/disk would otherwise make `resources` and `cost` understate the real booking.
    // Add those mandatory shared resources at their min here. (GPUs are handled separately.)
    const sharedRequests = [...sizing.requests]
    for (const res of envResources) {
      if (res.type === 'gpu' || (res.min ?? 0) <= 0 || res.id in sizing.amounts) continue
      const amount = Math.ceil(res.min ?? 0)
      if (grantableAmount(res) < amount)
        return reject(
          'SHARED_RESOURCES',
          `environment force-books ${res.id} (min ${res.min ?? 0}) that cannot be granted now`
        )
      sharedRequests.push({ id: res.id, amount })
    }
    const fees: Record<string, number> = {}
    const schedule = schedules.find((f) => f.feeToken === paymentToken)
    for (const p of schedule?.prices ?? []) fees[p.id] = Number(p.price)
    const gpuRequirement = gpuRequirementOf(request.requirements)
    const candidates = planGpuLayouts({
      gpuResources: envResources.filter((r) => r.type === 'gpu'),
      requirement: gpuRequirement,
      fees,
      forcedGpuCount: request.forcedGpuCount
    })
    if (candidates.length === 0)
      return reject(
        'GPU_LAYOUT',
        request.forcedGpuCount !== undefined
          ? `no free GPU layout with exactly ${request.forcedGpuCount} GPU(s) fits`
          : 'no free GPU layout fits'
      )
    const [cheapest] = candidates
    let { gpuRequests } = cheapest
    // planGpuLayouts folds every min>0 GPU into the chosen layout when a GPU IS requested, but
    // when the template recommends none it returns an empty plan. The node still force-books
    // each GPU resource with min>0 and bills it (ServiceResources rule), so add those here;
    // otherwise `resources` and `cost` would understate a booking the node will make.
    if (!gpuRequirement) {
      for (const res of envResources.filter(
        (r) => r.type === 'gpu' && (r.min ?? 0) > 0
      )) {
        const amount = isPooledGpuResource(res)
          ? (res.total ?? res.max ?? 0)
          : Math.ceil(res.min ?? 0)
        if (amount <= 0 || grantableAmount(res) < amount)
          return reject(
            'GPU_LAYOUT',
            `environment force-books GPU ${res.id} (min ${res.min ?? 0}) that cannot be granted now`
          )
        gpuRequests = [...gpuRequests, { id: res.id, amount }]
      }
      // Mandatory GPUs spanning different groups are not bookable as one layout, and
      // validateGpuPlan rejects such a plan (assertSingleGpuGroup) — reject here too so the
      // selection and the re-validation agree.
      const group = assertSingleGpuGroup(
        envResources.filter((r) => r.type === 'gpu'),
        gpuRequests
      )
      if (group.ok === false) return reject('GPU_LAYOUT', group.reason)
    }
    resources = [...sharedRequests, ...gpuRequests]
    ;({ shortfalls } = sizing)
    if (cheapest.layout && cheapest.groupKey !== null)
      gpu = {
        count: cheapest.layout.gpuCount,
        layout: cheapest.layout,
        groupKey: cheapest.groupKey
      }
  }

  // Settle the environment's cross-resource constraints (e.g. a GPU requiring N cpu) exactly as
  // the node does, on the final request of either path. A no-op when nothing declares one, so it
  // only engages for environments that carry `constraints`.
  const constrained = applyResourceConstraints(env, resources)
  if ('code' in constrained) return reject(constrained.code, constrained.reason)
  ;({ resources } = constrained)

  // applyResourceConstraints runs after the GPU-group checks above, and a `type: 'gpu'` group
  // constraint settles through bumpGroupToFloor over every GPU group (not one). That can leave
  // `resources` booking GPUs from different groups, which the caller's pre-payment re-check
  // (validateGpuPlan -> assertSingleGpuGroup) rejects. Re-assert single-group on the settled
  // request so selection and re-validation agree. A no-op unless a constraint raised GPUs.
  const gpuGroup = assertSingleGpuGroup(
    (env.resources ?? []).filter((r) => r.type === 'gpu'),
    resources
  )
  if (gpuGroup.ok === false) return reject('GPU_LAYOUT', gpuGroup.reason)

  // Mirror the node's separate availability gate (checkIfResourcesAreAvailable), which runs on
  // the final request after checkResourceConstraints. A constraint floor raises an amount using
  // only the resource's `max` as headroom (bumpGroupToFloor/setAmount, exactly like the node),
  // so it can demand more than can be granted right now; the node then refuses the booking.
  // Reject it here too, with grantableAmount as the availability proxy the rest of this file
  // already uses. A no-op outside the constraint path (every other amount is grantable by
  // construction), so it only ever catches a constraint over-allocating.
  const envById = new Map((env.resources ?? []).map((r) => [r.id, r]))
  for (const r of resources) {
    const res = envById.get(r.id)
    if (res && grantableAmount(res) < r.amount)
      return reject(
        'RESOURCE_CONSTRAINT',
        `${r.id} cannot be granted now (constraint needs ${r.amount})`
      )
  }

  const cost = estimateServiceCost(env, chainId, paymentToken, resources, durationSeconds)
  if (cost === null)
    return reject('NO_PRICING_ON_CHAIN', `no pricing on chain ${chainId}`)
  return {
    candidate,
    paymentToken,
    durationSeconds,
    resources,
    gpu,
    shortfalls,
    cost,
    access
  }
}

/**
 * Plans the service on every candidate environment and ranks the usable ones: verified
 * access before 'unknown', then `compare` (default: cheapest, then environment id).
 * @param {SelectServiceEnvParams} params candidates, request, access verdicts and ranking
 * @returns {ServiceEnvSelection} ranked plans, the best one, and every rejection with its reason
 */
export function selectServiceEnvironments<T = unknown>(
  params: SelectServiceEnvParams<T>
): ServiceEnvSelection<T> {
  const plans: Array<ServiceEnvPlan<T>> = []
  const rejected: Array<ServiceEnvRejection<T>> = []
  for (const candidate of params.candidates ?? []) {
    const excluded = params.exclude?.(candidate)
    if (excluded) {
      rejected.push({ candidate, code: 'EXCLUDED', reason: excluded })
      continue
    }
    const result = planServiceOnEnv(
      candidate,
      params,
      params.access?.(candidate) ?? 'allowed'
    )
    if ('code' in result) rejected.push(result)
    else plans.push(result)
  }
  const compare =
    params.compare ??
    ((a: ServiceEnvPlan<T>, b: ServiceEnvPlan<T>) =>
      a.cost.costHuman - b.cost.costHuman ||
      a.candidate.env.id.localeCompare(b.candidate.env.id))
  plans.sort(
    (a, b) =>
      Number(a.access === 'unknown') - Number(b.access === 'unknown') || compare(a, b)
  )
  return { plans, best: plans[0] ?? null, rejected }
}
