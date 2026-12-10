import { expect } from 'chai'
import { ProviderInstance } from '../../src/index.js'
import { listScopableCommands } from '../../src/utils/CommandCatalog.js'

const NODE = 'http://127.0.0.1:8001'
const PEER = '16Uiu2HAmFm7aTf5Z1yCAQB4CRdSKVSB7rC5jBwVKkkaS5uRtbyG5'

// each query method, and the P2P command that ocean-node gives its item
const METHODS: [string, (node: string) => Promise<unknown>][] = [
  ['queryAssets', (node) => ProviderInstance.queryAssets(node)],
  [
    'queryOrders',
    (node) => ProviderInstance.queryOrders(node, { filter: { payer: '0xP' } })
  ],
  ['queryTags', (node) => ProviderInstance.queryTags(node)],
  ['queryOwners', (node) => ProviderInstance.queryOwners(node)],
  ['queryStats', (node) => ProviderInstance.queryStats(node)],
  ['queryEscrowEvents', (node) => ProviderInstance.queryEscrowEvents(node)],
  ['queryAccessLists', (node) => ProviderInstance.queryAccessLists(node)]
]

describe('Query items', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('HTTP: posts the request to /api/query/{item}', async () => {
    const calls: { url: string; init: any }[] = []
    globalThis.fetch = (async (url: string, init: any) => {
      calls.push({ url, init })
      return {
        ok: true,
        json: async () => ({
          results: [{ tag: 'weather', count: 2, orders: 7 }],
          totalResults: 1
        })
      }
    }) as any

    const request = { filter: { chainIds: [8996] }, by: 'orders' as const, size: 10 }
    const answer = await ProviderInstance.queryTags(
      `${NODE}/`,
      request,
      undefined,
      'Bearer token'
    )
    expect(answer.results[0].tag).to.equal('weather')
    expect(calls[0].url).to.equal(`${NODE}/api/query/tags`)
    expect(calls[0].init.method).to.equal('POST')
    expect(JSON.parse(calls[0].init.body)).to.deep.equal(request)
    expect(calls[0].init.headers.Authorization).to.equal('Bearer token')
  })

  it('HTTP: an answer that is not ok throws the status and the text of the node', async () => {
    globalThis.fetch = (async () => ({
      ok: false,
      status: 400,
      text: async () => 'Invalid query: filter.color'
    })) as any
    const error = await ProviderInstance.queryStats(NODE).catch((e) => e)
    expect(error.httpStatus).to.equal(400)
    expect(error.message).to.equal('Invalid query: filter.color')
  })

  it('P2P: each method sends the command of its item, with the request in `query`', async () => {
    const p2p: any = ProviderInstance.getP2PProvider()
    const original = p2p.sendP2pCommand
    const seen: any[][] = []
    p2p.sendP2pCommand = async (...args: any[]) => {
      seen.push(args)
      return { results: [], totalResults: 0 }
    }
    try {
      for (const [, call] of METHODS) await call(PEER)
      expect(seen.map((args) => args[1])).to.deep.equal(
        METHODS.map(([command]) => command)
      )
      expect(seen[1][2]).to.deep.equal({ query: { filter: { payer: '0xP' } } })

      // a token goes with the command, as the HTTP header does
      await ProviderInstance.queryTags(PEER, {}, undefined, 'Bearer token')
      expect(seen[seen.length - 1][3]).to.equal('Bearer token')

      p2p.sendP2pCommand = async () => ({ error: 'Unknown command' })
      const error = await ProviderInstance.queryTags(PEER).catch((e) => e)
      expect(error.message).to.contain('Unknown command')
    } finally {
      p2p.sendP2pCommand = original
    }
  })

  it('an auth token can be scoped to the commands of the items', () => {
    const scopable = listScopableCommands().map((info) => info.command)
    expect(scopable).to.include.members(METHODS.map(([command]) => command))
  })
})
