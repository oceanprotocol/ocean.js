import { assert, expect } from 'chai'
import { PrivateKey, decrypt } from 'eciesjs'
import { ProviderInstance, PROTOCOL_COMMANDS } from '../../src/index.js'
import { ServiceStatusNumber } from '../../src/@types/index.js'
import type {
  ComputeEnvironment,
  ComputeEnvironmentServiceOnDemand
} from '../../src/@types/index.js'
import { eciesencrypt } from '../../src/utils/eciesencrypt.js'

describe('Service on Demand client wiring', () => {
  it('protocol command strings match the ocean-node values exactly', () => {
    // These strings are the auth-signed `command` and the P2P dispatch key — they MUST
    // match ocean-node's PROTOCOL_COMMANDS verbatim or signatures/dispatch break.
    expect(PROTOCOL_COMMANDS.SERVICE_GET_TEMPLATES).to.equal('serviceGetTemplates')
    expect(PROTOCOL_COMMANDS.SERVICE_START).to.equal('serviceStart')
    expect(PROTOCOL_COMMANDS.SERVICE_STOP).to.equal('serviceStop')
    expect(PROTOCOL_COMMANDS.SERVICE_RESTART).to.equal('serviceRestart')
    expect(PROTOCOL_COMMANDS.SERVICE_GET_STATUS).to.equal('serviceGetStatus')
    expect(PROTOCOL_COMMANDS.SERVICE_LIST).to.equal('serviceList')
    expect(PROTOCOL_COMMANDS.SERVICE_EXTEND).to.equal('serviceExtend')
  })

  it('ServiceStatusNumber enum mirrors the node status codes', () => {
    expect(ServiceStatusNumber.Starting).to.equal(10)
    expect(ServiceStatusNumber.Running).to.equal(40)
    expect(ServiceStatusNumber.Restarting).to.equal(45)
    expect(ServiceStatusNumber.Stopped).to.equal(70)
    expect(ServiceStatusNumber.Expired).to.equal(75)
    expect(ServiceStatusNumber.Error).to.equal(99)
  })

  it('ProviderInstance exposes the service methods', () => {
    for (const m of [
      'getServiceTemplates',
      'serviceStart',
      'serviceStop',
      'serviceExtend',
      'serviceRestart',
      'getServiceStatus',
      'getServices'
    ]) {
      assert(
        typeof (ProviderInstance as any)[m] === 'function',
        `ProviderInstance.${m} should be a function`
      )
    }
  })

  it('eciesencrypt encrypts userData JSON to a node public key (hex)', () => {
    // userData objects are JSON-stringified then ECIES-encrypted to the node key; the
    // node decrypts the hex with its private key. Verify the round-trip the client relies on.
    const nodeKey = new PrivateKey()
    const userData = { MODEL_ID: 'Qwen/Qwen2.5-7B-Instruct' }
    const encryptedHex = eciesencrypt(nodeKey.publicKey.toHex(), JSON.stringify(userData))
    assert(/^[0-9a-fA-F]+$/.test(encryptedHex), 'encrypted userData should be hex')
    // eciesjs >= 0.5 returns a Uint8Array from decrypt(), not a Buffer
    const decrypted = JSON.parse(
      new TextDecoder().decode(decrypt(nodeKey.secret, Buffer.from(encryptedHex, 'hex')))
    )
    expect(decrypted).to.deep.equal(userData)
  })

  it('ComputeEnvironment.serviceOnDemand mirrors the node discovery block', () => {
    // The node (getComputeEnvironments) stamps a per-daemon `serviceOnDemand` block on each env
    // so a client can pin a free host port. This is a pure, additive type: HttpProvider returns
    // the parsed JSON verbatim, so the field must type-check and read back unchanged.
    const serviceOnDemand: ComputeEnvironmentServiceOnDemand = {
      nodeHost: 'node1.example.com',
      hostPortRange: [30000, 32767],
      usedHostPorts: [30000, 30500],
      maxPortsPerService: 64
    }
    const env: ComputeEnvironment = {
      id: 'env-1',
      consumerAddress: '0x0000000000000000000000000000000000000000',
      runningJobs: 0,
      fees: {},
      serviceOnDemand
    }
    // A client picks a port by choosing any value in hostPortRange NOT in usedHostPorts.
    const [start, end] = env.serviceOnDemand!.hostPortRange
    const free = []
    for (let p = start; p <= start + 2; p++)
      if (!env.serviceOnDemand!.usedHostPorts.includes(p)) free.push(p)
    expect(start).to.equal(30000)
    expect(end).to.equal(32767)
    expect(env.serviceOnDemand!.usedHostPorts).to.deep.equal([30000, 30500])
    expect(env.serviceOnDemand!.maxPortsPerService).to.equal(64)
    expect(free).to.deep.equal([30001, 30002]) // 30000 is used
  })

  it('ComputeEnvironment.serviceOnDemand is optional (absent on older nodes)', () => {
    // Older nodes and daemons without a Service-on-Demand config omit the block entirely;
    // the field is optional so those responses still type-check.
    const env: ComputeEnvironment = {
      id: 'env-1',
      consumerAddress: '0x0000000000000000000000000000000000000000',
      runningJobs: 0,
      fees: {}
    }
    expect(env.serviceOnDemand).to.equal(undefined)
  })

  describe('ports forwarding (serviceStart / serviceRestart request body)', () => {
    // An "agent signature" token short-circuits getSignedCommandParams with NO network call,
    // and omitting userData skips the node-public-key fetch — so stubbing global.fetch alone
    // captures the exact request body the provider builds, offline.
    const NODE = 'http://localhost:8000'
    const token = {
      consumerAddress: '0x0000000000000000000000000000000000000aBc',
      nonce: '1',
      signature: '0xsig'
    } as any
    let origFetch: typeof globalThis.fetch
    let captured: any

    beforeEach(() => {
      origFetch = globalThis.fetch
      captured = undefined
      globalThis.fetch = (async (_url: string, init: any) => {
        captured = JSON.parse(init.body)
        return {
          ok: true,
          json: async () => [{ serviceId: 'svc-1' }],
          text: async () => ''
        } as any
      }) as any
    })
    afterEach(() => {
      globalThis.fetch = origFetch
    })

    it('serviceStart forwards `ports` (and still forwards legacy `exposedPorts`)', async () => {
      // No `as any`: a well-typed ServiceStartParams, so this also pins that `ports` is a valid
      // field on the public type (tsx does not type-check, but `npm run build` does).
      await ProviderInstance.serviceStart(NODE, token, {
        environment: 'env-1',
        image: 'nginx',
        duration: 3600,
        payment: { chainId: 8996, token: '0xtoken' },
        exposedPorts: [9090],
        ports: [{ containerPort: 8080, hostPort: 30010 }, { containerPort: 8081 }]
      })
      expect(captured.ports).to.deep.equal([
        { containerPort: 8080, hostPort: 30010 },
        { containerPort: 8081 }
      ])
      expect(captured.exposedPorts).to.deep.equal([9090]) // legacy field still passes through
    })

    it('serviceRestart forwards `ports` when supplied (alongside other fields)', async () => {
      await ProviderInstance.serviceRestart(NODE, token, 'svc-1', {
        ports: [{ containerPort: 8080, hostPort: 30011 }],
        metadata: { run: 'v2' },
        dockerCmd: ['nginx', '-g', 'daemon off;']
      })
      expect(captured.ports).to.deep.equal([{ containerPort: 8080, hostPort: 30011 }])
      // the new spread must not disturb its neighbours
      expect(captured.metadata).to.deep.equal({ run: 'v2' })
      expect(captured.dockerCmd).to.deep.equal(['nginx', '-g', 'daemon off;'])
    })

    it('serviceRestart forwards an explicit empty `ports: []` (replace-with-none, not omit)', async () => {
      // Contract: `[] !== undefined`, so it IS sent — the node treats it as "no ports", distinct
      // from omitting `ports` (keep current). Guards against a truthiness-based simplification.
      await ProviderInstance.serviceRestart(NODE, token, 'svc-1', { ports: [] })
      expect(captured.ports).to.deep.equal([])
    })

    it('serviceRestart omits `ports` when not supplied (REUSE keeps current ports)', async () => {
      await ProviderInstance.serviceRestart(NODE, token, 'svc-1', {})
      expect(captured).to.not.have.property('ports')
    })

    it('serviceRestart never forwards the legacy `exposedPorts` (node ignores it on restart)', async () => {
      // `as any`: `exposedPorts` is intentionally OFF-type for ServiceRestartParams — the SDK
      // must drop it even if a caller forces it through.
      await ProviderInstance.serviceRestart(NODE, token, 'svc-1', {
        exposedPorts: [9090]
      } as any)
      expect(captured).to.not.have.property('exposedPorts')
      expect(captured).to.not.have.property('ports')
    })

    it('serviceRestart forwards `wipeCache: true` (alongside other fields)', async () => {
      // No `as any`: `wipeCache` is a valid, well-typed field on ServiceRestartParams. (The repo's
      // tsconfig includes only `src/**`, so neither `npm run build` nor `type-check` type-checks
      // this file — the typing is pinned by the src usage, not by the test.)
      await ProviderInstance.serviceRestart(NODE, token, 'svc-1', {
        wipeCache: true,
        metadata: { run: 'v2' }
      })
      expect(captured.wipeCache).to.equal(true)
      // the new spread must not disturb its neighbours
      expect(captured.metadata).to.deep.equal({ run: 'v2' })
    })

    it('serviceRestart forwards an explicit `wipeCache: false` (sent, not omitted)', async () => {
      // Contract: `false !== undefined`, so it IS sent. Guards against a truthiness-based
      // simplification that would silently drop an explicit false.
      await ProviderInstance.serviceRestart(NODE, token, 'svc-1', { wipeCache: false })
      expect(captured).to.have.property('wipeCache')
      expect(captured.wipeCache).to.equal(false)
    })

    it('serviceRestart omits `wipeCache` when not supplied (keeps the current cache)', async () => {
      await ProviderInstance.serviceRestart(NODE, token, 'svc-1', {})
      expect(captured).to.not.have.property('wipeCache')
    })
  })

  describe('wipeCache forwarding over P2P (serviceRestart)', () => {
    // The HTTP tests above cover the fetch body. P2pProvider builds its command payload by HAND
    // (a separate code path on-mcp uses), so a dropped `wipeCache` spread there would be invisible
    // to the fetch-based tests — pin it independently by stubbing sendP2pCommand.
    const PEER = '16Uiu2HAkuYfgjXoGcSSFHHUeHQZ7h4L4pSz3nJj9h9nR1aBcDeF'
    const token = {
      consumerAddress: '0x0000000000000000000000000000000000000aBc',
      nonce: '1',
      signature: '0xsig'
    } as any

    async function capturePayload(
      params: Record<string, unknown>
    ): Promise<Record<string, any>> {
      const p2p: any = ProviderInstance.getP2PProvider()
      const original = p2p.sendP2pCommand
      let payload: any
      p2p.sendP2pCommand = async (...args: any[]) => {
        payload = args[2] // (nodeUri, command, payload, auth, signal)
        return [{ serviceId: 'svc-1' }]
      }
      try {
        await p2p.serviceRestart(PEER, token, 'svc-1', params)
      } finally {
        p2p.sendP2pCommand = original
      }
      return payload
    }

    it('forwards `wipeCache: true` in the P2P payload', async () => {
      const payload = await capturePayload({ wipeCache: true })
      expect(payload.wipeCache).to.equal(true)
    })

    it('forwards an explicit `wipeCache: false` in the P2P payload', async () => {
      const payload = await capturePayload({ wipeCache: false })
      expect(payload).to.have.property('wipeCache')
      expect(payload.wipeCache).to.equal(false)
    })

    it('omits `wipeCache` from the P2P payload when not supplied', async () => {
      const payload = await capturePayload({})
      expect(payload).to.not.have.property('wipeCache')
    })
  })
})
