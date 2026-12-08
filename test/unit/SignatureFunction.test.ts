import { expect } from 'chai'
import { ethers, Wallet } from 'ethers'
import {
  getConsumerAddress,
  getSignature,
  getAuthorization,
  isAgentSignature,
  isSignatureFunction,
  signAuthTokenMessage,
  assertAdminSigner
} from '../../src/services/providers/BaseProvider.js'
import { signRequest } from '../../src/utils/SignatureUtils.js'
import { HttpProvider } from '../../src/services/providers/HttpProvider.js'
import { CompleteSignature, SignatureFunction } from '../../src/@types/Provider.js'

// ──────────────────────────────────────────────────────────────────────────────────────────
// SignatureFunction — the smart-account (ERC-1271) credential path added alongside
// Signer / JWT string / CompleteSignature. See @types/Provider `SignatureFunction`.
// ──────────────────────────────────────────────────────────────────────────────────────────

const ADDR = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const NONCE = '42'
const COMMAND = 'download'
const PEER = '16Uiu2HAmTEST'
const EXPECTED_MESSAGE = ADDR + NONCE + COMMAND + PEER

// A wallet we can use both as a real ethers Signer and to build an EOA-style SignatureFunction.
const wallet = new Wallet(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
)

const completeSig: CompleteSignature = {
  consumerAddress: ADDR,
  nonce: NONCE,
  signature: '0xdeadbeef'
}

describe('isSignatureFunction — type guard', () => {
  it('accepts a { address, signMessage } object', () => {
    const fn: SignatureFunction = { address: ADDR, signMessage: async () => '0x1' }
    expect(isSignatureFunction(fn)).to.equal(true)
  })

  it('rejects an ethers Signer (it has a string address AND signMessage, but also getAddress())', () => {
    // Critical discriminator: an ethers v6 signer ALSO has `.address` + `.signMessage`, so the
    // guard must exclude it via `getAddress()`. Otherwise a real signer would wrongly take the
    // SignatureFunction branch and skip the keccak pre-hash the node expects for an EOA.
    expect(typeof (wallet as any).address).to.equal('string')
    expect(isSignatureFunction(wallet)).to.equal(false)
  })

  it('rejects a CompleteSignature, a JWT string, null and undefined', () => {
    expect(isSignatureFunction(completeSig)).to.equal(false)
    expect(isSignatureFunction('a.jwt.token')).to.equal(false)
    expect(isSignatureFunction(null)).to.equal(false)
    expect(isSignatureFunction(undefined)).to.equal(false)
  })

  it('rejects a bare function with no address', () => {
    expect(isSignatureFunction(async () => '0x1')).to.equal(false)
  })
})

describe('getConsumerAddress — resolves across all variants', () => {
  it('SignatureFunction → its address', async () => {
    const fn: SignatureFunction = { address: ADDR, signMessage: async () => '0x1' }
    expect(await getConsumerAddress(fn)).to.equal(ADDR)
  })

  it('CompleteSignature → consumerAddress', async () => {
    expect(await getConsumerAddress(completeSig)).to.equal(ADDR)
  })

  it('Signer → getAddress()', async () => {
    expect(await getConsumerAddress(wallet)).to.equal(await wallet.getAddress())
  })
})

describe('getSignature — SignatureFunction branch', () => {
  it('invokes the callback with the RAW address+nonce+command+peerId message', async () => {
    let seen: string | undefined
    const fn: SignatureFunction = {
      address: ADDR,
      signMessage: async (m: string) => {
        seen = m
        return '0xSMART'
      }
    }
    const sig = await getSignature(fn, NONCE, COMMAND, PEER)
    expect(seen).to.equal(EXPECTED_MESSAGE)
    // Passed through verbatim — ocean.js does not post-process the smart account's signature.
    expect(sig).to.equal('0xSMART')
  })

  it('does NOT keccak-pre-hash the callback input (SCA signs raw for ERC-1271)', async () => {
    let seen: string | undefined
    const fn: SignatureFunction = {
      address: ADDR,
      signMessage: async (m: string) => {
        seen = m
        return '0x'
      }
    }
    await getSignature(fn, NONCE, COMMAND, PEER)
    // The callback must receive the plain string, not a hash of it.
    expect(seen).to.equal(EXPECTED_MESSAGE)
    expect(seen).to.not.equal(
      ethers.solidityPackedKeccak256(
        ['bytes'],
        [ethers.hexlify(ethers.toUtf8Bytes(EXPECTED_MESSAGE))]
      )
    )
  })

  it('an EOA-style SignatureFunction reproduces the Signer branch byte-for-byte', async () => {
    // Prove the two paths are interchangeable for an EOA: a function that replicates
    // signRequest produces exactly the signature the Signer branch would.
    const eoaFn: SignatureFunction = {
      address: await wallet.getAddress(),
      signMessage: async (m: string) => signRequest(wallet, m)
    }
    const fromFn = await getSignature(eoaFn, NONCE, COMMAND, PEER)
    const fromSigner = await getSignature(wallet, NONCE, COMMAND, PEER)
    expect(fromFn).to.equal(fromSigner)
  })
})

describe('getSignature — other variants unchanged', () => {
  it('Signer branch keccak-pre-hashes (differs from a raw personal_sign)', async () => {
    // getSignature builds the message from the signer's OWN address, so assert against that.
    const walletMessage = (await wallet.getAddress()) + NONCE + COMMAND + PEER
    const signerSig = await getSignature(wallet, NONCE, COMMAND, PEER)
    const rawSig = await wallet.signMessage(walletMessage)
    expect(signerSig).to.not.equal(rawSig)
    // And it equals the canonical signRequest output (keccak256 pre-hash, then personal_sign).
    expect(signerSig).to.equal(await signRequest(wallet, walletMessage))
  })

  it('JWT string → null (authenticated via header instead)', async () => {
    expect(await getSignature('a.jwt.token', NONCE, COMMAND, PEER)).to.equal(null)
  })

  it('CompleteSignature → precomputed signature passthrough', async () => {
    expect(await getSignature(completeSig, NONCE, COMMAND, PEER)).to.equal(
      completeSig.signature
    )
  })
})

describe('getAuthorization — only a JWT string yields a header', () => {
  it('string → the token; every signing variant → undefined', () => {
    expect(getAuthorization('a.jwt.token')).to.equal('a.jwt.token')
    expect(getAuthorization(wallet)).to.equal(undefined)
    expect(getAuthorization(completeSig)).to.equal(undefined)
    expect(getAuthorization({ address: ADDR, signMessage: async () => '0x1' })).to.equal(
      undefined
    )
  })
})

describe('isAgentSignature vs isSignatureFunction do not overlap', () => {
  it('a CompleteSignature is an agent signature, not a SignatureFunction', () => {
    expect(isAgentSignature(completeSig)).to.equal(true)
    expect(isSignatureFunction(completeSig)).to.equal(false)
  })
  it('a SignatureFunction is not an agent signature', () => {
    const fn: SignatureFunction = { address: ADDR, signMessage: async () => '0x1' }
    expect(isAgentSignature(fn)).to.equal(false)
  })
})

describe('assertAdminSigner — admin credential gate', () => {
  it('rejects a JWT string', () => {
    expect(() => assertAdminSigner('a.jwt.token', 'someAdminCmd')).to.throw(
      /requires a signer/
    )
  })
  it('accepts a Signer and a SignatureFunction', () => {
    expect(() => assertAdminSigner(wallet, 'someAdminCmd')).to.not.throw()
    expect(() =>
      assertAdminSigner({ address: ADDR, signMessage: async () => '0x1' }, 'someAdminCmd')
    ).to.not.throw()
  })
})

describe('signAuthTokenMessage — createAuthToken / invalidateAuthToken signing', () => {
  it('SignatureFunction signs the raw prepared message', async () => {
    let seen: string | undefined
    const fn: SignatureFunction = {
      address: ADDR,
      signMessage: async (m: string) => {
        seen = m
        return '0xTOKENSIG'
      }
    }
    const message = 'the|prepared|auth|token|message'
    const sig = await signAuthTokenMessage(fn, message)
    expect(seen).to.equal(message)
    expect(sig).to.equal('0xTOKENSIG')
  })

  it('Signer goes through signRequest (keccak pre-hash)', async () => {
    const message = 'the|prepared|auth|token|message'
    expect(await signAuthTokenMessage(wallet, message)).to.equal(
      await signRequest(wallet, message)
    )
  })

  it('throws (does not return empty) when the callback yields an empty signature', async () => {
    const fn: SignatureFunction = { address: ADDR, signMessage: async () => '' }
    let threw = false
    try {
      await signAuthTokenMessage(fn, 'msg')
    } catch (e: any) {
      threw = true
      expect(e.message).to.match(/empty signature/)
    }
    expect(threw).to.equal(true)
  })
})

describe('guard vs ethers JsonRpcSigner (the browser-wallet shape)', () => {
  it('a JsonRpcSigner has a string address + signMessage but is NOT a SignatureFunction', () => {
    // Constructible without any network I/O. This is the shape nodes-dashboard uses on the EOA
    // path; it must take the Signer branch (keccak pre-hash), never the raw SignatureFunction one.
    const provider = new ethers.JsonRpcProvider('http://127.0.0.1:1')
    const signer = new ethers.JsonRpcSigner(provider, ADDR)
    expect(typeof (signer as any).address).to.equal('string')
    expect(typeof (signer as any).signMessage).to.equal('function')
    expect(isSignatureFunction(signer)).to.equal(false)
  })
})

describe('SignatureFunction address validation (fail fast on a malformed address)', () => {
  it('getConsumerAddress rejects an invalid/empty address', async () => {
    for (const bad of ['', 'not-an-address', '0x1234']) {
      const fn: SignatureFunction = { address: bad, signMessage: async () => '0x1' }
      let threw = false
      try {
        await getConsumerAddress(fn)
      } catch (e: any) {
        threw = true
        expect(e.message).to.match(/not a valid address/)
      }
      expect(threw, `expected throw for "${bad}"`).to.equal(true)
    }
  })

  it('getSignature rejects an invalid address before invoking the callback', async () => {
    let called = false
    const fn: SignatureFunction = {
      address: 'not-an-address',
      signMessage: async () => {
        called = true
        return '0x1'
      }
    }
    let threw = false
    try {
      await getSignature(fn, NONCE, COMMAND, PEER)
    } catch (e: any) {
      threw = true
      expect(e.message).to.match(/not a valid address/)
    }
    expect(threw).to.equal(true)
    expect(called).to.equal(false)
  })

  it('accepts a well-formed (lowercase) address', async () => {
    const fn: SignatureFunction = {
      address: ADDR.toLowerCase(),
      signMessage: async () => '0x1'
    }
    expect(await getConsumerAddress(fn)).to.equal(ADDR.toLowerCase())
  })
})

describe('callback error propagation', () => {
  it('getSignature surfaces a rejecting signMessage unchanged', async () => {
    const fn: SignatureFunction = {
      address: ADDR,
      signMessage: async () => {
        throw new Error('user rejected signature')
      }
    }
    let threw = false
    try {
      await getSignature(fn, NONCE, COMMAND, PEER)
    } catch (e: any) {
      threw = true
      expect(e.message).to.equal('user rejected signature')
    }
    expect(threw).to.equal(true)
  })
})

describe('HttpProvider.generateAuthToken — end-to-end with a SignatureFunction', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('resolves the address from the callback, signs the RAW prepared message, and posts it', async () => {
    const hp = new HttpProvider()
    // Isolate the signing wiring from the network: stub the two node round-trips.
    ;(hp as any).getNonce = async () => 7
    ;(hp as any).getNodeStatus = async () => ({ id: PEER, authTokenPolicy: undefined })

    const seen: string[] = []
    const fn: SignatureFunction = {
      address: ADDR,
      signMessage: async (m: string) => {
        seen.push(m)
        return '0xSMARTACCOUNTSIG'
      }
    }

    let posted: any
    globalThis.fetch = (async (_url: string, init?: any) => {
      posted = JSON.parse(init.body)
      return { ok: true, json: async () => ({ token: 'the.jwt.token' }) }
    }) as any

    const token = await hp.generateAuthToken(fn, 'http://node.example', {
      // allowUnverifiedIssuer skips the OJ-03 challenge so the test needs no libp2p key.
      allowUnverifiedIssuer: true,
      validUntil: Date.now() + 3_600_000,
      // Required for the node to run ERC-1271 validation on a smart-account token.
      chainId: 8453
    })

    expect(token).to.equal('the.jwt.token')
    // The body address comes from the callback's address (nonce lookup + signed message both use it).
    expect(posted.address).to.equal(ADDR)
    // The posted signature is exactly what the callback returned — no post-processing.
    expect(posted.signature).to.equal('0xSMARTACCOUNTSIG')
    // The callback was handed the RAW scoped message (contains the address), not a 32-byte keccak.
    expect(seen).to.have.length(1)
    expect(seen[0]).to.contain(ADDR)
    expect(seen[0]).to.not.match(/^0x[0-9a-fA-F]{64}$/)
    // nonce (7) + 1 is embedded in the signed message and the body.
    expect(posted.nonce).to.equal('8')
    // chainId is forwarded (unsigned) so the node can pick the RPC for the ERC-1271 check...
    expect(posted.chainId).to.equal(8453)
  })

  it('omits chainId from the body when it is not provided (EOA case)', async () => {
    const hp = new HttpProvider()
    ;(hp as any).getNonce = async () => 1
    ;(hp as any).getNodeStatus = async () => ({ id: PEER, authTokenPolicy: undefined })
    let posted: any
    globalThis.fetch = (async (_url: string, init?: any) => {
      posted = JSON.parse(init.body)
      return { ok: true, json: async () => ({ token: 't' }) }
    }) as any

    await hp.generateAuthToken(wallet, 'http://node.example', {
      allowUnverifiedIssuer: true,
      validUntil: Date.now() + 3_600_000
    })
    // ...and must NOT appear when unset, so EOA request bytes are unchanged from before.
    expect('chainId' in posted).to.equal(false)
  })

  it('snapshots chainId before signing — mutating options mid-sign cannot retarget the chain', async () => {
    const hp = new HttpProvider()
    ;(hp as any).getNonce = async () => 1
    ;(hp as any).getNodeStatus = async () => ({ id: PEER, authTokenPolicy: undefined })
    let posted: any
    globalThis.fetch = (async (_url: string, init?: any) => {
      posted = JSON.parse(init.body)
      return { ok: true, json: async () => ({ token: 't' }) }
    }) as any

    const opts: any = {
      allowUnverifiedIssuer: true,
      validUntil: Date.now() + 3_600_000,
      chainId: 8453
    }
    const fn: SignatureFunction = {
      address: ADDR,
      signMessage: async () => {
        opts.chainId = 11155111 // caller mutates during the signing await
        return '0xSIG'
      }
    }
    await hp.generateAuthToken(fn, 'http://node.example', opts)
    expect(posted.chainId).to.equal(8453) // the value captured before the first await wins
  })
})

describe('getSignature uses the caller-captured address (finding: address/signature consistency)', () => {
  it('builds the signed message from knownAddress, not a mutated SignatureFunction.address', async () => {
    let seen: string | undefined
    const fn: SignatureFunction = {
      address: '0x1111111111111111111111111111111111111111',
      signMessage: async (m: string) => {
        seen = m
        return '0xSIG'
      }
    }
    // Simulate the transport having captured the address earlier (ADDR), then the credential's
    // own .address drifting before getSignature runs. The captured address must win.
    await getSignature(fn, NONCE, COMMAND, PEER, ADDR)
    expect(seen).to.equal(ADDR + NONCE + COMMAND + PEER)
    expect(seen).to.not.contain(fn.address)
  })
})
