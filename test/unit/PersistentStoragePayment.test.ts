import { assert, expect } from 'chai'
import { ProviderInstance } from '../../src/index.js'

// Request-construction tests for the paid persistent-storage ("packs") client methods. fetch is
// mocked, and an agent-signature object ({ consumerAddress, nonce, signature }) is passed so the
// auth helper short-circuits (no nonce/status round-trips) and we can assert URL + body directly.
describe('Persistent storage paid-bucket request construction', () => {
  const originalFetch = globalThis.fetch
  const nodeUri = 'http://127.0.0.1:8001'
  const TOKEN = '0x0000000000000000000000000000000000000001'
  const agentSig = {
    consumerAddress: '0x1111111111111111111111111111111111111111',
    nonce: '1',
    signature: '0xsig'
  }

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  // Capture the last fetch call and answer with `json`. Pass `{ ok: false, text }` to simulate a node
  // error so the SDK's `!response.ok` throw path can be exercised.
  function stubFetch(
    json: any,
    opts: { ok?: boolean; text?: string } = {}
  ): Array<{
    url: string
    method?: string
    body?: any
    rawBody?: string
    headers?: any
  }> {
    const ok = opts.ok !== false
    const calls: Array<{
      url: string
      method?: string
      body?: any
      rawBody?: string
      headers?: any
    }> = []
    globalThis.fetch = (async (url: string, init?: any) => {
      calls.push({
        url,
        method: init?.method,
        body: init?.body ? JSON.parse(init.body) : undefined,
        rawBody: init?.body,
        headers: init?.headers
      })
      return {
        ok,
        json: async () => json,
        text: async () => opts.text ?? ''
      } as any
    }) as any
    return calls
  }

  it('listPersistentStoragePacks GETs /packs with no auth and an optional chainId', async () => {
    const calls = stubFetch({ packs: [], deleteGraceDays: 7, maxValidityDays: 365 })
    const res = await ProviderInstance.listPersistentStoragePacks(nodeUri, 8996)
    expect(calls[0].method).to.equal('GET')
    expect(calls[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/packs?chainId=8996'
    )
    // No Authorization header / no signed query for a public read.
    assert(!calls[0].headers?.Authorization, 'listPacks must not send Authorization')
    expect(res.deleteGraceDays).to.equal(7)

    const calls2 = stubFetch({ packs: [] })
    await ProviderInstance.listPersistentStoragePacks(nodeUri)
    expect(calls2[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/packs'
    )
  })

  it('listPersistentStoragePacks surfaces a pack accessList (free + gated packs)', async () => {
    stubFetch({
      packs: [
        {
          id: 'free-1gb',
          sizeGB: 1,
          durationDays: 30,
          price: 0,
          chainId: 8996,
          feeToken: '0x1'
        },
        {
          id: 'staff',
          sizeGB: 5,
          durationDays: 30,
          price: 2,
          chainId: 8996,
          feeToken: '0x1',
          accessList: [{ '8996': ['0xAccessList'] }]
        }
      ],
      deleteGraceDays: 7,
      maxValidityDays: 365
    })
    const res = await ProviderInstance.listPersistentStoragePacks(nodeUri)
    // A free pack (price 0) and an access-gated pack both round-trip; the caller can read the gate.
    expect(res.packs[0].price).to.equal(0)
    expect(res.packs[1].accessList).to.deep.equal([{ '8996': ['0xAccessList'] }])
  })

  it('initializePersistentStoragePayment POSTs the create-preview route (no bucketId)', async () => {
    const calls = stubFetch({ amount: '10', cost: 10 })
    await ProviderInstance.initializePersistentStoragePayment(nodeUri, agentSig, {
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(calls[0].method).to.equal('POST')
    expect(calls[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/payment/initialize'
    )
    expect(calls[0].body.chainId).to.equal(8996)
    expect(calls[0].body.feeToken).to.equal(TOKEN)
    expect(calls[0].body.packId).to.equal('medium')
    expect(calls[0].body.consumerAddress).to.equal(agentSig.consumerAddress)
  })

  it('initializePersistentStoragePayment POSTs the renewal-preview route (with bucketId)', async () => {
    const calls = stubFetch({ amount: '10' })
    await ProviderInstance.initializePersistentStoragePayment(
      nodeUri,
      agentSig,
      { chainId: 8996, feeToken: TOKEN, packId: 'large' },
      'bucket-123'
    )
    expect(calls[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/buckets/bucket-123/payment/initialize'
    )
  })

  it('payPersistentStorageBucket POSTs /buckets/:id/pay with the pack + subsidyProviders', async () => {
    const calls = stubFetch({ bucketId: 'bucket-123', sizeGB: 100 })
    await ProviderInstance.payPersistentStorageBucket(nodeUri, agentSig, 'bucket-123', {
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'large',
      subsidyProviders: ['0x2222222222222222222222222222222222222222']
    })
    expect(calls[0].method).to.equal('POST')
    expect(calls[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/buckets/bucket-123/pay'
    )
    expect(calls[0].body.packId).to.equal('large')
    expect(calls[0].body.subsidyProviders).to.deep.equal([
      '0x2222222222222222222222222222222222222222'
    ])
  })

  it('createPersistentStorageBucket sends writeAccessLists and the pack fields', async () => {
    const calls = stubFetch({ bucketId: 'bucket-123', sizeGB: 10, expiresAt: 123 })
    await ProviderInstance.createPersistentStorageBucket(nodeUri, agentSig, {
      accessLists: [],
      writeAccessLists: [
        { '8996': ['0x3333333333333333333333333333333333333333'] } as any
      ],
      label: 'mybucket',
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium',
      idempotencyKey: 'b1f1c0de-0000-4000-8000-000000000000'
    })
    expect(calls[0].method).to.equal('POST')
    expect(calls[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/buckets'
    )
    expect(calls[0].body.writeAccessLists).to.be.an('array').with.lengthOf(1)
    expect(calls[0].body.chainId).to.equal(8996)
    expect(calls[0].body.packId).to.equal('medium')
    // Idempotency key is forwarded so a retry after a lost response is safe.
    expect(calls[0].body.idempotencyKey).to.equal('b1f1c0de-0000-4000-8000-000000000000')
  })

  it('updatePersistentStorageBucket PATCHes with label + access lists in the body', async () => {
    const calls = stubFetch({ bucketId: 'bucket-123', label: 'renamed' })
    await ProviderInstance.updatePersistentStorageBucket(
      nodeUri,
      agentSig,
      'bucket-123',
      {
        label: 'renamed',
        accessLists: [],
        writeAccessLists: []
      }
    )
    expect(calls[0].method).to.equal('PATCH')
    assert(
      calls[0].url.startsWith(
        'http://127.0.0.1:8001/api/services/persistentStorage/buckets/bucket-123?'
      ),
      'PATCH URL should carry the signed auth as query params'
    )
    expect(calls[0].body.label).to.equal('renamed')
    expect(calls[0].body.accessLists).to.be.an('array')
    expect(calls[0].body.writeAccessLists).to.be.an('array')
  })

  // --- Auth boundary (public read carries NO credential) ---

  it('listPersistentStoragePacks carries no auth anywhere and omits an undefined chainId', async () => {
    const calls = stubFetch({ packs: [] })
    // A signer is accepted positionally but must not trigger any signing round-trip for a public read.
    const res = await ProviderInstance.listPersistentStoragePacks(nodeUri)
    expect(calls).to.have.lengthOf(1) // no /nonce or /status pre-flight
    expect(calls[0].headers).to.equal(undefined)
    expect(calls[0].url).to.not.match(/signature|nonce|consumerAddress/)
    expect(calls[0].body).to.equal(undefined)
    expect(res.packs).to.be.an('array')
  })

  it('listPersistentStoragePacks sends chainId=0 (a valid falsy chain) and not "undefined"', async () => {
    const calls = stubFetch({ packs: [] })
    await ProviderInstance.listPersistentStoragePacks(nodeUri, 0)
    expect(calls[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/packs?chainId=0'
    )
  })

  // --- Fail-closed: a node error must reject, never be swallowed into a bucket-like object ---

  it('createPersistentStorageBucket throws on a non-ok response (e.g. 402)', async () => {
    stubFetch(
      { bucketId: 'should-not-be-used' },
      { ok: false, text: 'insufficient escrow' }
    )
    let threw: Error | undefined
    try {
      await ProviderInstance.createPersistentStorageBucket(nodeUri, agentSig, {
        accessLists: [],
        chainId: 8996,
        feeToken: TOKEN,
        packId: 'medium'
      })
    } catch (e) {
      threw = e as Error
    }
    expect(threw, 'create must reject on non-ok').to.be.instanceOf(Error)
    expect(threw?.message).to.equal('insufficient escrow')
  })

  it('payPersistentStorageBucket throws on a non-ok response', async () => {
    stubFetch({}, { ok: false, text: 'not owner' })
    let threw: Error | undefined
    try {
      await ProviderInstance.payPersistentStorageBucket(nodeUri, agentSig, 'bucket-123', {
        chainId: 8996,
        feeToken: TOKEN,
        packId: 'large'
      })
    } catch (e) {
      threw = e as Error
    }
    expect(threw?.message).to.equal('not owner')
  })

  // --- Partial-failure contract: pendingRecovery (HTTP 200) must reach the caller intact ---

  it('createPersistentStorageBucket surfaces a pendingRecovery (200) result without throwing', async () => {
    const node = {
      bucketId: 'bucket-123',
      sizeGB: 10,
      expiresAt: null,
      pendingRecovery: true,
      error: 'finalize failed',
      packId: 'medium',
      chainId: 8996,
      token: TOKEN
    }
    stubFetch(node) // ok:true — the node returns pendingRecovery with HTTP 200
    const res = await ProviderInstance.createPersistentStorageBucket(nodeUri, agentSig, {
      accessLists: [],
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium'
    })
    // The whole structured body must survive so the caller calls pay, never re-create (double-charge).
    expect(res.pendingRecovery).to.equal(true)
    expect(res.bucketId).to.equal('bucket-123')
    expect(res.expiresAt).to.equal(null)
    expect(res.error).to.equal('finalize failed')
  })

  // --- Units: the node's HUMAN amount must pass through verbatim (no wei conversion) ---

  it('initializePersistentStoragePayment returns the human amount verbatim (guards against unitsToAmount)', async () => {
    const calls = stubFetch({
      packId: 'medium',
      amount: '0.5',
      cost: 0.5,
      token: TOKEN,
      chainId: 8996
    })
    const quote = await ProviderInstance.initializePersistentStoragePayment(
      nodeUri,
      agentSig,
      { chainId: 8996, feeToken: TOKEN, packId: 'medium' }
    )
    expect(quote.amount).to.equal('0.5') // NOT '500000000000000000'
    expect(quote.cost).to.equal(0.5)
    expect(typeof quote.cost).to.equal('number')
    // initialize must not forward subsidyProviders (the node ignores it; quote is the full price).
    expect(calls[0].body.subsidyProviders).to.equal(undefined)
  })

  // --- Back-compat: the pre-sharing `label: string | null` signature still works ---

  it('updatePersistentStorageBucket accepts a bare string label (old signature) and does not wipe access lists', async () => {
    const calls = stubFetch({ bucketId: 'bucket-123', label: 'old-style' })
    await ProviderInstance.updatePersistentStorageBucket(
      nodeUri,
      agentSig,
      'bucket-123',
      'old-style' as any
    )
    expect(calls[0].body.label).to.equal('old-style')
    // Access lists were not supplied → must be absent from the body so the node leaves them unchanged.
    expect(calls[0].rawBody).to.not.match(/accessLists/)
  })

  it('updatePersistentStorageBucket accepts a bare null label (old "clear label" call)', async () => {
    const calls = stubFetch({ bucketId: 'bucket-123', label: null })
    await ProviderInstance.updatePersistentStorageBucket(
      nodeUri,
      agentSig,
      'bucket-123',
      null as any
    )
    // null must serialize as an explicit label clear, not throw or drop.
    expect(calls[0].rawBody).to.match(/"label":null/)
  })

  it('updatePersistentStorageBucket can clear access lists explicitly with []', async () => {
    const calls = stubFetch({ bucketId: 'bucket-123' })
    await ProviderInstance.updatePersistentStorageBucket(
      nodeUri,
      agentSig,
      'bucket-123',
      {
        accessLists: []
      }
    )
    expect(calls[0].rawBody).to.match(/"accessLists":\[\]/)
    // label not supplied → absent (unchanged), not null.
    expect(calls[0].rawBody).to.not.match(/"label"/)
  })

  // --- Path encoding: a hostile bucketId cannot inject into the URL ---

  it('payPersistentStorageBucket percent-encodes the bucketId in the path', async () => {
    const calls = stubFetch({ bucketId: 'x' })
    await ProviderInstance.payPersistentStorageBucket(nodeUri, agentSig, 'a/b?x=1#frag', {
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(calls[0].url).to.equal(
      'http://127.0.0.1:8001/api/services/persistentStorage/buckets/a%2Fb%3Fx%3D1%23frag/pay'
    )
  })
})
