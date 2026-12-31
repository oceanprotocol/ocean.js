import { expect } from 'chai'
import { HttpProvider } from '../../src/services/providers/HttpProvider.js'
import {
  BucketMount,
  CompleteSignature,
  ComputeAsset,
  ComputeAlgorithm
} from '../../src/@types/index.js'

// User-mounted persistent-storage buckets (ocean-node #1679): computeStart, freeComputeStart
// and serviceStart forward an optional `buckets: BucketMount[]` at the top level of the request
// body (each mounted at /data/persistentStorage/<bucketId>/, ro by default). These tests lock
// that wire contract by stubbing `fetch` and inspecting the body the client actually sends — an
// agent signature short-circuits the nonce round-trip, so no other network call is made.

const NODE_URI = 'http://127.0.0.1:8001'
const AGENT_SIG: CompleteSignature = {
  consumerAddress: '0x0000000000000000000000000000000000000001',
  nonce: '1',
  signature: '0xdeadbeef'
}
const BUCKETS: BucketMount[] = [{ bucketId: 'b-ro' }, { bucketId: 'b-rw', mode: 'rw' }]
const DATASETS = [
  { documentId: 'did:op:1', serviceId: '0', transferTxId: '0x0' }
] as ComputeAsset[]

describe('User-mounted persistent-storage buckets wire contract', () => {
  let provider: HttpProvider
  let originalFetch: typeof globalThis.fetch
  let lastBody: Record<string, any>

  beforeEach(() => {
    provider = new HttpProvider()
    originalFetch = globalThis.fetch
    lastBody = undefined
    globalThis.fetch = (async (_url: string, init: any) => {
      lastBody = JSON.parse(init.body)
      return { ok: true, status: 200, statusText: 'OK', json: async () => [] }
    }) as any
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('computeStart forwards buckets when supplied', async () => {
    await provider.computeStart(
      NODE_URI,
      AGENT_SIG,
      'env-1',
      DATASETS,
      {} as ComputeAlgorithm,
      60,
      '0xtoken',
      [],
      8996,
      undefined, // metadata
      undefined, // additionalViewers
      undefined, // output
      undefined, // policyServer
      undefined, // signal
      undefined, // queueMaxWaitTime
      undefined, // dockerRegistryAuth
      undefined, // outputBucketId
      undefined, // subsidyProviders
      BUCKETS
    )
    expect(lastBody.buckets).to.deep.equal(BUCKETS)
  })

  it('computeStart omits buckets when not supplied', async () => {
    await provider.computeStart(
      NODE_URI,
      AGENT_SIG,
      'env-1',
      DATASETS,
      {} as ComputeAlgorithm,
      60,
      '0xtoken',
      [],
      8996
    )
    expect(lastBody).to.not.have.property('buckets')
  })

  it('freeComputeStart forwards buckets when supplied', async () => {
    await provider.freeComputeStart(
      NODE_URI,
      AGENT_SIG,
      'env-1',
      DATASETS,
      {} as ComputeAlgorithm,
      [], // resources
      undefined, // metadata
      undefined, // additionalViewers
      undefined, // output
      undefined, // policyServer
      undefined, // signal
      undefined, // queueMaxWaitTime
      undefined, // dockerRegistryAuth
      undefined, // outputBucketId
      BUCKETS
    )
    expect(lastBody.buckets).to.deep.equal(BUCKETS)
  })

  it('serviceStart forwards buckets via ServiceStartParams', async () => {
    await provider.serviceStart(NODE_URI, AGENT_SIG, {
      environment: 'env-1',
      image: 'ubuntu',
      duration: 60,
      payment: { chainId: 8996, token: '0xtoken' },
      buckets: BUCKETS
    })
    expect(lastBody.buckets).to.deep.equal(BUCKETS)
  })

  it('serviceStart omits buckets when not supplied', async () => {
    await provider.serviceStart(NODE_URI, AGENT_SIG, {
      environment: 'env-1',
      image: 'ubuntu',
      duration: 60,
      payment: { chainId: 8996, token: '0xtoken' }
    })
    expect(lastBody).to.not.have.property('buckets')
  })
})
