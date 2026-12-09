import type { EscrowEventsFilter } from './EscrowEvents.js'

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

// The request of the deprecated `query` (POST /api/query); use queryAssets, queryOrders or
// queryTags.
// `page` starts at 1; page x size is 10000 at most
export type SearchQuery =
  | {
      type?: 'assets'
      filter?: AssetFilter
      sort?: AssetsQuery['sort']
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

// The asset filters K, and no other asset filter: the others are `never`, so a variable of a
// wider filter type (an AssetsFilter with priceMin, for example) is a compile error here.
type OnlyAssetsFilters<K extends keyof AssetsFilter> = Pick<AssetsFilter, K> & {
  [F in Exclude<keyof AssetsFilter, K>]?: never
}

// tags: the top tags of the market
export type TagsFilter = OnlyAssetsFilters<'chainIds' | 'owners' | 'types' | 'ordersMin'>

// owners: the publishers with most sales
export type OwnersFilter = OnlyAssetsFilters<'chainIds' | 'types' | 'ordersMin'>

// stats: the totals of the market footer and of a profile
export type StatsFilter = OnlyAssetsFilters<'chainIds' | 'owners' | 'types'>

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

// The request of each query item. `page` starts at 1, and page x size is 10000 at most.

export interface AssetsQuery {
  filter?: AssetsFilter
  sort?: {
    by: 'created' | 'orders' | 'price' | 'tokenSymbol' | 'relevance'
    order?: 'asc' | 'desc'
  }
  page?: number
  size?: number
}

export interface OrdersQuery {
  filter: OrdersFilter
  page?: number
  size?: number
}

// `by` ranks the tags by assets (the default) or by orders; `size` is the number of tags
export interface TagsQuery {
  filter?: TagsFilter
  by?: 'assets' | 'orders'
  size?: number
}

// `by` ranks the owners by orders (the default) or by assets; `size` is the number of owners
export interface OwnersQuery {
  filter?: OwnersFilter
  by?: 'assets' | 'orders'
  size?: number
}

export interface StatsQuery {
  filter?: StatsFilter
}

// the newest block first when `sort` is not set
export interface EscrowEventsQuery {
  filter?: EscrowEventsItemFilter
  sort?: { by: 'block'; order?: 'asc' | 'desc' }
  page?: number
  size?: number
}

export interface AccessListsQuery {
  filter?: AccessListsFilter
  page?: number
  size?: number
}

// The results of the query items that ocean.js has no type for. An asset is a DDO (`Asset`),
// an escrow event an `EscrowEventRecord`.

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

// `count`: the assets with the tag; `orders`: the sum of their orders
export interface TagStats {
  tag: string
  count: number
  orders: number
}

export interface OwnerStats {
  owner: string
  assets: number
  orders: number
}

// the assets of one chain and the sum of their orders
export interface ChainStats {
  chainId: number
  count: number
  orders: number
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

// the query items of the node; the value is the {item} of POST /api/query/{item}
export enum QueryItem {
  ASSETS = 'assets',
  ORDERS = 'orders',
  TAGS = 'tags',
  OWNERS = 'owners',
  STATS = 'stats',
  ESCROW_EVENTS = 'escrowEvents',
  ACCESS_LISTS = 'accessLists'
}
