import { expect } from 'chai'
import { generateKeyPair } from '@libp2p/crypto/keys'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'
import { Wallet, toUtf8Bytes, hexlify } from 'ethers'
import { ProviderInstance } from '../../src/index.js'
import { HttpProvider } from '../../src/services/providers/HttpProvider.js'
import {
  STATUS_CHALLENGE_DOMAIN,
  extractHttpTargetPeerId,
  assertIssuerMatchesTarget
} from '../../src/utils/NodeIdentity.js'

// OJ-03 forwarding gap (#2225): over HTTP, generateAuthToken/invalidateAuthToken verify that
// whoever answered the status challenge controls status.id, but never check that peerId is the
// node the caller actually targeted. A malicious endpoint can relay the challenge to an honest
// node and have the client mint a token bound to that node's peerId — then replay it there.
// These tests pin the target node (via ?nodeId= on the node URI or AuthTokenOptions.expectedPeerId)
// and require the verified issuer to match it, mirroring P2P's extractTargetPeerId check.
describe('OJ-03 HTTP target pinning (#2225)', () => {
  const originalFetch = globalThis.fetch
  let tokenPosts = 0
  let invalidatePosts = 0
  let requestedUrls: string[] = []

  // Two nodes: the one the caller intends (target) and the honest node a relay would forward to.
  let targetPeerId: string
  let relayPeerId: string
  let relayKey: any
  const consumer = Wallet.createRandom()
  const validUntil = Date.now() + 600_000

  before(async () => {
    const targetKey = await generateKeyPair('secp256k1')
    targetPeerId = peerIdFromPrivateKey(targetKey).toString()
    relayKey = await generateKeyPair('secp256k1')
    relayPeerId = peerIdFromPrivateKey(relayKey).toString()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    tokenPosts = 0
    invalidatePosts = 0
    requestedUrls = []
  })

  // Stub fetch as a relaying endpoint: every status answer comes from the RELAY node (valid
  // challenge signature over its own peerId), whatever nodeUri the client asked for.
  function stubRelayFetch() {
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(url)
      if (url.includes('/api/services/auth/token/invalidate')) {
        invalidatePosts++
        return { ok: true, json: async () => ({ success: true }) } as any
      }
      if (url.includes('/api/services/auth/token')) {
        tokenPosts++
        return { ok: true, json: async () => ({ token: 'test-token-123' }) } as any
      }
      if (url.includes('/api/services/nonce')) {
        return { ok: true, json: async () => ({ nonce: 5 }) } as any
      }
      // status: sign the challenge the client sent (read off the raw URL — pre-fix the
      // ?nodeId= pin mangles the query string, so URLSearchParams cannot be trusted here).
      const challenge = url.match(/clientChallenge=([0-9a-f]+)/)?.[1] ?? ''
      const signedChallenge = hexlify(
        await relayKey.sign(toUtf8Bytes(STATUS_CHALLENGE_DOMAIN + challenge))
      )
      return { ok: true, json: async () => ({ id: relayPeerId, signedChallenge }) } as any
    }) as any
  }

  describe('extractHttpTargetPeerId', () => {
    it('reads ?nodeId= from the node URI', () => {
      expect(
        extractHttpTargetPeerId(`http://127.0.0.1:8001?nodeId=${targetPeerId}`)
      ).to.equal(targetPeerId)
    })

    it('reads nodeId among other query params and ignores a trailing slash', () => {
      expect(
        extractHttpTargetPeerId(`http://127.0.0.1:8001/?foo=bar&nodeId=${targetPeerId}`)
      ).to.equal(targetPeerId)
    })

    it('returns null when no nodeId is pinned', () => {
      expect(extractHttpTargetPeerId('http://127.0.0.1:8001')).to.equal(null)
      expect(extractHttpTargetPeerId('http://127.0.0.1:8001/')).to.equal(null)
    })

    it('returns null for a malformed nodeId instead of throwing', () => {
      expect(
        extractHttpTargetPeerId('http://127.0.0.1:8001?nodeId=not-a-peer-id')
      ).to.equal(null)
    })
  })

  describe('assertIssuerMatchesTarget', () => {
    it('passes when the verified issuer is the pinned target', () => {
      expect(() => assertIssuerMatchesTarget(relayPeerId, relayPeerId)).to.not.throw()
    })

    it('throws when the verified issuer differs from the pinned target', () => {
      expect(() => assertIssuerMatchesTarget(relayPeerId, targetPeerId)).to.throw(
        /does not match the targeted node/
      )
    })

    it('skips the check when nothing is pinned', () => {
      expect(() => assertIssuerMatchesTarget(relayPeerId, null)).to.not.throw()
      expect(() => assertIssuerMatchesTarget(relayPeerId, undefined)).to.not.throw()
    })

    it('skips the check when allowUnverifiedIssuer is explicitly true', () => {
      expect(() =>
        assertIssuerMatchesTarget(relayPeerId, targetPeerId, {
          allowUnverifiedIssuer: true
        })
      ).to.not.throw()
    })
  })

  describe('HttpProvider.generateAuthToken', () => {
    it('refuses to mint when the pinned ?nodeId= differs from the verified issuer', async () => {
      stubRelayFetch()
      let error: any
      try {
        await ProviderInstance.generateAuthToken(
          consumer,
          `http://127.0.0.1:8001?nodeId=${targetPeerId}`,
          {
            validUntil
          }
        )
      } catch (e) {
        error = e
      }
      expect(error?.message).to.match(/does not match the targeted node/)
      expect(tokenPosts).to.equal(0)
    })

    it('mints when the pinned ?nodeId= matches the verified issuer', async () => {
      stubRelayFetch()
      const token = await ProviderInstance.generateAuthToken(
        consumer,
        `http://127.0.0.1:8001?nodeId=${relayPeerId}`,
        { validUntil }
      )
      expect(token).to.equal('test-token-123')
      expect(tokenPosts).to.equal(1)
      // the pin must not leak into request paths
      expect(requestedUrls.every((u) => !u.includes('nodeId='))).to.equal(true)
    })

    it('refuses to mint when AuthTokenOptions.expectedPeerId differs', async () => {
      stubRelayFetch()
      let error: any
      try {
        await ProviderInstance.generateAuthToken(consumer, 'http://127.0.0.1:8001', {
          validUntil,
          expectedPeerId: targetPeerId
        })
      } catch (e) {
        error = e
      }
      expect(error?.message).to.match(/does not match the targeted node/)
      expect(tokenPosts).to.equal(0)
    })

    it('mints when AuthTokenOptions.expectedPeerId matches the verified issuer', async () => {
      stubRelayFetch()
      const token = await ProviderInstance.generateAuthToken(
        consumer,
        'http://127.0.0.1:8001',
        {
          validUntil,
          expectedPeerId: relayPeerId
        }
      )
      expect(token).to.equal('test-token-123')
      expect(tokenPosts).to.equal(1)
    })

    it('mints when nothing is pinned (backward compatible)', async () => {
      stubRelayFetch()
      const token = await ProviderInstance.generateAuthToken(
        consumer,
        'http://127.0.0.1:8001',
        {
          validUntil
        }
      )
      expect(token).to.equal('test-token-123')
      expect(tokenPosts).to.equal(1)
    })
  })

  describe('HttpProvider.invalidateAuthToken', () => {
    it('refuses to invalidate when the pinned ?nodeId= differs from the verified issuer', async () => {
      stubRelayFetch()
      let error: any
      try {
        await ProviderInstance.invalidateAuthToken(
          consumer,
          'test-token-123',
          `http://127.0.0.1:8001?nodeId=${targetPeerId}`
        )
      } catch (e) {
        error = e
      }
      expect(error?.message).to.match(/does not match the targeted node/)
      expect(invalidatePosts).to.equal(0)
    })

    it('invalidates when the pinned ?nodeId= matches the verified issuer', async () => {
      stubRelayFetch()
      const result = await ProviderInstance.invalidateAuthToken(
        consumer,
        'test-token-123',
        `http://127.0.0.1:8001?nodeId=${relayPeerId}`
      )
      expect(result).to.deep.equal({ success: true })
      expect(invalidatePosts).to.equal(1)
    })

    it('refuses to invalidate when AuthTokenOptions.expectedPeerId differs', async () => {
      stubRelayFetch()
      let error: any
      try {
        await ProviderInstance.invalidateAuthToken(
          consumer,
          'test-token-123',
          'http://127.0.0.1:8001',
          {
            expectedPeerId: targetPeerId
          }
        )
      } catch (e) {
        error = e
      }
      expect(error?.message).to.match(/does not match the targeted node/)
      expect(invalidatePosts).to.equal(0)
    })
  })

  describe('HttpProvider.getSignedCommandParams', () => {
    it('refuses to sign a command when the pinned ?nodeId= differs from status.id', async () => {
      stubRelayFetch()
      const http = new HttpProvider()
      let error: any
      try {
        await (http as any).getSignedCommandParams(
          `http://127.0.0.1:8001?nodeId=${targetPeerId}`,
          consumer,
          'download'
        )
      } catch (e) {
        error = e
      }
      expect(error?.message).to.match(/does not match the targeted node/)
    })

    it('signs when the pinned ?nodeId= matches status.id', async () => {
      stubRelayFetch()
      const http = new HttpProvider()
      const params = await (http as any).getSignedCommandParams(
        `http://127.0.0.1:8001?nodeId=${relayPeerId}`,
        consumer,
        'download'
      )
      expect(params.consumerAddress).to.equal(await consumer.getAddress())
      expect(params.signature).to.be.a('string')
    })

    it('signs when nothing is pinned (backward compatible)', async () => {
      stubRelayFetch()
      const http = new HttpProvider()
      const params = await (http as any).getSignedCommandParams(
        'http://127.0.0.1:8001',
        consumer,
        'download'
      )
      expect(params.signature).to.be.a('string')
    })
  })
})
