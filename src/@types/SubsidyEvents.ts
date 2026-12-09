// Indexed subsidy data read from an Ocean Node (6.1.0+) via `getSubsidyEvents` / `getSubsidyProviders`.
// uint256 values are decimal strings (they overflow JS `number`).

import { RangeFilter } from './EscrowEvents.js'

export type SubsidyEventType =
  | 'SubsidyGranted'
  | 'SubsidyLocked'
  | 'SubsidyRefunded'
  | 'SubsidyModeConfigSet'
  | 'TokenLimitsSet'
  | 'TokenConfigSet'
  | 'UserCreditSet'
  | 'UserCreditUnset'
  | 'UserReset'
  | 'AllUsersReset'
  | 'Withdraw'

/** Indexed subsidy-provider event, id `${txHash}-${logIndex}`. `mode` here is the raw uint8 (0 both, 1 refund, 2 prepaid). */
export interface SubsidyEventRecord {
  id: string
  eventType: SubsidyEventType
  chainId: number
  provider: string
  block: number
  txHash: string
  escrow?: string
  node?: string
  payer?: string
  token?: string
  amount?: string
  lockId?: string
  to?: string
  dayIndex?: string
  weekIndex?: string
  monthIndex?: string
  round?: string
  mode?: number
  pctBps?: string
  daily?: string
  weekly?: string
  monthly?: string
  defaultCredit?: string
  enabled?: boolean
}

/** Filters for `getSubsidyEvents`. `nodeAddress` is the event's `node` field; `node` is the P2P routing field. */
export interface SubsidyEventsFilter {
  chainId?: number
  eventType?: SubsidyEventType
  provider?: string
  payer?: string
  nodeAddress?: string
  token?: string
  lockId?: string
  txId?: string
  ranges?: Record<string, RangeFilter>
  offset?: number
  size?: number
}

export interface SubsidyTokenConfigRecord {
  token: string
  pctBps?: string
  daily?: string
  weekly?: string
  monthly?: string
  defaultCredit?: string
  enabled?: boolean
}

export interface SubsidyProviderRecord {
  id: string
  chainId: number
  address: string
  kind?: 'rolling-window' | 'one-time'
  mode?: 'both' | 'refund' | 'prepaid'
  version?: number
  tokens?: SubsidyTokenConfigRecord[]
  firstSeenBlock?: number
  lastUpdatedBlock?: number
  lastUpdatedLogIndex?: number
}

export interface SubsidyProvidersFilter {
  chainId?: number
  address?: string
  mode?: 'both' | 'refund' | 'prepaid'
  kind?: 'rolling-window' | 'one-time'
  offset?: number
  size?: number
}
