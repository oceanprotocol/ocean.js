import { expect } from 'chai'
import { lpStream, streamPair } from '@libp2p/utils'
import type { Stream } from '@libp2p/interface'
import { P2pProvider } from '../../src/services/providers/P2pProvider.js'
import type {
  CompleteSignature,
  PersistentStoragePackSelection
} from '../../src/@types/index.js'

/**
 * The paid-storage P2P methods (listPacks / initializePayment / payBucket / createBucket)
 * return the result of `sendP2pCommand`. When the gateway peer answers but cannot reach the
 * target node, `sendP2pCommand` hands back the dial-failure envelope
 * (`{ httpStatus: 200, error: 'Cannot connect to peer' }`) once the retry budget is spent —
 * the general-command contract, kept so `.error` readers still work. These methods, however,
 * are typed with no caller-checked `error`, and the HTTP transport throws on the equivalent
 * unreachable-node failure, so they must fail closed rather than resolve to an envelope that is
 * missing `packs` / `amount` / `bucketId`.
 *
 * These tests pin that: a dial-failure envelope rejects, while a genuine node reply passes
 * through unchanged — including a `pendingRecovery` bucket response and a create/pay response
 * that carries a node `error` note alongside its `bucketId` (a legitimate field here).
 *
 * The peer is one end of a real `streamPair`, so the framing is the one a live connection
 * produces; the retry budget is set to 0 so the dial envelope is returned (not thrown) after a
 * single attempt, exactly as it reaches these methods in production.
 */
describe('Paid persistent-storage P2P methods fail closed on a dial envelope', () => {
  const provider = new P2pProvider()

  // A precomputed signature short-circuits getSignedCommandParams with no network round-trip,
  // so the real sendP2pCommand is exercised against the scripted peer below.
  const auth: CompleteSignature = {
    consumerAddress: '0x0000000000000000000000000000000000000001',
    nonce: '1',
    signature: '0xdeadbeef'
  }
  const selection: PersistentStoragePackSelection = {
    chainId: 8996,
    feeToken: '0x0000000000000000000000000000000000000002',
    packId: 'pack-1'
  }

  const deadline = (): { signal: AbortSignal } => ({
    signal: AbortSignal.timeout(20_000)
  })

  /** Redirects the provider's dial at a peer that replies once with `reply`. */
  function replyOnceWith(reply: Record<string, unknown>): { count: number } {
    const state = { count: 0 }
    ;(provider as any).getConnection = async () => {
      state.count++
      return {
        newStream: async () => {
          const [peerStream, clientStream] = (await streamPair()) as unknown as [
            Stream,
            Stream
          ]
          void (async () => {
            const lp = lpStream(peerStream)
            await lp.read(deadline())
            await lp.write(new TextEncoder().encode(JSON.stringify(reply)), deadline())
            await peerStream.close()
          })().catch(() => {})
          return clientStream
        },
        abort: () => {}
      }
    }
    return state
  }

  async function failing(call: Promise<unknown>): Promise<any> {
    try {
      await call
      expect.fail('expected the command to reject')
    } catch (err) {
      return err
    }
  }

  const dialEnvelope = { httpStatus: 200, error: 'Cannot connect to peer' }

  beforeEach(() => {
    // Budget of 0: the dial envelope is returned after one attempt rather than retried, which
    // is the state in which it reaches the method (a non-last attempt throws and retries).
    ;(provider as any).p2pConfig = { maxRetries: 0, retryDelay: 0 }
  })

  afterEach(() => {
    ;(provider as any).p2pConfig = {}
  })

  it('listPersistentStoragePacks rejects the dial envelope', async () => {
    replyOnceWith(dialEnvelope)
    const err = await failing(provider.listPersistentStoragePacks('test-peer'))
    expect(err.message).to.contain('Cannot connect to peer')
  }).timeout(60_000)

  it('listPersistentStoragePacks resolves a valid packs reply (incl. empty)', async () => {
    replyOnceWith({ packs: [], deleteGraceDays: 7 })
    const res = await provider.listPersistentStoragePacks('test-peer')
    expect(res.packs).to.deep.equal([])
    expect(res.deleteGraceDays).to.equal(7)
  }).timeout(60_000)

  it('initializePersistentStoragePayment rejects the dial envelope', async () => {
    replyOnceWith(dialEnvelope)
    const err = await failing(
      provider.initializePersistentStoragePayment('test-peer', auth, selection)
    )
    expect(err.message).to.contain('Cannot connect to peer')
  }).timeout(60_000)

  it('initializePersistentStoragePayment resolves a valid quote', async () => {
    replyOnceWith({ packId: 'pack-1', amount: '1000000000000000000', cost: 1 })
    const quote = await provider.initializePersistentStoragePayment(
      'test-peer',
      auth,
      selection
    )
    expect(quote.amount).to.equal('1000000000000000000')
  }).timeout(60_000)

  it('payPersistentStorageBucket rejects the dial envelope', async () => {
    replyOnceWith(dialEnvelope)
    const err = await failing(
      provider.payPersistentStorageBucket('test-peer', auth, 'bucket-1', selection)
    )
    expect(err.message).to.contain('Cannot connect to peer')
  }).timeout(60_000)

  it('payPersistentStorageBucket preserves a pendingRecovery response', async () => {
    // A real reply that carries no quote fields but IS a valid result the caller must act on:
    // it has a bucketId, so the fail-closed guard must let it through, not throw.
    replyOnceWith({ bucketId: 'bucket-1', pendingRecovery: true })
    const res = await provider.payPersistentStorageBucket(
      'test-peer',
      auth,
      'bucket-1',
      selection
    )
    expect(res.bucketId).to.equal('bucket-1')
    expect(res.pendingRecovery).to.equal(true)
  }).timeout(60_000)

  it('payPersistentStorageBucket passes through a node error note with a bucketId', async () => {
    // `error` is a legitimate field on the create/pay response; a reply carrying it alongside a
    // bucketId is a genuine node answer (HTTP returns it too), not a dial failure — so it must
    // not be swallowed by the guard.
    replyOnceWith({ bucketId: 'bucket-1', error: 'pack unavailable' })
    const res = await provider.payPersistentStorageBucket(
      'test-peer',
      auth,
      'bucket-1',
      selection
    )
    expect(res.bucketId).to.equal('bucket-1')
    expect(res.error).to.equal('pack unavailable')
  }).timeout(60_000)

  it('createPersistentStorageBucket rejects the dial envelope', async () => {
    replyOnceWith(dialEnvelope)
    const err = await failing(
      provider.createPersistentStorageBucket('test-peer', auth, { label: 'b' })
    )
    expect(err.message).to.contain('Cannot connect to peer')
  }).timeout(60_000)

  it('createPersistentStorageBucket resolves a valid reply', async () => {
    replyOnceWith({ bucketId: 'bucket-1', label: 'b' })
    const res = await provider.createPersistentStorageBucket('test-peer', auth, {
      label: 'b'
    })
    expect(res.bucketId).to.equal('bucket-1')
  }).timeout(60_000)
})
