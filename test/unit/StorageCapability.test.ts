import { expect } from 'chai'
import {
  storageCapabilityContent,
  storageBucketFor,
  storageBucketsUpTo,
  bytesToWholeGB,
  STORAGE_FREE_MARKER
} from '../../src/utils/StorageCapability.js'

/**
 * Golden vectors for the persistent-storage capability content string and its bucketing rule.
 *
 * The cooperating announce side lives in ocean-node
 * (`src/components/P2P/storageCapability.ts` + `src/test/unit/p2p/storageCapability.test.ts`).
 * Both derive the same content id from the same inputs via independently written code, so these
 * tables are the contract between the two: if either side disagrees with a row here, a search
 * silently returns zero providers instead of failing loudly. The rows below are mirrored, byte for
 * byte, from the ocean-node golden table. The tables are append-only — editing or removing a row
 * is a breaking format change.
 */
describe('Storage capability format: golden vectors', () => {
  describe('serialization', () => {
    const vectors: Array<{
      cap: Parameters<typeof storageCapabilityContent>[0]
      expected: string
    }> = [
      { cap: { free: true }, expected: '{"storage":{"free":true}}' },
      { cap: { free: false }, expected: '{"storage":{"free":false}}' },
      { cap: { free: false, size: 1 }, expected: '{"storage":{"free":false,"size":1}}' },
      {
        cap: { free: false, size: 16 },
        expected: '{"storage":{"free":false,"size":16}}'
      },
      {
        cap: { free: false, size: 100 },
        expected: '{"storage":{"free":false,"size":100}}'
      },
      { cap: { free: true, size: 1 }, expected: '{"storage":{"free":true,"size":1}}' },
      { cap: { free: true, size: 8 }, expected: '{"storage":{"free":true,"size":8}}' },
      {
        cap: { free: false, size: 1048576 },
        expected: '{"storage":{"free":false,"size":1048576}}'
      },
      {
        cap: { free: true, size: 4, chainId: 10, token: '0xDEADBEEF' },
        expected: '{"storage":{"free":true,"size":4,"chainId":10,"token":"0xdeadbeef"}}'
      },
      {
        cap: {
          free: false,
          size: 100,
          chainId: 8453,
          token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
        },
        expected:
          '{"storage":{"free":false,"size":100,"chainId":8453,"token":"0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"}}'
      },
      {
        cap: {
          free: false,
          size: 1,
          chainId: 1,
          token: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
        },
        expected:
          '{"storage":{"free":false,"size":1,"chainId":1,"token":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"}}'
      }
    ]

    for (const { cap, expected } of vectors) {
      it(`${JSON.stringify(cap)} -> ${expected}`, () => {
        expect(storageCapabilityContent(cap)).to.equal(expected)
      })
    }

    it('STORAGE_FREE_MARKER is the bare free marker', () => {
      expect(STORAGE_FREE_MARKER).to.equal('{"storage":{"free":true}}')
    })

    it('lower-cases the token regardless of input casing (both sides must match)', () => {
      const upper = storageCapabilityContent({
        free: false,
        size: 2,
        chainId: 137,
        token: '0xABCDEF0123456789ABCDEF0123456789ABCDEF01'
      })
      const lower = storageCapabilityContent({
        free: false,
        size: 2,
        chainId: 137,
        token: '0xabcdef0123456789abcdef0123456789abcdef01'
      })
      expect(upper).to.equal(lower)
    })
  })

  describe('serialization: rejected shapes', () => {
    it('rejects chainId without token (and vice versa)', () => {
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, chainId: 1 })
      ).to.throw()
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, token: '0xabc' })
      ).to.throw()
    })
    it('rejects a payment key with no size', () => {
      expect(() =>
        storageCapabilityContent({ free: false, chainId: 1, token: '0xabc' })
      ).to.throw()
    })
    it('rejects non-positive / non-safe-integer size', () => {
      expect(() => storageCapabilityContent({ free: false, size: 0 })).to.throw()
      expect(() => storageCapabilityContent({ free: false, size: 1.5 })).to.throw()
      expect(() => storageCapabilityContent({ free: false, size: NaN })).to.throw()
      expect(() =>
        storageCapabilityContent({ free: false, size: Number.MAX_SAFE_INTEGER + 2 })
      ).to.throw()
    })
    it('rejects zero / negative chainId and an empty token', () => {
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, chainId: 0, token: '0xabc' })
      ).to.throw()
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, chainId: 1, token: '' })
      ).to.throw()
    })
    it('rejects a non-boolean free', () => {
      expect(() => storageCapabilityContent({ free: 'yes' as any, size: 1 })).to.throw()
    })
  })

  describe('bucketing', () => {
    const vectors: Array<{ value: number; bucket: number }> = [
      { value: 1, bucket: 1 },
      { value: 2, bucket: 2 },
      { value: 3, bucket: 2 },
      { value: 4, bucket: 4 },
      { value: 7, bucket: 4 },
      { value: 15, bucket: 8 },
      { value: 20, bucket: 16 },
      { value: 100, bucket: 64 },
      { value: 1000, bucket: 512 }
    ]
    for (const { value, bucket } of vectors) {
      it(`${value} -> ${bucket}`, () => {
        expect(storageBucketFor(value)).to.equal(bucket)
      })
    }
    it('storageBucketFor rejects 0, negative, non-integer, NaN', () => {
      expect(() => storageBucketFor(0)).to.throw()
      expect(() => storageBucketFor(-2)).to.throw()
      expect(() => storageBucketFor(1.5)).to.throw()
      expect(() => storageBucketFor(NaN)).to.throw()
    })
    it('storageBucketsUpTo emits every power-of-two bucket up to max', () => {
      expect(storageBucketsUpTo(20)).to.deep.equal([1, 2, 4, 8, 16])
      expect(storageBucketsUpTo(1)).to.deep.equal([1])
      expect(storageBucketsUpTo(8)).to.deep.equal([1, 2, 4, 8])
    })
    it('storageBucketsUpTo returns [] for an invalid max', () => {
      expect(storageBucketsUpTo(0)).to.deep.equal([])
      expect(storageBucketsUpTo(1.5)).to.deep.equal([])
    })
  })

  describe('bytesToWholeGB', () => {
    const GB = 1024 * 1024 * 1024
    it('rounds down to whole GB', () => {
      expect(bytesToWholeGB(10 * GB)).to.equal(10)
      expect(bytesToWholeGB(10.9 * GB)).to.equal(10)
    })
    it('returns 0 for sub-1GB, zero, negative, non-finite', () => {
      expect(bytesToWholeGB(Math.floor(0.5 * GB))).to.equal(0)
      expect(bytesToWholeGB(0)).to.equal(0)
      expect(bytesToWholeGB(-5)).to.equal(0)
      expect(bytesToWholeGB(NaN)).to.equal(0)
      expect(bytesToWholeGB(Infinity)).to.equal(0)
    })
  })
})
