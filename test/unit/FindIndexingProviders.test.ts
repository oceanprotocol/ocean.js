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
  let originalGetProvidersForStringResult: typeof p2p.getProvidersForStringResult
  let originalGetNodeStatus: typeof p2p.getNodeStatus

  beforeEach(() => {
    provider = new BaseProvider()
    p2p = provider.getP2PProvider()
    originalGetProvidersForStringResult = p2p.getProvidersForStringResult.bind(p2p)
    originalGetNodeStatus = p2p.getNodeStatus.bind(p2p)
  })

  afterEach(() => {
    // The P2P provider backing every BaseProvider is a process-wide singleton, so the stubs
    // installed below must be undone after each test rather than left to leak into the next.
    p2p.getProvidersForStringResult = originalGetProvidersForStringResult
    p2p.getNodeStatus = originalGetNodeStatus
  })

  function fakeRecord(id: string): P2pProviderRecord {
    return { id, multiaddrs: [multiaddr('/ip4/127.0.0.1/tcp/4001')] }
  }

  /** Maps a content string to the provider ids that "announce" it on the DHT. */
  function stubAnnouncements(byContent: Record<string, P2pProviderRecord[]>): void {
    p2p.getProvidersForStringResult = (async (content: string) => ({
      records: byContent[content] ?? []
    })) as typeof p2p.getProvidersForStringResult
  }

  /** Stubs a lookup that broke (optionally after finding some records). */
  function stubLookupFailure(records: P2pProviderRecord[], error: string): void {
    p2p.getProvidersForStringResult = (async () => ({
      records,
      error
    })) as typeof p2p.getProvidersForStringResult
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

  it('preserves announcer order in the result even when confirmed concurrently', async () => {
    // Confirmation runs with bounded concurrency, so the returned providers must still follow
    // the DHT record order rather than status-response arrival order. nodeSlow resolves last
    // but must still appear first.
    const content = indexingCapabilityContent({ chainId: 137 })
    stubAnnouncements({
      [content]: [fakeRecord('nodeSlow'), fakeRecord('nodeMid'), fakeRecord('nodeFast')]
    })
    const delays: Record<string, number> = { nodeSlow: 15, nodeMid: 8, nodeFast: 0 }
    p2p.getNodeStatus = (async (nodeUri: OceanNode) => {
      const id =
        typeof nodeUri === 'string' ? nodeUri : (nodeUri as { nodeId?: string }).nodeId
      await new Promise((resolve) => setTimeout(resolve, (id && delays[id]) || 0))
      return {
        id,
        indexer: [{ chainId: '137', network: 'test', block: '1000' }]
      } as unknown as NodeStatus
    }) as typeof p2p.getNodeStatus

    const result = await provider.findIndexingProviders({ chainId: 137 })

    expect(result.providers.map((p) => p.node.nodeId)).to.deep.equal([
      'nodeSlow',
      'nodeMid',
      'nodeFast'
    ])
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

  it('drops an announcer with a malformed status without failing the whole search', async () => {
    // A buggy/hostile node whose status.indexer is not the expected array (here an object,
    // and separately a null entry) must not take down an otherwise-valid search: it drops
    // itself, and the well-formed announcer still comes back.
    const content = indexingCapabilityContent({ chainId: 137 })
    stubAnnouncements({
      [content]: [
        fakeRecord('nodeGood'),
        fakeRecord('nodeBadShape'),
        fakeRecord('nodeNull')
      ]
    })
    p2p.getNodeStatus = (async (nodeUri: OceanNode) => {
      const id =
        typeof nodeUri === 'string' ? nodeUri : (nodeUri as { nodeId?: string }).nodeId
      if (id === 'nodeGood') {
        return {
          id,
          indexer: [{ chainId: '137', network: 'test', block: '1000' }]
        } as unknown as NodeStatus
      }
      if (id === 'nodeBadShape') {
        return { id, indexer: {} } as unknown as NodeStatus // not an array
      }
      return { id, indexer: [null] } as unknown as NodeStatus // null entry
    }) as typeof p2p.getNodeStatus

    const result = await provider.findIndexingProviders({ chainId: 137 })

    expect(result.providerIds).to.deep.equal(['nodeGood', 'nodeBadShape', 'nodeNull'])
    expect(result.providers.map((p) => p.node.nodeId)).to.deep.equal(['nodeGood'])
  })

  it('returns an empty, typed result rather than throwing when no node announces the chain', async () => {
    stubAnnouncements({})
    stubStatus({})

    const result = await provider.findIndexingProviders({ chainId: 42161 })

    expect(result.providers).to.deep.equal([])
    expect(result.providerIds).to.deep.equal([])
    expect(result.partial).to.equal(undefined)
  })

  it('surfaces a partial/early-terminated DHT lookup that still found hits', async () => {
    stubLookupFailure([fakeRecord('nodeA')], 'DHT walk timed out')
    stubStatus({ nodeA: [137] })

    const result = await provider.findIndexingProviders({ chainId: 137 })

    expect(result.partial).to.equal(true)
    expect(result.error).to.equal('DHT walk timed out')
    // A partial walk's hits are still real and still confirmed.
    expect(result.providers.map((p) => p.node.nodeId)).to.deep.equal(['nodeA'])
  })

  it('surfaces a lookup failure even when it broke before finding any provider', async () => {
    // The whole point of the lookup-result form: a walk that fails at zero hits must still be
    // distinguishable from a genuinely empty result, so a transient network error is never
    // mistaken for "no node indexes this chain".
    stubLookupFailure([], 'no DHT peers available')
    stubStatus({})

    const result = await provider.findIndexingProviders({ chainId: 137 })

    expect(result.providers).to.deep.equal([])
    expect(result.providerIds).to.deep.equal([])
    expect(result.partial).to.equal(true)
    expect(result.error).to.equal('no DHT peers available')
  })

  it('refuses to build a lookup for an invalid chain id', async () => {
    // Capture only the operation's own rejection — asserting inside the catch would let the
    // test pass even if the call resolved, because `expect.fail`'s own message contains
    // "chainId" and would satisfy the match below.
    let error: Error | undefined
    try {
      await provider.findIndexingProviders({ chainId: 0 })
    } catch (err: any) {
      error = err
    }
    expect(error, 'expected findIndexingProviders to reject chainId 0').to.be.an('error')
    expect(error!.message).to.match(/chainId/)
  })
})
