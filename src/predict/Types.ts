import type { Side } from "../Constants";
import type { PredictApprovalOperation, ReservedBalancePolicy, SelfTradePrevention, TimeInForce } from "./Constants";
import type { Address, BigIntString } from "../Types";
import type { ECDSAValidator, ERC20, Kernel, PredictExchange, PredictGateway, PredictPosition } from "../typechain";
import type { BigNumberish, Interface } from "ethers";

export interface PredictAddresses {
  EXCHANGE: Address;
  POSITION: Address;
  GATEWAY: Address;

  USDT: Address;
  KERNEL: Address;
  ECDSA_VALIDATOR: Address;
}

export interface PredictOrder {
  salt: BigIntString;

  /** Also the signer: the EOA, or the Predict account. */
  maker: Address;

  positionId: BigIntString;

  /** Collateral offered for a BUY, shares offered for a SELL. */
  makerAmount: BigIntString;

  /** Shares wanted for a BUY, collateral wanted for a SELL. */
  takerAmount: BigIntString;

  side: Side;

  /** Unix seconds. */
  expiration: BigIntString;

  /** Attribution tag (bytes32), signed but not interpreted on-chain. */
  builder: string;
}

export interface PredictSignedOrder extends PredictOrder {
  hash: string;
  signature: string;
}

export interface BuildPredictOrderInput {
  side: PredictOrder["side"];
  positionId: PredictOrder["positionId"] | bigint;
  makerAmount: PredictOrder["makerAmount"] | bigint;
  takerAmount: PredictOrder["takerAmount"] | bigint;
  salt?: PredictOrder["salt"] | bigint;
  builder?: PredictOrder["builder"];
  /** Only for a builder without a signer. */
  maker?: PredictOrder["maker"];
  /** LIMIT only. Defaults to the latest expiration the API accepts. */
  expiresAt?: Date;
}

export interface PredictCreateOrderOptions {
  timeInForce: TimeInForce;
  selfTradePrevention: SelfTradePrevention;
  /** GTD only. Defaults to false. */
  isPostOnly?: boolean;
  /** IOC and FOK only. */
  reservedBalancePolicy?: ReservedBalancePolicy;
  /** Wei. Defaults to the amounts' `pricePerShare`. */
  price?: bigint;
}

export interface PredictCreateOrderBody {
  order: {
    salt: BigIntString;
    maker: Address;
    positionId: BigIntString;
    makerAmount: BigIntString;
    takerAmount: BigIntString;
    side: number;
    /** Unix seconds */
    expiration: number;
    signature: string;
    builder: string;
    hash: string;
  };
  price: BigIntString;
  timeInForce: TimeInForce;
  isPostOnly?: boolean;
  slippageBps?: number;
  isMinAmountOut?: boolean;
  reservedBalancePolicy?: ReservedBalancePolicy;
  selfTradePrevention: SelfTradePrevention;
}

export interface PredictOrderState {
  filled: boolean;
  signatureVerified: boolean;
  /** The block a scheduled cancellation is effective from, 0 if none. */
  cancelledAt: bigint;
  /** The unfilled maker amount, 0 if never filled. */
  remaining: bigint;
}

/**
 * As `POST /v1/gateway/authorize` returns it. Binds the operation, its id and its amount to the caller.
 * `POST /v1/gateway/authorize/redeem` returns the same for a redemption.
 */
export interface GatewayAuthorization {
  validFrom: BigIntString;
  refBlock: BigIntString;
  nonce: BigIntString;
  signature: string;
}

export interface PredictRedemption {
  positionId: BigNumberish;
  amount: bigint;
}

/** Redemptions as the Gateway takes them, one batch per engine. A redemption authorization signs this grouping. */
export interface PredictRedemptionBatches {
  positionIds: bigint[][];
  amounts: bigint[][];
}

export interface PredictApprovalScope {
  operation: PredictApprovalOperation;
  side?: Side;
}

export interface PredictContracts {
  EXCHANGE: { contract: PredictExchange; codec: Interface };
  POSITION: { contract: PredictPosition; codec: Interface };
  GATEWAY: { contract: PredictGateway; codec: Interface };

  USDT: { contract: ERC20; codec: Interface };
  KERNEL: { contract: Kernel; codec: Interface };
  ECDSA_VALIDATOR: { contract: ECDSAValidator; codec: Interface };
}

export interface PredictMulticallContracts extends PredictContracts {
  multicall: PredictContracts;
}
