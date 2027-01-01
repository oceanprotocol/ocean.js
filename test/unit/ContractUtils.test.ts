import { assert } from 'chai'
import { Signer } from 'ethers'
import { ConfigHelper } from '../../src/config/index.js'
import { getFairGasPrice } from '../../src/utils/ContractUtils.js'

function signerWithGasPrice(gasPrice: bigint): Signer {
  return { provider: { getFeeData: async () => ({ gasPrice }) } } as unknown as Signer
}

describe('getFairGasPrice', () => {
  const gasPrice = 30000000000n

  it('returns the current gas price without a multiplier', async () => {
    assert.equal(
      await getFairGasPrice(signerWithGasPrice(gasPrice), undefined),
      '30000000000'
    )
  })

  it('applies a whole number multiplier', async () => {
    assert.equal(await getFairGasPrice(signerWithGasPrice(gasPrice), 2), '60000000000')
  })

  it('applies a fractional multiplier', async () => {
    assert.equal(await getFairGasPrice(signerWithGasPrice(gasPrice), 1.05), '31500000000')
    assert.equal(await getFairGasPrice(signerWithGasPrice(gasPrice), 1.6), '48000000000')
  })

  it('rounds to a whole number of wei', async () => {
    assert.equal(await getFairGasPrice(signerWithGasPrice(7n), 1.1), '8')
  })

  it('keeps full precision for large gas prices', async () => {
    const large = 9007199254740993n // 2^53 + 1
    assert.equal(await getFairGasPrice(signerWithGasPrice(large), 1), large.toString())
  })

  it('works with the multiplier of the mainnet config', async () => {
    const { gasFeeMultiplier } = new ConfigHelper().getConfig(1)
    assert.equal(
      await getFairGasPrice(signerWithGasPrice(gasPrice), gasFeeMultiplier),
      '31500000000'
    )
  })
})
