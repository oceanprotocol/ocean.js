import { expect } from 'chai'
import {
  AccessListCheck,
  checkEnvAccess,
  createAccessListCheck,
  defaultServiceDuration,
  getEnvAccessRequirements,
  gpuRequirementOf,
  planServiceOnEnv,
  selectServiceEnvironments,
  ServiceEnvCandidate,
  ServiceEnvPlan,
  ServiceEnvRejection
} from '../../src/utils/ServiceEnvSelection.js'
import {
  ComputeEnvironment,
  TemplateResourceRequirement
} from '../../src/@types/index.js'

const TOKEN = '0x00000000000000000000000000000000000000Aa'
const OTHER_TOKEN = '0x0000000000000000000000000000000000000009'
const ME = '0x00000000000000000000000000000000000000Bb'
const LIST = '0xcb7Db55Ca9Aa9C3b25F5Bc266da63317fa02086a'
const CHAIN = 8996

// 32 cores / 128 GiB / 500 GiB and two free 48 GB cards; cpu priced per call, gpu0 2, gpu1 3.
function makeEnv(
  id: string,
  cpuPrice: number,
  overrides: Partial<ComputeEnvironment> = {}
): ComputeEnvironment {
  const card = { description: 'NVIDIA A6000', memoryTotal: '49140 MiB' }
  return {
    id,
    consumerAddress: '0x0000000000000000000000000000000000000002',
    runningJobs: 0,
    resources: [
      { id: 'cpu', type: 'cpu', total: 32, min: 1, max: 32, inUse: 0 },
      { id: 'ram', type: 'ram', total: 128, min: 1, max: 128, inUse: 0 },
      { id: 'disk', type: 'disk', total: 500, min: 1, max: 500, inUse: 0 },
      {
        id: 'gpu0',
        type: 'gpu',
        kind: 'discrete',
        total: 1,
        min: 0,
        max: 1,
        inUse: 0,
        ...card
      },
      {
        id: 'gpu1',
        type: 'gpu',
        kind: 'discrete',
        total: 1,
        min: 0,
        max: 1,
        inUse: 0,
        ...card
      }
    ],
    fees: {
      [String(CHAIN)]: [
        {
          feeToken: TOKEN,
          prices: [
            { id: 'cpu', price: cpuPrice },
            { id: 'ram', price: 0 },
            { id: 'disk', price: 0 },
            { id: 'gpu0', price: 2 },
            { id: 'gpu1', price: 3 }
          ]
        }
      ]
    },
    ...overrides
  }
}

const REQUIREMENTS: TemplateResourceRequirement[] = [
  { id: 'cpu', recommended: 8, unit: 'cores' },
  { id: 'ram', recommended: 32, unit: 'GB' },
  { id: 'disk', recommended: 100, unit: 'GB' },
  {
    kind: 'discrete',
    type: 'gpu',
    recommended: 40,
    unit: 'GB',
    gpuCountEnv: 'TP',
    layouts: [{ gpuCount: 1 }, { gpuCount: 2, vramPerGpu: 24 }]
  }
]

const candidates: Array<ServiceEnvCandidate<string>> = [
  { env: makeEnv('envB', 5), ref: 'node-1' },
  { env: makeEnv('envA', 1), ref: 'node-2' },
  { env: makeEnv('envC', 1, { features: { services: false } }), ref: 'node-3' }
]
const base = { candidates, chainId: CHAIN, requirements: REQUIREMENTS }

const ids = (plans: Array<ServiceEnvPlan<string>>) => plans.map((p) => p.candidate.env.id)
const amounts = (p: ServiceEnvPlan<string>) =>
  p.resources.map((r) => `${r.id}=${r.amount}`).join(',')
const codes = (rejected: Array<ServiceEnvRejection<string>>) =>
  rejected.map((r) => `${r.candidate.env.id}:${r.code}`)

describe('ServiceEnvSelection', () => {
  describe('selectServiceEnvironments', () => {
    it('ranks usable environments cheapest first and explains the rest', () => {
      const s = selectServiceEnvironments(base)
      expect(ids(s.plans)).to.deep.equal(['envA', 'envB'])
      expect(s.best).to.equal(s.plans[0])
      expect(s.best.candidate.ref).to.equal('node-2')
      expect(s.best.durationSeconds).to.equal(3600)
      expect(amounts(s.best)).to.equal('cpu=8,ram=30,disk=94,gpu0=1')
      expect(s.best.gpu).to.deep.include({ count: 1, groupKey: 'NVIDIA A6000' })
      expect(s.best.cost.costHuman).to.equal(600)
      expect(s.plans[1].cost.costHuman).to.equal(2520)
      expect(s.best.shortfalls).to.deep.equal([])
      expect(codes(s.rejected)).to.deep.equal(['envC:SERVICES_DISABLED'])
    })

    it("returns the environment's own spelling of the fee token", () => {
      const s = selectServiceEnvironments({ ...base, paymentToken: TOKEN.toLowerCase() })
      expect(s.best.paymentToken).to.equal(TOKEN)
      expect(s.best.cost.feeToken).to.equal(TOKEN)
    })

    it('takes the first accepted token of a preference list', () => {
      const s = selectServiceEnvironments({ ...base, paymentToken: [OTHER_TOKEN, TOKEN] })
      expect(s.best.paymentToken).to.equal(TOKEN)
    })

    it('rejects a token the environment does not accept', () => {
      const s = selectServiceEnvironments({ ...base, paymentToken: OTHER_TOKEN })
      expect(s.best).to.equal(null)
      expect(codes(s.rejected)).to.deep.equal([
        'envB:TOKEN_NOT_ACCEPTED',
        'envA:TOKEN_NOT_ACCEPTED',
        'envC:SERVICES_DISABLED'
      ])
    })

    it('rejects every environment on a chain it has no pricing for', () => {
      const s = selectServiceEnvironments({ ...base, chainId: 1 })
      expect(s.plans).to.have.length(0)
      expect(s.rejected[0].code).to.equal('NO_PRICING_ON_CHAIN')
      expect(s.rejected[0].reason).to.equal('no pricing on chain 1')
    })

    it('honours a forced GPU count', () => {
      const two = selectServiceEnvironments({ ...base, forcedGpuCount: 2 })
      expect(amounts(two.best)).to.equal('cpu=8,ram=30,disk=94,gpu0=1,gpu1=1')
      expect(two.best.gpu.count).to.equal(2)
      expect(two.best.cost.costHuman).to.equal(780)
      const three = selectServiceEnvironments({ ...base, forcedGpuCount: 3 })
      expect(three.best).to.equal(null)
      expect(three.rejected[0].code).to.equal('GPU_LAYOUT')
      expect(three.rejected[0].reason).to.contain('exactly 3 GPU(s)')
    })

    it('normalizes explicit resources against the env (fills mins, drops unknown ids), without GPU planning', () => {
      const s = selectServiceEnvironments({
        ...base,
        resources: [
          { id: 'cpu', amount: 2 },
          { id: 'zz', amount: 1 }
        ]
      })
      // cpu kept at 2; ram/disk (min 1) filled in as the node would; unknown id 'zz' dropped
      // (the node never looks at a resource it does not advertise); gpus (min 0) omitted.
      expect(amounts(s.best)).to.equal('cpu=2,ram=1,disk=1')
      expect(s.best.gpu).to.equal(null)
      expect(s.best.cost.costHuman).to.equal(120) // cpu 2 * 1 * 60; ram/disk priced 0
      expect(s.best.cost.unpricedResourceIds).to.deep.equal([])
    })

    it('ranks verified access before unknown, whatever the price', () => {
      const s = selectServiceEnvironments({
        ...base,
        access: (c) => (c.env.id === 'envA' ? 'unknown' : undefined)
      })
      expect(ids(s.plans)).to.deep.equal(['envB', 'envA'])
      expect(s.plans[1].access).to.equal('unknown')
      expect(s.plans[0].access).to.equal('allowed')
    })

    it('drops denied and caller-excluded environments', () => {
      const s = selectServiceEnvironments({
        ...base,
        access: (c) => (c.env.id === 'envA' ? 'denied' : 'allowed'),
        exclude: (c) => (c.env.id === 'envB' ? 'benchmark environment' : null)
      })
      expect(s.best).to.equal(null)
      expect(codes(s.rejected)).to.deep.equal([
        'envB:EXCLUDED',
        'envA:ACCESS_DENIED',
        'envC:SERVICES_DISABLED'
      ])
      expect(s.rejected[0].reason).to.equal('benchmark environment')
    })

    it('lets the caller replace the ranking', () => {
      const s = selectServiceEnvironments({
        ...base,
        durationSeconds: 7200,
        compare: (a, b) => b.cost.costHuman - a.cost.costHuman
      })
      expect(ids(s.plans)).to.deep.equal(['envB', 'envA'])
      expect(s.plans[1].cost.costHuman).to.equal(1200)
    })

    it('handles no candidates', () => {
      const s = selectServiceEnvironments({ chainId: CHAIN, candidates: [] })
      expect(s).to.deep.equal({ plans: [], best: null, rejected: [] })
    })
  })

  describe('planServiceOnEnv', () => {
    const bounded = makeEnv('bounded', 1, {
      minServiceDuration: 7200,
      maxServiceDuration: 9000
    })
    bounded.fees[String(CHAIN)].push({ feeToken: OTHER_TOKEN, prices: [] })
    const candidate = { env: bounded }
    const code = (r: ServiceEnvPlan | ServiceEnvRejection) =>
      'code' in r ? r.code : 'PLAN'

    it('asks for a token when the environment accepts several', () => {
      expect(code(planServiceOnEnv(candidate, { chainId: CHAIN }))).to.equal(
        'TOKEN_AMBIGUOUS'
      )
    })

    it('clamps the default duration into the environment bounds', () => {
      const r = planServiceOnEnv(candidate, { chainId: CHAIN, paymentToken: TOKEN })
      expect((r as ServiceEnvPlan).durationSeconds).to.equal(7200)
      expect(defaultServiceDuration(bounded)).to.equal(7200)
      expect(defaultServiceDuration(makeEnv('x', 1))).to.equal(3600)
      expect(
        defaultServiceDuration(makeEnv('x', 1, { maxServiceDuration: 600 }))
      ).to.equal(600)
    })

    it('rejects an explicit duration outside the bounds', () => {
      const req = { chainId: CHAIN, paymentToken: TOKEN }
      expect(
        code(planServiceOnEnv(candidate, { ...req, durationSeconds: 600 }))
      ).to.equal('DURATION_BELOW_MIN')
      expect(
        code(planServiceOnEnv(candidate, { ...req, durationSeconds: 10000 }))
      ).to.equal('DURATION_ABOVE_MAX')
    })

    it('rejects a non-finite or non-positive duration before the bounds checks', () => {
      const req = { chainId: CHAIN, paymentToken: TOKEN }
      for (const durationSeconds of [NaN, Infinity, 0, -5]) {
        expect(code(planServiceOnEnv(candidate, { ...req, durationSeconds }))).to.equal(
          'DURATION_INVALID'
        )
      }
    })

    it('rejects when cpu/ram/disk cannot be granted', () => {
      const small = makeEnv('small', 1)
      small.resources = small.resources.filter((r) => r.id !== 'cpu')
      const r = planServiceOnEnv(
        { env: small },
        { chainId: CHAIN, requirements: REQUIREMENTS }
      )
      expect(code(r)).to.equal('SHARED_RESOURCES')
    })

    it('reports a shortfall instead of rejecting when less than recommended is free', () => {
      const tight = makeEnv('tight', 1)
      tight.resources[0] = { id: 'cpu', type: 'cpu', total: 4, min: 1, max: 4, inUse: 0 }
      const r = planServiceOnEnv(
        { env: tight },
        { chainId: CHAIN, requirements: REQUIREMENTS }
      ) as ServiceEnvPlan
      expect(r.shortfalls).to.deep.equal([{ id: 'cpu', recommended: 8, allocated: 4 }])
      expect(r.resources[0]).to.deep.equal({ id: 'cpu', amount: 4 })
    })

    it('force-books the mandatory (min>0) cpu/ram/disk the node adds for a request with no requirements', () => {
      // The default env has cpu/ram/disk at min 1: the node force-books and bills them on
      // every job, so a request that declares nothing must still carry them.
      const r = planServiceOnEnv(
        { env: makeEnv('x', 1) },
        { chainId: CHAIN }
      ) as ServiceEnvPlan
      expect(r.resources).to.deep.equal([
        { id: 'cpu', amount: 1 },
        { id: 'ram', amount: 1 },
        { id: 'disk', amount: 1 }
      ])
      expect(r.gpu).to.equal(null)
      expect(r.cost.costHuman).to.equal(60) // cpu price 1 * 1 unit * 60 minutes (ram/disk free)
    })

    it('force-books a mandatory shared resource the template leaves out', () => {
      // Template declares ram and disk but not cpu; the env's cpu (min 1) must still be booked
      // and billed, or `resources`/`cost` would understate what the node runs.
      const r = planServiceOnEnv(
        { env: makeEnv('omit-cpu', 1) },
        {
          chainId: CHAIN,
          requirements: [
            { id: 'ram', recommended: 32, unit: 'GB' },
            { id: 'disk', recommended: 100, unit: 'GB' }
          ]
        }
      ) as ServiceEnvPlan
      expect(r.resources).to.deep.equal([
        { id: 'ram', amount: 30 },
        { id: 'disk', amount: 94 },
        { id: 'cpu', amount: 1 }
      ])
      expect(r.cost.costHuman).to.equal(60) // cpu 1 * 1 * 60 minutes; ram/disk priced 0
    })

    it('rejects when a mandatory shared resource the node force-books cannot be granted', () => {
      const env = makeEnv('busy-cpu', 1)
      // cpu is exhausted: the node would still force-book its min, so the plan is not bookable.
      env.resources = env.resources.map((r) =>
        r.id === 'cpu' ? { ...r, total: 1, max: 1, inUse: 1 } : r
      )
      const r = planServiceOnEnv(
        { env },
        { chainId: CHAIN, requirements: [{ id: 'ram', recommended: 32, unit: 'GB' }] }
      )
      expect(code(r)).to.equal('SHARED_RESOURCES')
    })

    it('rejects an explicit resource above the environment max (as the node throws)', () => {
      // cpu max is 32 on this env; 100 is over max -> the node would throw "Not enough cpu".
      const r = planServiceOnEnv(
        { env: makeEnv('over-max', 1) },
        { chainId: CHAIN, resources: [{ id: 'cpu', amount: 100 }] }
      )
      expect(code(r)).to.equal('RESOURCE_OVER_MAX')
      expect((r as ServiceEnvRejection).reason).to.contain('max is 32')
    })

    it('raises a below-min / negative explicit amount to the min and fills the rest, like the node', () => {
      const r = planServiceOnEnv(
        { env: makeEnv('neg', 1) },
        { chainId: CHAIN, resources: [{ id: 'cpu', amount: -2 }] }
      ) as ServiceEnvPlan
      // cpu -2 -> raised to its min (1); ram/disk (min 1) filled in.
      expect(r.resources).to.deep.equal([
        { id: 'cpu', amount: 1 },
        { id: 'ram', amount: 1 },
        { id: 'disk', amount: 1 }
      ])
      expect(r.cost.costHuman).to.equal(60) // cpu 1 * 1 * 60; ram/disk priced 0
    })

    it('force-books a mandatory (min>0) GPU the node adds even with no GPU requested', () => {
      const env = makeEnv('mandatory-gpu', 1)
      // gpu0 is now mandatory: the node books and bills it on every job on this env.
      env.resources = env.resources.map((r) => (r.id === 'gpu0' ? { ...r, min: 1 } : r))
      const r = planServiceOnEnv({ env }, { chainId: CHAIN }) as ServiceEnvPlan
      // The env's cpu/ram/disk (min 1) are force-booked too; only gpu0 and cpu are priced.
      expect(r.resources).to.deep.equal([
        { id: 'cpu', amount: 1 },
        { id: 'ram', amount: 1 },
        { id: 'disk', amount: 1 },
        { id: 'gpu0', amount: 1 }
      ])
      expect(r.cost.costHuman).to.equal(180) // cpu 1*60 + gpu0 2*60 (ram/disk free)
      expect(r.gpu).to.equal(null)
    })

    it('rejects when a mandatory GPU the node force-books cannot be granted', () => {
      const env = makeEnv('busy-mandatory-gpu', 1)
      env.resources = env.resources.map((r) =>
        r.id === 'gpu0' ? { ...r, min: 1, inUse: 1 } : r
      )
      expect(code(planServiceOnEnv({ env }, { chainId: CHAIN }))).to.equal('GPU_LAYOUT')
    })

    it('books several mandatory GPUs in the same group with no GPU requested', () => {
      const env = makeEnv('two-mandatory-gpu', 1) // gpu0 & gpu1 share a description/group
      env.resources = env.resources.map((r) => (r.type === 'gpu' ? { ...r, min: 1 } : r))
      const r = planServiceOnEnv({ env }, { chainId: CHAIN }) as ServiceEnvPlan
      expect(r.resources).to.deep.equal([
        { id: 'cpu', amount: 1 },
        { id: 'ram', amount: 1 },
        { id: 'disk', amount: 1 },
        { id: 'gpu0', amount: 1 },
        { id: 'gpu1', amount: 1 }
      ])
      expect(r.cost.costHuman).to.equal(360) // cpu 1*60 + (gpu0 2 + gpu1 3) * 1 * 60 minutes
    })

    it('rejects mandatory GPUs that span different groups', () => {
      const env = makeEnv('mixed-mandatory-gpu', 1)
      env.resources = env.resources.map((r) => {
        if (r.id === 'gpu0') return { ...r, min: 1 }
        if (r.id === 'gpu1') return { ...r, min: 1, description: 'NVIDIA H100' }
        return r
      })
      expect(code(planServiceOnEnv({ env }, { chainId: CHAIN }))).to.equal('GPU_LAYOUT')
    })

    it('raises cpu to an aggregate GPU floor and bills it (node ResourceConstraint example)', () => {
      // Two per-device GPUs, each {id:'cpu', min:1, max:4, aggregate:true} -> cpu in [2, 8].
      const env = makeEnv('agg-gpu', 1)
      env.resources = env.resources.map((r) =>
        r.type === 'gpu'
          ? { ...r, constraints: [{ id: 'cpu', min: 1, max: 4, aggregate: true }] }
          : r
      )
      const r = planServiceOnEnv(
        { env },
        {
          chainId: CHAIN,
          resources: [
            { id: 'cpu', amount: 1 },
            { id: 'gpu0', amount: 1 },
            { id: 'gpu1', amount: 1 }
          ]
        }
      ) as ServiceEnvPlan
      // cpu raised 1 -> 2 (1 per GPU, both rented); ram/disk filled to min.
      expect(r.resources).to.deep.equal([
        { id: 'cpu', amount: 2 },
        { id: 'ram', amount: 1 },
        { id: 'disk', amount: 1 },
        { id: 'gpu0', amount: 1 },
        { id: 'gpu1', amount: 1 }
      ])
      expect(r.cost.costHuman).to.equal(420) // cpu 2*60 + gpu0 2*60 + gpu1 3*60
    })

    it('rejects when an aggregate constraint ceiling is exceeded', () => {
      const env = makeEnv('agg-cap', 1)
      env.resources = env.resources.map((r) =>
        r.type === 'gpu'
          ? { ...r, constraints: [{ id: 'cpu', max: 4, aggregate: true }] }
          : r
      )
      const r = planServiceOnEnv(
        { env },
        {
          chainId: CHAIN,
          resources: [
            { id: 'cpu', amount: 20 },
            { id: 'gpu0', amount: 1 },
            { id: 'gpu1', amount: 1 }
          ]
        }
      )
      expect(code(r)).to.equal('RESOURCE_CONSTRAINT')
      expect((r as ServiceEnvRejection).reason).to.contain('max allowed 8')
    })

    it('raises cpu to a direct per-unit GPU floor', () => {
      const env = makeEnv('direct-gpu', 1)
      env.resources = env.resources.map((r) =>
        r.id === 'gpu0' ? { ...r, constraints: [{ id: 'cpu', min: 4 }] } : r
      )
      const r = planServiceOnEnv(
        { env },
        { chainId: CHAIN, resources: [{ id: 'gpu0', amount: 1 }] }
      ) as ServiceEnvPlan
      // gpu0 requires 4 cpu per unit; cpu filled to min 1 then raised to 4.
      expect(r.resources).to.deep.equal([
        { id: 'cpu', amount: 4 },
        { id: 'ram', amount: 1 },
        { id: 'disk', amount: 1 },
        { id: 'gpu0', amount: 1 }
      ])
      expect(r.cost.costHuman).to.equal(360) // cpu 4*60 + gpu0 2*60
    })

    it('rejects a constraint floor that exceeds the target max', () => {
      const env = makeEnv('impossible', 1)
      env.resources = env.resources.map((r) =>
        r.id === 'gpu0' ? { ...r, constraints: [{ id: 'cpu', min: 100 }] } : r
      )
      const r = planServiceOnEnv(
        { env },
        { chainId: CHAIN, resources: [{ id: 'gpu0', amount: 1 }] }
      )
      expect(code(r)).to.equal('RESOURCE_CONSTRAINT')
      expect((r as ServiceEnvRejection).reason).to.contain('max is 32')
    })

    it('rejects a constraint floor that cannot be granted now', () => {
      // Only 2 cpu free (inUse 30), but gpu0 requires 8: the node raises cpu to 8 and then
      // refuses it at its availability gate, so selection must reject rather than plan it.
      const env = makeEnv('starved', 1)
      env.resources = env.resources.map((r) =>
        r.id === 'cpu'
          ? { ...r, inUse: 30 }
          : r.id === 'gpu0'
            ? { ...r, constraints: [{ id: 'cpu', min: 8 }] }
            : r
      )
      const r = planServiceOnEnv(
        { env },
        { chainId: CHAIN, resources: [{ id: 'gpu0', amount: 1 }] }
      )
      expect(code(r)).to.equal('RESOURCE_CONSTRAINT')
      expect((r as ServiceEnvRejection).reason).to.contain('cannot be granted now')
    })

    it('rejects when a GPU group constraint settles across different groups', () => {
      // gpu0 and gpu1 are different models (groups); a type:'gpu' floor of 2 bumps gpu1 to meet
      // it, mixing groups. validateGpuPlan would reject that, so selection rejects it too.
      const env = makeEnv('mixed-groups', 1)
      env.resources = env.resources.map((r) =>
        r.id === 'gpu0'
          ? { ...r, description: 'NVIDIA A6000' }
          : r.id === 'gpu1'
            ? { ...r, description: 'NVIDIA H100' }
            : r.id === 'cpu'
              ? { ...r, constraints: [{ type: 'gpu', min: 2 }] }
              : r
      )
      const r = planServiceOnEnv(
        { env },
        {
          chainId: CHAIN,
          resources: [
            { id: 'cpu', amount: 1 },
            { id: 'gpu0', amount: 1 }
          ]
        }
      )
      expect(code(r)).to.equal('GPU_LAYOUT')
      expect((r as ServiceEnvRejection).reason).to.contain('mixes groups')
    })

    it('finds the GPU requirement', () => {
      expect(gpuRequirementOf(REQUIREMENTS).gpuCountEnv).to.equal('TP')
      expect(gpuRequirementOf(REQUIREMENTS.slice(0, 3))).to.equal(undefined)
      expect(gpuRequirementOf(undefined)).to.equal(undefined)
    })
  })

  describe('access', () => {
    const restricted = (access: ComputeEnvironment['access']) =>
      makeEnv('r', 1, { access })
    const answering =
      (answer: boolean | null, calls: string[] = []): AccessListCheck =>
      async (chainId, address) => {
        calls.push(`${chainId}:${address}`)
        return answer
      }
    const never: AccessListCheck = async () => {
      throw new Error('must not be called')
    }

    it('reads the static rule', () => {
      const open = { open: true, addressListed: false, lists: [] as unknown[] }
      expect(getEnvAccessRequirements(restricted(undefined), ME)).to.deep.equal(open)
      expect(
        getEnvAccessRequirements(restricted({ addresses: [], accessLists: null }), ME)
      ).to.deep.equal(open)
      expect(
        getEnvAccessRequirements(
          restricted({ addresses: [ME], accessLists: [{ '8453': [LIST] }] }),
          ME.toLowerCase()
        )
      ).to.deep.equal({
        open: false,
        addressListed: true,
        lists: [{ chainId: 8453, address: LIST }]
      })
    })

    it('allows an open environment and an allow-listed address without any read', async () => {
      expect(await checkEnvAccess(restricted(undefined), ME, never)).to.equal('allowed')
      expect(
        await checkEnvAccess(
          restricted({ addresses: [ME.toLowerCase()], accessLists: [{ '1': [LIST] }] }),
          ME,
          never
        )
      ).to.equal('allowed')
    })

    it('denies an address allow-list the consumer is not on', async () => {
      expect(
        await checkEnvAccess(restricted({ addresses: [TOKEN] }), ME, never)
      ).to.equal('denied')
    })

    it('follows the access-list contracts', async () => {
      const env = restricted({ addresses: [], accessLists: [{ '8453': [LIST] }] })
      const calls: string[] = []
      expect(await checkEnvAccess(env, ME, answering(true, calls))).to.equal('allowed')
      expect(calls).to.deep.equal([`8453:${LIST}`])
      expect(await checkEnvAccess(env, ME, answering(false))).to.equal('denied')
      expect(await checkEnvAccess(env, ME, answering(null))).to.equal('unknown')
      expect(await checkEnvAccess(env, ME, never)).to.equal('unknown')
    })

    it('honours the "never throws" contract against bad callbacks and malformed input', async () => {
      const env = restricted({ addresses: [], accessLists: [{ '8453': [LIST] }] })
      // A callback that throws synchronously must not reject checkEnvAccess.
      const syncThrow = (() => {
        throw new Error('boom')
      }) as unknown as AccessListCheck
      expect(await checkEnvAccess(env, ME, syncThrow)).to.equal('unknown')
      // A non-promise return is tolerated.
      const syncTrue = (() => true) as unknown as AccessListCheck
      expect(await checkEnvAccess(env, ME, syncTrue)).to.equal('allowed')
      // A non-boolean result is treated as unknown, never as a (wrong) denied.
      const nonBool = (async () => 1) as unknown as AccessListCheck
      expect(await checkEnvAccess(env, ME, nonBool)).to.equal('unknown')
      // A non-array `addresses` from a malformed node must not crash; it is ignored.
      const badAddresses = makeEnv('bad', 1, {
        access: { addresses: 'nope' } as unknown as ComputeEnvironment['access']
      })
      expect(getEnvAccessRequirements(badAddresses, ME)).to.deep.equal({
        open: true,
        addressListed: false,
        lists: []
      })
      expect(await checkEnvAccess(badAddresses, ME, never)).to.equal('allowed')
    })

    it('needs only one list to grant access, and unknown beats denied', async () => {
      const env = restricted({ accessLists: [{ '1': [LIST] }, { '8453': [LIST] }] })
      const byChain =
        (answers: Record<number, boolean | null>): AccessListCheck =>
        async (chainId) =>
          answers[chainId]
      expect(await checkEnvAccess(env, ME, byChain({ 1: null, 8453: true }))).to.equal(
        'allowed'
      )
      expect(await checkEnvAccess(env, ME, byChain({ 1: null, 8453: false }))).to.equal(
        'unknown'
      )
      expect(await checkEnvAccess(env, ME, byChain({ 1: false, 8453: false }))).to.equal(
        'denied'
      )
    })

    it('createAccessListCheck shares a pending read (case-insensitive key) but retries after a null', async () => {
      let asked = 0
      const check = createAccessListCheck(() => {
        asked++
        return undefined
      })
      // Concurrent calls, differing only in address case, share one pending promise.
      const p1 = check(8453, LIST, ME)
      const p2 = check(8453, LIST.toLowerCase(), ME)
      expect(p1).to.equal(p2)
      expect(await p1).to.equal(null)
      // The null was not cached, so a later call reads again (transient failures retry).
      expect(await check(8453, LIST, ME)).to.equal(null)
      expect(asked).to.equal(2)
      const throwing = createAccessListCheck(() => {
        throw new Error('rpc down')
      })
      expect(await throwing(1, LIST, ME)).to.equal(null)
    })
  })
})
