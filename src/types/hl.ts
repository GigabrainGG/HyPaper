// HyperLiquid API types — mirrors the real HL API shapes

// === Exchange request types ===

export interface HlOrderWire {
  a: number;       // asset index
  b: boolean;      // isBuy
  p: string;       // price (string decimal)
  s: string;       // size (string decimal)
  r: boolean;      // reduceOnly
  t: HlOrderType;
  c?: string;      // cloid (client order ID)
}

/** HL sends one or the other. */
export type HlOrderType =
  | { limit: HlLimitOrder; trigger?: HlTriggerOrder }
  | { trigger: HlTriggerOrder; limit?: HlLimitOrder };

export interface HlLimitOrder {
  tif: 'Gtc' | 'Ioc' | 'Alo';
}

export interface HlTriggerOrder {
  isMarket: boolean;
  triggerPx: string;
  tpsl: 'tp' | 'sl';
}

export interface HlCancelRequest {
  a: number;    // asset index
  o: number;    // oid
}

export interface HlCancelByCloidRequest {
  asset: number;
  cloid: string;
}

export interface HlModifyRequest {
  oid: number;
  order: HlOrderWire;
}

// === Exchange action types ===

export interface HlOrderAction {
  type: 'order';
  orders: HlOrderWire[];
  grouping: 'na' | 'normalTpsl' | 'positionTpsl';
}

export interface HlCancelAction {
  type: 'cancel';
  cancels: HlCancelRequest[];
}

export interface HlCancelByCloidAction {
  type: 'cancelByCloid';
  cancels: HlCancelByCloidRequest[];
}

export interface HlModifyAction {
  type: 'modify';
  oid: number;
  order: HlOrderWire;
}

export interface HlBatchModifyAction {
  type: 'batchModify';
  modifies: HlModifyRequest[];
}

export interface HlUpdateLeverageAction {
  type: 'updateLeverage';
  asset: number;
  isCross: boolean;
  leverage: number;
}

export type HlExchangeAction =
  | HlOrderAction
  | HlCancelAction
  | HlCancelByCloidAction
  | HlModifyAction
  | HlBatchModifyAction
  | HlUpdateLeverageAction;

// === Info request types ===

export interface HlInfoRequest {
  type: string;
  user?: string;
  oid?: number;
  coin?: string;
  startTime?: number;
  endTime?: number;
  req?: {
    coin: string;
    interval: string;
    startTime: number;
    endTime: number;
  };
}

// === Info response types ===

export interface HlMeta {
  universe: HlAssetInfo[];
  marginTables?: Array<[number, { marginTiers: HlMarginTier[] }]>;
}

export interface HlMarginTier {
  lowerBound: string;
  maxLeverage: number;
}

export interface HlAssetInfo {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated?: boolean;
  isDelisted?: boolean;
  marginTableId?: number;
}

export interface HlAssetCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium: string;
  oraclePx: string;
  markPx: string;
  midPx?: string;
  impactPxs?: [string, string];
}

export interface HlMetaAndAssetCtxs {
  meta: HlMeta;
  assetCtxs: HlAssetCtx[];
}

// === Clearinghouse state (response shape) ===

export interface HlClearinghouseState {
  assetPositions: HlAssetPosition[];
  crossMarginSummary: HlMarginSummary;
  marginSummary: HlMarginSummary;
  crossMaintenanceMarginUsed: string;
  withdrawable: string;
  time: number;
}

export interface HlAssetPosition {
  position: HlPositionData;
  type: 'oneWay';
}

export interface HlPositionData {
  coin: string;
  szi: string;
  entryPx: string;
  positionValue: string;
  unrealizedPnl: string;
  returnOnEquity: string;
  liquidationPx: string | null;
  leverage: HlLeverageData;
  cumFunding: HlCumFunding;
  maxLeverage: number;
  marginUsed: string;
}

export interface HlLeverageData {
  type: 'cross' | 'isolated';
  value: number;
  rawUsd?: string;
}

export interface HlCumFunding {
  allTime: string;
  sinceOpen: string;
  sinceChange: string;
}

export interface HlMarginSummary {
  accountValue: string;
  totalNtlPos: string;
  totalRawUsd: string;
  totalMarginUsed: string;
}

// === Order response types ===

export interface HlOpenOrder {
  coin: string;
  side: 'B' | 'A';
  limitPx: string;
  sz: string;
  oid: number;
  timestamp: number;
  origSz: string;
  cloid?: string;
}

export interface HlFrontendOpenOrder extends HlOpenOrder {
  children?: HlTpSlChild[];
  tif: string;
  orderType: string;
  triggerPx?: string;
  triggerCondition?: string;
  isPositionTpsl?: boolean;
  reduceOnly?: boolean;
}

export interface HlTpSlChild {
  oid: number;
  triggerPx: string;
  tpsl: 'tp' | 'sl';
}

// === Fill types ===

export interface HlUserFill {
  coin: string;
  px: string;
  sz: string;
  side: 'B' | 'A';
  time: number;
  startPosition: string;
  dir: string;
  closedPnl: string;
  hash: string;
  oid: number;
  crossed: boolean;
  fee: string;
  tid: number;
  cloid?: string;
  feeToken: string;
}

// === Order status response ===

export interface HlOrderStatus {
  status: 'order' | 'unknownOid';
  order?: HlFrontendOpenOrder & {
    status: string;
    statusTimestamp: number;
  };
}

// === Exchange response ===

export interface HlExchangeResponse {
  status: 'ok' | 'err';
  response?: {
    type: 'order' | 'cancel' | 'default';
    data?: {
      statuses: HlOrderResponseStatus[];
    };
  };
}

export type HlOrderResponseStatus =
  | { resting: { oid: number; cloid?: string } }
  | { filled: { totalSz: string; avgPx: string; oid: number; cloid?: string } }
  | { error: string }
  | 'success';

// === WebSocket message types ===

export interface HlWsMessage {
  channel: string;
  data: unknown;
}

export interface HlAllMids {
  mids: Record<string, string>;
}

export interface HlL2Book {
  coin: string;
  levels: [HlL2Level[], HlL2Level[]]; // [bids, asks]
  time: number;
}

export interface HlL2Level {
  px: string;
  sz: string;
  n: number;
}

type HlAssetCtxUpdate = {
  [K in keyof HlAssetCtx]?: HlAssetCtx[K] | null;
};

/** Decoded `pac` payload: [dex, ctxs in universe order]. The first perp dex is "". */
export type HlPerpAssetCtxs = Array<[string, HlAssetCtxUpdate[]]>;
