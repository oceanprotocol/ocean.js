import { expect } from 'chai'
import { indexingCapabilityContent } from '../../src/utils/IndexingCapability.js'

/**
 * Golden vectors for the indexing-capability content string. A cooperating implementation
 * elsewhere (ocean-node's "advertise indexing capability over the DHT") derives the same
 * content id from the same single input — `chainId` — so this table is the contract between
 * the two sides: if either ever disagrees with a row here, a search silently returns zero
 * providers instead of failing loudly, which is exactly why the bytes are pinned down
 * explicitly rather than left to be discovered by reading the other implementation's source.
 *
 * The table is append-only. Adding a chain id that isn't covered yet is routine. Editing or
 * removing an existing row changes what bytes get hashed for everything already relying on
 * it, which is a breaking format change, not a routine update. These rows are kept byte-for-
 * byte identical to ocean-node's own golden vectors.
 */
describe('Indexing capability format: golden vectors', () => {
  describe('serialization', () => {
    const vectors: Array<{ chainId: number; expected: string }> = [
      { chainId: 1, expected: '{"indexing":{"chainId":1}}' },
      { chainId: 137, expected: '{"indexing":{"chainId":137}}' },
      { chainId: 8996, expected: '{"indexing":{"chainId":8996}}' },
      { chainId: 11155111, expected: '{"indexing":{"chainId":11155111}}' },
      { chainId: 23294, expected: '{"indexing":{"chainId":23294}}' },
      { chainId: 10, expected: '{"indexing":{"chainId":10}}' },
      { chainId: 100, expected: '{"indexing":{"chainId":100}}' },
      { chainId: 56, expected: '{"indexing":{"chainId":56}}' },
      { chainId: 42161, expected: '{"indexing":{"chainId":42161}}' },
      { chainId: 80002, expected: '{"indexing":{"chainId":80002}}' },
      {
        chainId: Number.MAX_SAFE_INTEGER,
        expected: `{"indexing":{"chainId":${Number.MAX_SAFE_INTEGER}}}`
      }
    ]

    for (const { chainId, expected } of vectors) {
      it(`{chainId: ${chainId}} -> ${expected}`, () => {
        expect(indexingCapabilityContent({ chainId })).to.equal(expected)
      })
    }

    it('serializes a chain id the package has never heard of, with no special casing', () => {
      // An arbitrary, never-listed chain id still produces byte-exact output — there is no
      // per-chain table anywhere, which is the whole point of an open, ungated chain id.
      expect(indexingCapabilityContent({ chainId: 987654 })).to.equal(
        '{"indexing":{"chainId":987654}}'
      )
    })

    it('emits plain decimal digits: no leading zeros, no exponent, no quotes', () => {
      const content = indexingCapabilityContent({ chainId: 1000000 })
      expect(content).to.equal('{"indexing":{"chainId":1000000}}')
      expect(content).to.not.match(/e\+?\d/i)
      expect(content).to.not.match(/chainId":"/)
    })
  })

  describe('validation: chainId must be a positive safe integer', () => {
    const rejected: Array<{ label: string; chainId: any }> = [
      { label: 'zero', chainId: 0 },
      { label: 'a negative integer', chainId: -1 },
      { label: 'a negative chain id', chainId: -137 },
      { label: 'a non-integer', chainId: 1.5 },
      { label: 'NaN', chainId: Number.NaN },
      { label: 'Infinity', chainId: Number.POSITIVE_INFINITY },
      { label: 'a numeric string', chainId: '137' },
      { label: 'above MAX_SAFE_INTEGER', chainId: Number.MAX_SAFE_INTEGER + 1 },
      { label: 'null', chainId: null },
      { label: 'undefined', chainId: undefined }
    ]

    for (const { label, chainId } of rejected) {
      it(`throws for ${label}`, () => {
        expect(() => indexingCapabilityContent({ chainId })).to.throw(
          'indexingCapabilityContent: "chainId" must be a positive safe integer'
        )
      })
    }

    it('reports the offending value in the error message', () => {
      expect(() => indexingCapabilityContent({ chainId: 0 })).to.throw('got 0')
    })
  })
})
