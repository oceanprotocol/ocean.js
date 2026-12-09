import type { Asset } from '@oceanprotocol/ddo-js'
import type { EscrowEventRecord, EscrowEventsFilter } from './EscrowEvents.js'

// Ocean Node DDO search filters (docs/database.md in ocean-node). Unset filters add no condition.
export interface AssetFilter {
  chainIds?: number[]
  versions?: string[]
  ids?: string[]
  excludeIds?: string[]
  excludeNftAddresses?: string[]
  owners?: string[]
  anyOf?: { ids?: string[]; owners?: string[]; datatokenAddresses?: string[] }[]
  types?: ('dataset' | 'algorithm')[]
  serviceTypes?: ('access' | 'compute')[]
  datatokenAddresses?: string[]
  tags?: string[]
  text?: string
  nftStates?: number[]
  includeUnlisted?: boolean
  includePurgatory?: boolean
  priceTypes?: string[]
  excludePriceTypes?: string[]
  createdAfter?: string // ISO date
  serviceEndpoints?: string[]
  dataspace?: string
  trustedAlgorithm?: { did: string; serviceId: string }
  trustedAlgorithmPublisher?: string
  indexedOnly?: boolean
}

// The request of the deprecated `query` (POST /api/query); use `queryItem`.
// `page` starts at 1; page x size is 10000 at most
export type SearchQuery =
  | {
      type?: 'assets'
      filter?: AssetFilter
      sort?: QueryItemRequests['assets']['sort']
      page?: number
      size?: number
    }
  | {
      type: 'orders'
      filter: { consumer: string } | { payer: string }
      page?: number
      size?: number
    }
  | { type: 'tags'; filter?: AssetFilter; size?: number }

export interface QueryResult<T = any> {
  results: T[]
  totalResults: number
}

// The query items of Ocean Node (POST /api/query/{item}, one P2P command each). Each item has
// its own filter; see "Query items" in docs/database.md of ocean-node.

// assets: the asset filters and the order and price filters
export interface AssetsFilter extends AssetFilter {
  ordersMin?: number
  priceMin?: number
  priceMax?: number
}

// tags: the top tags of the market
export type TagsFilter = Pick<AssetsFilter, 'chainIds' | 'owners' | 'types' | 'ordersMin'>

// owners: the publishers with most sales
export type OwnersFilter = Pick<AssetsFilter, 'chainIds' | 'types' | 'ordersMin'>

// stats: the totals of the market footer and of a profile
export type StatsFilter = Pick<AssetsFilter, 'chainIds' | 'owners' | 'types'>

// orders: it names an account or an asset (consumer, payer, dids or datatokenAddresses)
export interface OrdersFilter {
  consumer?: string
  payer?: string
  dids?: string[]
  datatokenAddresses?: string[]
  nftAddresses?: string[]
  types?: OrderRecord['type'][]
  after?: number // Unix seconds
}

// escrowEvents: the filters of getEscrowEvents; the page is in the request
export type EscrowEventsItemFilter = Omit<EscrowEventsFilter, 'offset' | 'size'>

// accessLists: the access list contracts
export interface AccessListsFilter {
  wallet?: string // the lists that hold this wallet
  chainIds?: number[]
  contractAddresses?: string[]
}

// `page` starts at 1; page x size is 10000 at most. `size` of tags and owners is the number
// of entries.
export interface QueryItemRequests {
  assets: {
    filter?: AssetsFilter
    sort?: {
      by: 'created' | 'orders' | 'price' | 'tokenSymbol' | 'relevance'
      order?: 'asc' | 'desc'
    }
    page?: number
    size?: number
  }
  orders: { filter: OrdersFilter; page?: number; size?: number }
  tags: { filter?: TagsFilter; by?: 'assets' | 'orders'; size?: number }
  owners: { filter?: OwnersFilter; by?: 'assets' | 'orders'; size?: number }
  stats: { filter?: StatsFilter }
  escrowEvents: {
    filter?: EscrowEventsItemFilter
    sort?: { by: 'block'; order?: 'asc' | 'desc' }
    page?: number
    size?: number
  }
  accessLists: { filter?: AccessListsFilter; page?: number; size?: number }
}

export type QueryItem = keyof QueryItemRequests

export interface OrderRecord {
  orderId: string
  type: 'startOrder' | 'reuseOrder'
  timestamp: number
  consumer: string
  payer: string
  datatokenAddress: string
  nftAddress: string
  did: string
  startOrderId?: string
}

// one access list contract with its users
export interface AccessListRecord {
  chainId: number
  contractAddress: string
  name?: string
  symbol?: string
  transferable?: boolean
  deploymentBlock?: number
  deploymentTxId?: string
  users: { wallet: string; tokenId: number; block: number; txId: string }[]
}

export interface QueryItemResults {
  assets: Asset
  orders: OrderRecord
  tags: { tag: string; count: number; orders: number }
  owners: { owner: string; assets: number; orders: number }
  stats: { chainId: number; count: number; orders: number }
  escrowEvents: EscrowEventRecord
  accessLists: AccessListRecord
}
