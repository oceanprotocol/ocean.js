import { expect } from 'chai'
import { multiaddr } from '@multiformats/multiaddr'
import { BaseProvider } from '../../src/services/providers/BaseProvider.js'
import {
  storageCapabilityContent,
  STORAGE_FREE_MARKER
} from '../../src/utils/StorageCapability.js'
import type { P2pProviderRecord } from '../../src/services/providers/P2pProvider.js'
import type { OceanNode } from '../../src/@types/index.js'

/**
 * `BaseProvider.findStorageProviders` is the client half of ocean-node's "advertise storage
 * capability over the DHT": a caller passes a desired size (and optionally a payment token/chain)
 * and gets back nodes that both announced a matching capability on the DHT and confirm it via their
 * live status. These tests exercise it end to end — the DHT-style lookup, the free-marker union,
 * and the mandatory status confirmation — against stubbed lookups rather than a live fleet.
 *
 * The confirmation step is the point of most cases: the DHT hit is a coarse, lossy prefilter (the
 * size is bucketed and the exact price/pack/access-list is not on the DHT), so status is the source
 * of truth.
 */
describe('findStorageProviders (stubbed provider lookups — no live fleet)', () => {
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

  function stubLookupFailure(records: P2pProviderRecord[], error: string): void {
    p2p.getProvidersForStringResult = (async () => ({
      records,
      error
    })) as typeof p2p.getProvidersForStringResult
  }

  /** Maps a node id to its `persistentStorage` status block. No entry => unreachable (throws). */
  function stubStatus(byNodeId: Record<string, any>): void {
    p2p.getNodeStatus = (async (nodeUri: OceanNode) => {
      const id =
        typeof nodeUri === 'string' ? nodeUri : (nodeUri as { nodeId?: string }).nodeId
      const ps = id ? byNodeId[id] : undefined
      if (!ps) throw new Error(`unreachable node ${id}`)
      return { id, persistentStorage: ps } as any
    }) as typeof p2p.getNodeStatus
  }

  const paidPricing = (chainId: number, feeToken: string, packs: any[]) => ({
    paid: true,
    pricing: { packs: { [String(chainId)]: [{ feeToken, packs }] } }
  })

  it('paid search: matches a node whose pack covers the size, returns the exact packs', async () => {
    const content = storageCapabilityContent({ free: false, size: 16 }) // 20 -> bucket 16
    stubAnnouncements({ [content]: [fakeRecord('nodeA')] })
    stubStatus({
      nodeA: paidPricing(8453, '0xToken', [
        { id: '20gb', sizeGB: 20, durationDays: 30, price: 5 }
      ])
    })
    const res = await provider.findStorageProviders({ sizeGB: 20 })
    expect(res.providerIds).to.deep.equal(['nodeA'])
    expect(res.providers).to.have.length(1)
    expect(res.providers[0].paid).to.equal(true)
    expect(res.providers[0].packs[0].id).to.equal('20gb')
    expect(res.providers[0].packs[0].chainId).to.equal(8453)
    expect(res.providers[0].packs[0].feeToken).to.equal('0xToken')
  })

  it('paid search: drops a candidate whose only pack is too small (bucket false positive)', async () => {
    // 20 -> bucket 16. A node with a 16 GB pack announces size:16, but 16 < 20, so it must NOT match.
    const content = storageCapabilityContent({ free: false, size: 16 })
    stubAnnouncements({ [content]: [fakeRecord('small')] })
    stubStatus({
      small: paidPricing(1, '0xT', [
        { id: '16gb', sizeGB: 16, durationDays: 30, price: 5 }
      ])
    })
    const res = await provider.findStorageProviders({ sizeGB: 20 })
    expect(res.providerIds).to.deep.equal(['small']) // announced...
    expect(res.providers).to.deep.equal([]) // ...but not confirmed
  })

  it('paid search with token/chain filter: queries Shape B and matches only that token/chain', async () => {
    const content = storageCapabilityContent({
      free: false,
      size: 8,
      chainId: 8453,
      token: '0xUSDC'
    })
    stubAnnouncements({ [content]: [fakeRecord('baseNode')] })
    stubStatus({
      baseNode: paidPricing(8453, '0xUSDC', [
        { id: 'p', sizeGB: 10, durationDays: 30, price: 3 }
      ])
    })
    const res = await provider.findStorageProviders({
      sizeGB: 8,
      chainId: 8453,
      token: '0xUSDC'
    })
    expect(res.providers).to.have.length(1)
    expect(res.providers[0].packs[0].feeToken).to.equal('0xUSDC')
  })

  it('paid search with filter: drops a node whose pack is on a different token', async () => {
    const content = storageCapabilityContent({
      free: false,
      size: 8,
      chainId: 8453,
      token: '0xUSDC'
    })
    // The node answered the Shape B lookup (stale/loose), but its real pricing is a different token.
    stubAnnouncements({ [content]: [fakeRecord('other')] })
    stubStatus({
      other: paidPricing(8453, '0xDAI', [
        { id: 'p', sizeGB: 10, durationDays: 30, price: 3 }
      ])
    })
    const res = await provider.findStorageProviders({
      sizeGB: 8,
      chainId: 8453,
      token: '0xUSDC'
    })
    expect(res.providers).to.deep.equal([])
  })

  it('free search: matches a free-mode node with a sufficient freeSizeGB', async () => {
    const sized = storageCapabilityContent({ free: true, size: 16 })
    stubAnnouncements({ [sized]: [fakeRecord('freeNode')] })
    stubStatus({ freeNode: { paid: false, freeSizeGB: 50 } })
    const res = await provider.findStorageProviders({ sizeGB: 20, free: true })
    expect(res.providers).to.have.length(1)
    expect(res.providers[0].paid).to.equal(false)
    expect(res.providers[0].freeSizeGB).to.equal(50)
  })

  it('free search: finds an unlimited free node that only announces the bare marker', async () => {
    // The sized free key returns nothing; the node is discoverable only via the bare marker, which
    // the free search also looks up and unions.
    stubAnnouncements({ [STORAGE_FREE_MARKER]: [fakeRecord('unlimited')] })
    stubStatus({ unlimited: { paid: false } }) // no freeSizeGB => unlimited
    const res = await provider.findStorageProviders({ sizeGB: 100, free: true })
    expect(res.providerIds).to.deep.equal(['unlimited'])
    expect(res.providers).to.have.length(1)
    expect(res.providers[0].freeSizeGB).to.equal(undefined) // unlimited
  })

  it('free search: drops a free node whose freeSizeGB is too small', async () => {
    const sized = storageCapabilityContent({ free: true, size: 16 })
    stubAnnouncements({ [sized]: [fakeRecord('tiny')] })
    stubStatus({ tiny: { paid: false, freeSizeGB: 5 } })
    const res = await provider.findStorageProviders({ sizeGB: 20, free: true })
    expect(res.providers).to.deep.equal([])
  })

  it('free search: matches a free pack (price 0) on a paid-mode node', async () => {
    const sized = storageCapabilityContent({ free: true, size: 1 })
    stubAnnouncements({ [sized]: [fakeRecord('mixed')] })
    stubStatus({
      mixed: paidPricing(1, '0xT', [
        { id: 'free', sizeGB: 2, durationDays: 30, price: 0 },
        { id: 'paid', sizeGB: 2, durationDays: 30, price: 5 }
      ])
    })
    const res = await provider.findStorageProviders({ sizeGB: 1, free: true })
    expect(res.providers).to.have.length(1)
    expect(res.providers[0].packs.map((p) => p.id)).to.deep.equal(['free'])
  })

  it('dedupes a node that announces both the sized free key and the bare marker', async () => {
    const sized = storageCapabilityContent({ free: true, size: 1 })
    stubAnnouncements({
      [sized]: [fakeRecord('dup')],
      [STORAGE_FREE_MARKER]: [fakeRecord('dup')]
    })
    stubStatus({ dup: { paid: false, freeSizeGB: 10 } })
    const res = await provider.findStorageProviders({ sizeGB: 1, free: true })
    expect(res.providerIds).to.deep.equal(['dup'])
    expect(res.providers).to.have.length(1)
  })

  it('drops an unreachable candidate (status throws) without failing the search', async () => {
    const content = storageCapabilityContent({ free: false, size: 1 })
    stubAnnouncements({ [content]: [fakeRecord('dead'), fakeRecord('live')] })
    stubStatus({
      live: paidPricing(1, '0xT', [{ id: 'p', sizeGB: 4, durationDays: 30, price: 5 }])
      // 'dead' has no entry => throws
    })
    const res = await provider.findStorageProviders({ sizeGB: 1 })
    expect(res.providerIds.sort()).to.deep.equal(['dead', 'live'])
    expect(res.providers.map((p) => p.node.nodeId)).to.deep.equal(['live'])
  })

  it('flags partial when the DHT walk failed', async () => {
    stubLookupFailure([], 'network unreachable')
    const res = await provider.findStorageProviders({ sizeGB: 1 })
    expect(res.providers).to.deep.equal([])
    expect(res.partial).to.equal(true)
    expect(res.error).to.equal('network unreachable')
  })

  it('flags partial even when the DHT walk failed with an empty error message', async () => {
    // getProvidersForStringResult reports `err?.message ?? String(err)`, so a bare `new Error()`
    // surfaces as `error: ''`. A truthiness check would drop it and mislabel the broken walk as a
    // genuinely empty one (no `partial`); it must still be flagged partial.
    stubLookupFailure([], '')
    const res = await provider.findStorageProviders({ sizeGB: 1 })
    expect(res.providers).to.deep.equal([])
    expect(res.partial).to.equal(true)
    expect(res.error).to.be.a('string').and.not.equal('')
  })

  it('returns an empty (non-partial) result when nobody announced', async () => {
    stubAnnouncements({})
    const res = await provider.findStorageProviders({ sizeGB: 1 })
    expect(res.providers).to.deep.equal([])
    expect(res.providerIds).to.deep.equal([])
    expect(res.partial).to.equal(undefined)
  })

  it('rejects an invalid sizeGB and a half-specified payment filter', async () => {
    let threw = false
    try {
      await provider.findStorageProviders({ sizeGB: 0 })
    } catch {
      threw = true
    }
    expect(threw).to.equal(true)

    threw = false
    try {
      await provider.findStorageProviders({ sizeGB: 1, chainId: 1 })
    } catch {
      threw = true
    }
    expect(threw).to.equal(true)
  })
})

/**
 * Hardening + edge cases: the confirmation gate runs on UNTRUSTED status from a possibly-hostile
 * peer, so it must never (a) throw out of the search, nor (b) falsely confirm a node against the
 * caller's requested size/token/price. Also covers the abort path, the exact lookup keys queried,
 * and the free-size boundary semantics shared with the node (`freeSizeGB` absent = unlimited).
 */
describe('findStorageProviders: hardening, abort, lookup keys, boundaries', () => {
  let provider: BaseProvider
  let p2p: ReturnType<BaseProvider['getP2PProvider']>
  let origLookup: typeof p2p.getProvidersForStringResult
  let origStatus: typeof p2p.getNodeStatus

  beforeEach(() => {
    provider = new BaseProvider()
    p2p = provider.getP2PProvider()
    origLookup = p2p.getProvidersForStringResult.bind(p2p)
    origStatus = p2p.getNodeStatus.bind(p2p)
  })
  afterEach(() => {
    p2p.getProvidersForStringResult = origLookup
    p2p.getNodeStatus = origStatus
  })

  const rec = (id: string): P2pProviderRecord => ({
    id,
    multiaddrs: [multiaddr('/ip4/127.0.0.1/tcp/4001')]
  })

  /** One candidate 'x' announces whatever is queried; its status.persistentStorage is `ps`. */
  function stubSingle(
    ps: any,
    opts: { recordLookupArgs?: any[]; recordStatusArgs?: any[] } = {}
  ) {
    p2p.getProvidersForStringResult = (async (content: string, signal?: AbortSignal) => {
      opts.recordLookupArgs?.push({ content, signal })
      return { records: [rec('x')] }
    }) as typeof p2p.getProvidersForStringResult
    p2p.getNodeStatus = (async (_n: OceanNode, signal?: AbortSignal) => {
      opts.recordStatusArgs?.push({ signal })
      return { id: 'x', persistentStorage: ps } as any
    }) as typeof p2p.getNodeStatus
  }

  it('tolerates malformed status without throwing and without false-confirming (paid search)', async () => {
    const malformed: any[] = [
      null,
      'a-string',
      42,
      [],
      { paid: 'true', pricing: { packs: {} } }, // non-boolean paid
      { paid: true, pricing: 'nope' },
      { paid: true, pricing: { packs: 'nope' } },
      { paid: true, pricing: { packs: { '1': 'nope' } } }, // groups non-array
      { paid: true, pricing: { packs: { '1': [{ feeToken: '0xT', packs: 'x' }] } } },
      { paid: true, pricing: { packs: { '1': [{ feeToken: '0xT', packs: [null] }] } } },
      // string price must NOT coerce through `> 0`. Valid in every OTHER field, so the pack is
      // dropped ONLY because `price` is a string — if the coercion guard regressed, it would confirm.
      {
        paid: true,
        pricing: {
          packs: {
            '1': [
              {
                feeToken: '0xT',
                packs: [{ id: 'p', sizeGB: 100, durationDays: 30, price: '5' }]
              }
            ]
          }
        }
      },
      // NaN size — valid in every other field, so only the non-finite `sizeGB` can drop it
      {
        paid: true,
        pricing: {
          packs: {
            '1': [
              {
                feeToken: '0xT',
                packs: [{ id: 'p', sizeGB: NaN, durationDays: 30, price: 5 }]
              }
            ]
          }
        }
      },
      // missing `id`: the selector the caller needs to quote/buy — an offer without it is unusable.
      // Valid in every other field, so the missing `id` is the sole reason it is dropped.
      {
        paid: true,
        pricing: {
          packs: {
            '1': [
              { feeToken: '0xT', packs: [{ sizeGB: 100, durationDays: 30, price: 5 }] }
            ]
          }
        }
      },
      // non-string / empty `id` (valid otherwise, so only the `id` type/emptiness can drop it)
      {
        paid: true,
        pricing: {
          packs: {
            '1': [
              {
                feeToken: '0xT',
                packs: [{ id: 42, sizeGB: 100, durationDays: 30, price: 5 }]
              }
            ]
          }
        }
      },
      {
        paid: true,
        pricing: {
          packs: {
            '1': [
              {
                feeToken: '0xT',
                packs: [{ id: '', sizeGB: 100, durationDays: 30, price: 5 }]
              }
            ]
          }
        }
      },
      // missing / non-finite `durationDays`
      {
        paid: true,
        pricing: {
          packs: {
            '1': [{ feeToken: '0xT', packs: [{ id: 'p', sizeGB: 100, price: 5 }] }]
          }
        }
      }
    ]
    for (const ps of malformed) {
      stubSingle(ps)
      const res = await provider.findStorageProviders({ sizeGB: 1 })
      expect(res.providers, `ps=${JSON.stringify(ps)}`).to.deep.equal([])
      expect(res.providerIds).to.deep.equal(['x']) // announced, just not confirmed
    }
  })

  it('tolerates malformed status without throwing and without false-confirming (free search)', async () => {
    const malformed: any[] = [
      null,
      'a-string',
      { paid: 'false' }, // non-boolean paid must NOT be treated as free-mode unlimited
      { paid: false, freeSizeGB: null }, // null is NOT unlimited
      { paid: false, freeSizeGB: 'big' },
      { paid: false, freeSizeGB: NaN },
      { paid: false, freeSizeGB: -5 },
      { paid: false, freeSizeGB: 0 } // 0 = sub-1GB, never satisfies a >=1 request
    ]
    for (const ps of malformed) {
      stubSingle(ps)
      const res = await provider.findStorageProviders({ sizeGB: 1, free: true })
      expect(res.providers, `ps=${JSON.stringify(ps)}`).to.deep.equal([])
    }
  })

  it('a prototype-pollution-ish chain key does not throw and does not surface a NaN-chain pack', async () => {
    // The packs themselves are fully valid, so the ONLY thing that can drop them is the non-finite
    // chain key — if the NaN-chain guard regressed, the `abc` pack would be surfaced.
    const validPack = { id: 'p', sizeGB: 100, durationDays: 30, price: 5 }
    const ps = {
      paid: true,
      pricing: {
        packs: {
          __proto__: [{ feeToken: '0xT', packs: [{ ...validPack }] }],
          abc: [{ feeToken: '0xT', packs: [{ ...validPack }] }]
        }
      }
    }
    stubSingle(ps)
    const res = await provider.findStorageProviders({ sizeGB: 1 })
    expect(res.providers).to.deep.equal([]) // NaN chain keys dropped, nothing left to confirm
  })

  it('free-mode node with freeSizeGB exactly equal to the request matches (boundary)', async () => {
    stubSingle({ paid: false, freeSizeGB: 20 })
    const res = await provider.findStorageProviders({ sizeGB: 20, free: true })
    expect(res.providers).to.have.length(1)
    expect(res.providers[0].freeSizeGB).to.equal(20)
  })

  it('paid search is dropped against a free-mode node', async () => {
    stubSingle({ paid: false, freeSizeGB: 100 })
    const res = await provider.findStorageProviders({ sizeGB: 1 })
    expect(res.providers).to.deep.equal([])
  })

  it('paid search excludes a price-0 pack even if it is big enough', async () => {
    // Valid in every field EXCEPT the zero price, so the only thing that can exclude it is the
    // `price > 0` paid gate — not an incidentally-missing `id`/`durationDays`.
    stubSingle({
      paid: true,
      pricing: {
        packs: {
          '1': [
            {
              feeToken: '0xT',
              packs: [{ id: 'p', sizeGB: 100, durationDays: 30, price: 0 }]
            }
          ]
        }
      }
    })
    const res = await provider.findStorageProviders({ sizeGB: 1 })
    expect(res.providers).to.deep.equal([])
  })

  it('token match is case-insensitive between request and status feeToken', async () => {
    stubSingle({
      paid: true,
      pricing: {
        packs: {
          '8453': [
            {
              feeToken: '0xAbCdEf',
              packs: [{ id: 'p', sizeGB: 10, durationDays: 30, price: 3 }]
            }
          ]
        }
      }
    })
    const res = await provider.findStorageProviders({
      sizeGB: 1,
      chainId: 8453,
      token: '0xABCDEF'
    })
    expect(res.providers).to.have.length(1)
  })

  it('free search ignores a stray chainId/token (no throw) and still matches via the free key', async () => {
    stubSingle({ paid: false, freeSizeGB: 10 })
    const res = await provider.findStorageProviders({
      sizeGB: 1,
      free: true,
      chainId: 8453 // no token — would throw on a paid search, ignored here
    } as any)
    expect(res.providers).to.have.length(1)
  })

  it('queries the exact expected lookup keys', async () => {
    // paid, no filter, 20 GB -> bucket 16, Shape A
    let args: any[] = []
    stubSingle({ paid: true, pricing: { packs: {} } }, { recordLookupArgs: args })
    await provider.findStorageProviders({ sizeGB: 20 })
    expect(args.map((a) => a.content)).to.deep.equal([
      '{"storage":{"free":false,"size":16}}'
    ])

    // paid + filter -> Shape B
    args = []
    stubSingle({ paid: true, pricing: { packs: {} } }, { recordLookupArgs: args })
    await provider.findStorageProviders({ sizeGB: 8, chainId: 8453, token: '0xUSDC' })
    expect(args.map((a) => a.content)).to.deep.equal([
      '{"storage":{"free":false,"size":8,"chainId":8453,"token":"0xusdc"}}'
    ])

    // free -> sized free key AND bare marker
    args = []
    stubSingle({ paid: false }, { recordLookupArgs: args })
    await provider.findStorageProviders({ sizeGB: 20, free: true })
    expect(args.map((a) => a.content).sort()).to.deep.equal(
      [storageCapabilityContent({ free: true, size: 16 }), STORAGE_FREE_MARKER].sort()
    )
  })

  it('forwards the abort signal to the lookup and status calls', async () => {
    const lookupArgs: any[] = []
    const statusArgs: any[] = []
    stubSingle(
      {
        paid: true,
        pricing: {
          packs: { '1': [{ feeToken: '0xT', packs: [{ sizeGB: 4, price: 5 }] }] }
        }
      },
      { recordLookupArgs: lookupArgs, recordStatusArgs: statusArgs }
    )
    const ac = new AbortController()
    await provider.findStorageProviders({ sizeGB: 1, signal: ac.signal })
    expect(lookupArgs[0].signal).to.equal(ac.signal)
    expect(statusArgs[0].signal).to.equal(ac.signal)
  })

  it('an already-aborted signal yields a partial result with the announcers still listed', async () => {
    stubSingle({ paid: true, pricing: { packs: {} } })
    const ac = new AbortController()
    ac.abort()
    const res = await provider.findStorageProviders({ sizeGB: 1, signal: ac.signal })
    expect(res.providers).to.deep.equal([])
    expect(res.providerIds).to.deep.equal(['x'])
    expect(res.partial).to.equal(true)
    expect(res.error).to.equal('confirmation aborted before all candidates were checked')
  })
})
