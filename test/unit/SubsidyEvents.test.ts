import { assert, expect } from 'chai'
import { ProviderInstance } from '../../src/index.js'
import { PROTOCOL_COMMANDS } from '../../src/@types/Provider.js'
import { createP2pTestPeer } from './p2pStreamPeer.js'

describe('subsidy query commands', () => {
  it('uses the node protocol command strings', () => {
    expect(PROTOCOL_COMMANDS.GET_SUBSIDY_EVENTS).to.equal('getSubsidyEvents')
    expect(PROTOCOL_COMMANDS.GET_SUBSIDY_PROVIDERS).to.equal('getSubsidyProviders')
  })
})

describe('HttpProvider subsidy queries request construction', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  function stubFetch(response: any) {
    let requestedUrl: string | undefined
    let requestedMethod: string | undefined
    globalThis.fetch = (async (url: string, init?: any) => {
      requestedUrl = url
      requestedMethod = init?.method
      return response
    }) as any
    return () => ({ requestedUrl, requestedMethod })
  }

  it('hits the REST events and providers routes and returns the parsed arrays', async () => {
    const events = [{ id: 'a-0', eventType: 'SubsidyGranted', chainId: 8453 }]
    let read = stubFetch({ ok: true, json: async () => events })
    expect(
      await ProviderInstance.getSubsidyEvents('http://127.0.0.1:8001')
    ).to.deep.equal(events)
    expect(read().requestedMethod).to.equal('GET')
    expect(read().requestedUrl).to.equal('http://127.0.0.1:8001/api/query/subsidy/events')

    const providers = [{ id: '8453-0xabc', chainId: 8453, address: '0xabc' }]
    read = stubFetch({ ok: true, json: async () => providers })
    const result = await ProviderInstance.getSubsidyProviders('http://127.0.0.1:8001', {
      chainId: 8453,
      mode: 'prepaid'
    })
    const { requestedUrl } = read()
    expect(requestedUrl).to.contain('/api/query/subsidy/providers?')
    expect(requestedUrl).to.contain('chainId=8453')
    expect(requestedUrl).to.contain('mode=prepaid')
    expect(result).to.deep.equal(providers)
  })

  it('serializes nodeAddress and flattens ranges to <field>Min / <field>Max', async () => {
    const read = stubFetch({ ok: true, json: async () => [] })
    await ProviderInstance.getSubsidyEvents('http://127.0.0.1:8001', {
      nodeAddress: '0xnode',
      ranges: { block: { min: 1, max: 2 }, amount: { min: '10' } }
    })
    const { requestedUrl } = read()
    expect(requestedUrl).to.contain('nodeAddress=0xnode')
    expect(requestedUrl).to.contain('blockMin=1')
    expect(requestedUrl).to.contain('blockMax=2')
    expect(requestedUrl).to.contain('amountMin=10')
  })

  it('drops gt/lt bounds over HTTP (REST reads only min/max)', async () => {
    const read = stubFetch({ ok: true, json: async () => [] })
    await ProviderInstance.getSubsidyEvents('http://127.0.0.1:8001', {
      ranges: { block: { gt: '5', lt: '9' } }
    })
    const { requestedUrl } = read()
    expect(requestedUrl).to.not.contain('block')
  })

  it('throws with httpStatus when the node responds with a non-ok status', async () => {
    stubFetch({ ok: false, status: 404, text: async () => 'Cannot GET' })
    for (const call of [
      () => ProviderInstance.getSubsidyEvents('http://127.0.0.1:8001'),
      () => ProviderInstance.getSubsidyProviders('http://127.0.0.1:8001')
    ]) {
      try {
        await call()
        assert.fail('should have thrown')
      } catch (e: any) {
        expect(e.httpStatus).to.equal(404)
        expect(e.message).to.equal('Cannot GET')
      }
    }
  })

  it('throws when the node returns a non-array body', async () => {
    stubFetch({ ok: true, json: async () => ({ error: 'nope' }) })
    for (const call of [
      () => ProviderInstance.getSubsidyEvents('http://127.0.0.1:8001'),
      () => ProviderInstance.getSubsidyProviders('http://127.0.0.1:8001')
    ]) {
      try {
        await call()
        assert.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('not an array')
      }
    }
  })
})

describe('P2pProvider subsidy queries error surfacing', () => {
  const UNKNOWN_COMMAND = JSON.stringify({
    httpStatus: 501,
    error: 'No handler found for command: getSubsidyEvents'
  })

  it('throws a P2pError with httpStatus 501 when an older node has no handler', async () => {
    for (const method of ['getSubsidyEvents', 'getSubsidyProviders'] as const) {
      const peer = await createP2pTestPeer()
      ;(async () => {
        await peer.commandReceived
        peer.sendFrame(UNKNOWN_COMMAND)
        await peer.close()
      })().catch(() => {})
      try {
        await peer.provider[method]('test-peer')
        assert.fail('should have thrown')
      } catch (e: any) {
        expect(e.httpStatus).to.equal(501)
        expect(e.message).to.contain('No handler found')
      }
    }
  })

  it('throws when the node reply is not an array', async () => {
    const peer = await createP2pTestPeer()
    ;(async () => {
      await peer.commandReceived
      peer.sendFrame(JSON.stringify({ httpStatus: 200 }))
      peer.sendFrame(JSON.stringify({ rows: [] }))
      await peer.close()
    })().catch(() => {})
    try {
      await peer.provider.getSubsidyEvents('test-peer')
      assert.fail('should have thrown')
    } catch (e: any) {
      expect(e.message).to.contain('not an array')
    }
  })

  it('sends the node filter as nodeAddress, not the routing field node', async () => {
    const peer = await createP2pTestPeer()
    ;(async () => {
      await peer.commandReceived
      peer.sendFrame(JSON.stringify({ httpStatus: 200 }))
      peer.sendFrame('[]')
      await peer.close()
    })().catch(() => {})
    const rows = await peer.provider.getSubsidyEvents('test-peer', {
      nodeAddress: '0xnode'
    })
    const sent = JSON.parse(new TextDecoder().decode(await peer.commandReceived))
    expect(rows).to.deep.equal([])
    expect(sent.command).to.equal('getSubsidyEvents')
    expect(sent.nodeAddress).to.equal('0xnode')
    expect(sent.node).to.equal(undefined)
  })
})
