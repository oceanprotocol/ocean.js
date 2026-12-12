import { expect } from 'chai'
import { multiaddr } from '@multiformats/multiaddr'
import { BaseProvider } from '../../src/services/providers/BaseProvider.js'
import { indexingCapabilityContent } from '../../src/utils/IndexingCapability.js'
import type { P2pProviderRecord } from '../../src/services/providers/P2pProvider.js'
import type { NodeStatus, OceanNode } from '../../src/@types/index.js'

/**
 * `BaseProvider.findIndexingProviders` is the client half of ocean-node's "advertise indexing
 * capability over the DHT": a caller passes an ordinary chain id and gets back the nodes that
 * both announced the chain on the DHT and confirm it via their live status. These tests
 * exercise it end to end — the DHT-style provider lookup and the mandatory status confirmation
 * — against stubbed lookups rather than a live fleet.
 *
 * The confirmation step is the point of most of these cases: a DHT provider record can be stale
 * (a node does not revoke it when it stops indexing a chain, ocean-node #1658), so an
 * announcement is only a prefilter and detailed status is the source of truth.
 */
describe('findIndexingProviders (stubbed provider lookups — no live fleet)', () => {
  let provider: BaseProvider
  let p2p: ReturnType<BaseProvider['getP2PProvider']>
  let originalGetProvidersForString: typeof p2p.getProvidersForString
  let originalGetNodeStatus: typeof p2p.getNodeStatus

  beforeEach(() => {
    provider = new BaseProvider()
    p2p = provider.getP2PProvider()
    originalGetProvidersForString = p2p.getProvidersForString.bind(p2p)
    originalGetNodeStatus = p2p.getNodeStatus.bind(p2p)
  })

  afterEach(() => {
    // The P2P provider backing every BaseProvider is a process-wide singleton, so the stubs
    // installed below must be undone after each test rather than left to leak into the next.
    p2p.getProvidersForString = originalGetProvidersForString
    p2p.getNodeStatus = originalGetNodeStatus
  })

  function fakeRecord(id: string): P2pProviderRecord {
    return { id, multiaddrs: [multiaddr('/ip4/127.0.0.1/tcp/4001')] }
  }

  /** Maps a content string to the provider ids that "announce" it on the DHT. */
  function stubAnnouncements(byContent: Record<string, P2pProviderRecord[]>): void {
    p2p.getProvidersForString = (async (content: string) =>
      byContent[content] ?? []) as typeof p2p.getProvidersForString
  }

  /**
   * Maps a node id to the chain ids its *detailed* status reports as indexed. A node id with
   * no entry here throws when its status is requested, standing in for an unreachable node.
   */
  function stubStatus(byNodeId: Record<string, number[]>): void {
    p2p.getNodeStatus = (async (nodeUri: OceanNode) => {
      const id =
        typeof nodeUri === 'string' ? nodeUri : (nodeUri as { nodeId?: string }).nodeId
      const chains = id ? byNodeId[id] : undefined
      if (!chains) throw new Error(`unreachable node ${id}`)
      return {
        id,
        indexer: chains.map((chainId) => ({
          chainId: String(chainId),
          network: 'test',
          block: '1000'
        }))
      } as unknown as NodeStatus
    }) as typeof p2p.getNodeStatus
  }

  it('finds an announced node and confirms it via its detailed status', async () => {
    const content = indexingCapabilityContent({ chainId: 137 })
    stubAnnouncements({ [content]: [fakeRecord('nodeA')] })
    stubStatus({ nodeA: [1, 137, 8996] })

    const result = await provider.findIndexingProviders({ chainId: 137 })

    expect(result.providerIds).to.deep.equal(['nodeA'])
    expect(result.providers).to.have.lengthOf(1)
    expect(result.providers[0].node.nodeId).to.equal('nodeA')
    expect(result.providers[0].indexer).to.include({ chainId: '137', block: '1000' })
  })

  it('drops a stale announcement whose status no longer lists the chain', async () => {
    // nodeStale still has a DHT provider record for chain 137 (never revoked) but its status
    // no longer reports it — exactly the stale case the confirmation step exists to catch.
    const content = indexingCapabilityContent({ chainId: 137 })
    stubAnnouncements({ [content]: [fakeRecord('nodeFresh'), fakeRecord('nodeStale')] })
    stubStatus({ nodeFresh: [137], nodeStale: [1, 8996] })

    const result = await provider.findIndexingProviders({ chainId: 137 })

    // Both are visible as announcers...
    expect(result.providerIds).to.deep.equal(['nodeFresh', 'nodeStale'])
    // ...but only the one whose status confirms the chain survives.
    expect(result.providers.map((p) => p.node.nodeId)).to.deep.equal(['nodeFresh'])
  })

  it('drops an announcer whose status cannot be fetched', async () => {
    const content = indexingCapabilityContent({ chainId: 137 })
    stubAnnouncements({ [content]: [fakeRecord('nodeA'), fakeRecord('nodeDown')] })
    stubStatus({ nodeA: [137] }) // nodeDown has no entry -> status throws

    const result = await provider.findIndexingProviders({ chainId: 137 })

    expect(result.providerIds).to.deep.equal(['nodeA', 'nodeDown'])
    expect(result.providers.map((p) => p.node.nodeId)).to.deep.equal(['nodeA'])
  })

  it('returns an empty, typed result rather than throwing when no node announces the chain', async () => {
    stubAnnouncements({})
    stubStatus({})

    const result = await provider.findIndexingProviders({ chainId: 42161 })

    expect(result.providers).to.deep.equal([])
    expect(result.providerIds).to.deep.equal([])
    expect(result.partial).to.equal(undefined)
  })

  it('surfaces a partial/early-terminated DHT lookup', async () => {
    const content = indexingCapabilityContent({ chainId: 137 })
    stubAnnouncements({
      [content]: [{ ...fakeRecord('nodeA'), partial: true, error: 'DHT walk timed out' }]
    })
    stubStatus({ nodeA: [137] })

    const result = await provider.findIndexingProviders({ chainId: 137 })

    expect(result.partial).to.equal(true)
    expect(result.error).to.equal('DHT walk timed out')
    // A partial walk's hits are still real and still confirmed.
    expect(result.providers.map((p) => p.node.nodeId)).to.deep.equal(['nodeA'])
  })

  it('refuses to build a lookup for an invalid chain id', async () => {
    try {
      await provider.findIndexingProviders({ chainId: 0 })
      expect.fail('expected findIndexingProviders to reject chainId 0')
    } catch (err: any) {
      expect(err.message).to.match(/chainId/)
    }
  })
})
