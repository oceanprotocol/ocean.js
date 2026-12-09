import { expect } from 'chai'
import { ProviderInstance } from '../../src/index.js'
import type { QueryItem } from '../../src/index.js'
import { listScopableCommands } from '../../src/utils/CommandCatalog.js'

const NODE = 'http://127.0.0.1:8001'
const PEER = '16Uiu2HAmFm7aTf5Z1yCAQB4CRdSKVSB7rC5jBwVKkkaS5uRtbyG5'

// the P2P command of each item, as ocean-node names it
const ITEM_COMMANDS: Record<QueryItem, string> = {
  assets: 'queryAssets',
  orders: 'queryOrders',
  tags: 'queryTags',
  owners: 'queryOwners',
  stats: 'queryStats',
  escrowEvents: 'queryEscrowEvents',
  accessLists: 'queryAccessLists'
}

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
    const answer = await ProviderInstance.queryItem(
      `${NODE}/`,
      'tags',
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
    const error = await ProviderInstance.queryItem(NODE, 'stats', {}).catch((e) => e)
    expect(error.httpStatus).to.equal(400)
    expect(error.message).to.equal('Invalid query: filter.color')
  })

  it('P2P: each item sends its own command, with the request in `query`', async () => {
    const p2p: any = ProviderInstance.getP2PProvider()
    const original = p2p.sendP2pCommand
    const seen: any[][] = []
    p2p.sendP2pCommand = async (...args: any[]) => {
      seen.push(args)
      return { results: [], totalResults: 0 }
    }
    try {
      for (const item of Object.keys(ITEM_COMMANDS) as QueryItem[]) {
        await ProviderInstance.queryItem(PEER, item, {} as any)
      }
      expect(seen.map((args) => args[1])).to.deep.equal(Object.values(ITEM_COMMANDS))
      expect(seen[0][2]).to.deep.equal({ query: {} })

      p2p.sendP2pCommand = async () => ({ error: 'Unknown command' })
      const error = await ProviderInstance.queryItem(PEER, 'tags', {}).catch((e) => e)
      expect(error.message).to.contain('Unknown command')
    } finally {
      p2p.sendP2pCommand = original
    }
  })

  it('an auth token can be scoped to the commands of the items', () => {
    const scopable = listScopableCommands().map((info) => info.command)
    expect(scopable).to.include.members(Object.values(ITEM_COMMANDS))
  })
})
