import type { PredictAddresses } from "./Types";
import { ChainId } from "../Constants";

export const PREDICT_PROTOCOL_NAME = "predict.fun Exchange";
export const PREDICT_PROTOCOL_VERSION = "1";

export const PREDICT_ORDER_STRUCTURE = [
  { name: "salt", type: "uint256" },
  { name: "maker", type: "address" },
  { name: "positionId", type: "uint256" },
  { name: "makerAmount", type: "uint256" },
  { name: "takerAmount", type: "uint256" },
  { name: "side", type: "uint8" },
  { name: "expiration", type: "uint256" },
  { name: "builder", type: "bytes32" },
];

/** The expiration window the API accepts. */
export const PREDICT_MIN_EXPIRATION_SECONDS = 2 * 60;
export const PREDICT_MAX_EXPIRATION_SECONDS = 30 * 24 * 60 * 60;

/** Keeps the default LIMIT expiration inside the window despite clock skew. */
export const PREDICT_EXPIRATION_MARGIN_SECONDS = 5 * 60;

export const PredictAddressesByChainId: Partial<Record<ChainId, PredictAddresses>> = {
  [ChainId.BnbMainnet]: {
    EXCHANGE: "0x00000000009b45227835cf7dFfe6385d4EE937CC",
    POSITION: "0x00000000000b18E1D8f3f0E671490cD0C727B19c",
    GATEWAY: "0x00000000002617C0f2EFfe3a27B1C482f9c41090",

    USDT: "0x55d398326f99059fF775485246999027B3197955",
    KERNEL: "0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D",
    ECDSA_VALIDATOR: "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57",
  },
  [ChainId.BnbTestnet]: {
    EXCHANGE: "0x888888aE7C528E2Cff3118c9035AF526829Ddb5D",
    POSITION: "0x888888679f1b49EfB69977d4B8a10a488F006086",
    GATEWAY: "0x888888Cc78Dd186D233dc9A25E309B2acaBf9411",

    USDT: "0xB32171ecD878607FFc4F8FC0bCcE6852BB3149E0",
    KERNEL: "0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D",
    ECDSA_VALIDATOR: "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57",
  },
};

export const PREDICT_ORDER_PRIMARY_TYPE = "Order";

/** `LIMIT` is posted as GTD, `MARKET` as IOC or FOK. */
export enum PredictOrderStrategy {
  LIMIT = "LIMIT",
  MARKET = "MARKET",
}

export enum PredictApprovalOperation {
  TRADE = "TRADE",
  SPLIT = "SPLIT",
  MERGE = "MERGE",
  REDEEM = "REDEEM",
  CONVERT = "CONVERT",
}

/** Same values as `ApprovalStepType`. */
export enum PredictApprovalStepType {
  ERC20_ALLOWANCE = "ERC20_ALLOWANCE",
}

/** Same values as `ApprovalStatus`. */
export enum PredictApprovalStatus {
  CHECKING = "checking",
  SKIPPED = "skipped",
  SUBMITTING = "submitting",
  CONFIRMED = "confirmed",
  FAILED = "failed",
}

export const PREDICT_EXCHANGE_ALLOWANCE_STEP_ID = `${PredictApprovalStepType.ERC20_ALLOWANCE}:EXCHANGE`;

export const PREDICT_EXCHANGE_ALLOWANCE_STEP_COPY = {
  label: "Exchange Allowance",
  description: "Grants the exchange permission to use your collateral to trade.",
};

export const PREDICT_GATEWAY_ALLOWANCE_STEP_ID = `${PredictApprovalStepType.ERC20_ALLOWANCE}:GATEWAY`;

export const PREDICT_GATEWAY_ALLOWANCE_STEP_COPY = {
  label: "Split Allowance",
  description: "Grants permission to use your collateral to split positions.",
};

/** The `operation` of a `POST /v1/gateway/authorize` request. */
export enum GatewayOperation {
  SPLIT = "SPLIT",
  MERGE = "MERGE",
  SPLIT_YES_SET = "SPLIT_YES_SET",
  MERGE_YES_SET = "MERGE_YES_SET",
  SPLIT_NO_SET = "SPLIT_NO_SET",
  MERGE_NO_SET = "MERGE_NO_SET",
  CONVERT_NO = "CONVERT_NO",
  REDUCE = "REDUCE",
}

export enum TimeInForce {
  GTD = "GTD",
  IOC = "IOC",
  FOK = "FOK",
}

export enum SelfTradePrevention {
  CANCEL_MAKER = "CANCEL_MAKER",
  CANCEL_TAKER = "CANCEL_TAKER",
  CANCEL_BOTH = "CANCEL_BOTH",
}

export enum ReservedBalancePolicy {
  REJECT_MARKET_ORDER = "REJECT_MARKET_ORDER",
  SKIP_RESERVED_BALANCE_CHECKS = "SKIP_RESERVED_BALANCE_CHECKS",
}
