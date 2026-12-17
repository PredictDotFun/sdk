import type {
  Address,
  ApprovalCheck,
  ApprovalRunReport,
  ApprovalStep,
  ApprovalStepResult,
  Book,
  EIP712TypedData,
  LimitHelperInput,
  LogLevel,
  MarketHelperInput,
  MarketHelperValueInput,
  OrderAmounts,
  RunApprovalsOptions,
  SetApprovalOptions,
  SignerLike,
  TransactionResult,
} from "../Types";
import type {
  BuildPredictOrderInput,
  GatewayAuthorization,
  PredictAddresses,
  PredictApprovalScope,
  PredictCreateOrderBody,
  PredictCreateOrderOptions,
  PredictMulticallContracts,
  PredictOrder,
  PredictOrderState,
  PredictRedemption,
  PredictSignedOrder,
} from "./Types";
import type { ECDSAValidator, ERC20, Kernel, PredictExchange, PredictGateway, PredictPosition } from "../typechain";
import type { IExchange } from "../typechain/PredictExchange";
import type { ContractFunction, Optional } from "../internal/Types";
import type { ChainId } from "../Constants";
import type { AbstractProvider, BigNumberish, FunctionFragment } from "ethers";
import type { PredictMarketBuyAmounts, PredictMarketFees } from "./Fees";
import { concat, Interface, isError, MaxInt256, MaxUint256, toBeHex, TypedDataEncoder, ZeroHash } from "ethers";
import { MulticallWrapper } from "ethers-multicall-provider";
import { AddressesByChainId, EIP712_DOMAIN, FIVE_MINUTES_SECONDS, ProviderByChainId, Side } from "../Constants";
import {
  FailedOrderSignError,
  FailedTypedDataEncoderError,
  InvalidExpirationError,
  InvalidQuantityError,
  InvalidSignerError,
  MakerSignerMismatchError,
  MissingSignerError,
} from "../Errors";
import {
  ECDSAValidatorAbi,
  ERC20Abi,
  KernelAbi,
  PredictExchangeAbi,
  PredictGatewayAbi,
  PredictPositionAbi,
} from "../abis";
import { makeContract } from "../internal/Utils";
import { Logger } from "../Logger";
import { generateOrderSalt, OrderBuilder } from "../OrderBuilder";
import {
  PREDICT_EXCHANGE_ALLOWANCE_STEP_COPY,
  PREDICT_EXCHANGE_ALLOWANCE_STEP_ID,
  PREDICT_GATEWAY_ALLOWANCE_STEP_COPY,
  PREDICT_GATEWAY_ALLOWANCE_STEP_ID,
  PREDICT_EXPIRATION_MARGIN_SECONDS,
  PREDICT_MAX_EXPIRATION_SECONDS,
  PREDICT_MIN_EXPIRATION_SECONDS,
  PREDICT_ORDER_PRIMARY_TYPE,
  PREDICT_ORDER_STRUCTURE,
  PREDICT_PROTOCOL_NAME,
  PREDICT_PROTOCOL_VERSION,
  PredictAddressesByChainId,
  PredictApprovalOperation,
  PredictApprovalStatus,
  PredictApprovalStepType,
  PredictOrderStrategy,
  TimeInForce,
} from "./Constants";
import { InvalidPredictOrderOptionsError, PredictNotDeployedError } from "./Errors";
import { getPredictBuyFee, getPredictMaxFee } from "./Fees";
import { groupRedemptions } from "./Utils";

/**
 * What an exit (merge, reduce, redeem) sends without an authorization. The Gateway only checks one on an exit while
 * `signatureRequired()` is on, so this lets a holder exit while the authorizer is switched off.
 */
const EMPTY_GATEWAY_AUTHORIZATION: GatewayAuthorization = {
  validFrom: "0",
  refBlock: "0",
  nonce: "0",
  signature: "0x",
};

export interface PredictOrderBuilderOptions {
  addresses?: PredictAddresses;
  /** The signer must then be the Privy wallet exported from the account's settings. */
  predictAccount?: Address;
  generateSalt?: () => string;
  logLevel?: LogLevel;
  /**
   * Node to read and write through, used when the signer carries no provider of its own.
   * Defaults to the chain's public endpoint, which is a pool of nodes at differing heights,
   * so a read taken right after a write can be served the older state.
   */
  provider?: AbstractProvider;
}

/**
 * Builds, signs and cancels orders on the Predict exchange, for markets whose category `protocol` is `PREDICT`.
 */
export class PredictOrderBuilder {
  /**
   * Without a signer, no contract functionality is available.
   *
   * @throws {PredictNotDeployedError} If the chain has no Predict addresses and none were passed.
   */
  static make(chainId: ChainId, signer?: undefined, options?: PredictOrderBuilderOptions): PredictOrderBuilder;
  /**
   * @throws {PredictNotDeployedError} If the chain has no Predict addresses and none were passed.
   * @throws {InvalidSignerError} If the signer does not own the `predictAccount`.
   */
  static make(chainId: ChainId, signer: SignerLike, options?: PredictOrderBuilderOptions): Promise<PredictOrderBuilder>;
  static make(
    chainId: ChainId,
    signer: SignerLike | undefined,
    options?: PredictOrderBuilderOptions,
  ): PredictOrderBuilder | Promise<PredictOrderBuilder> {
    const addresses = options?.addresses ?? PredictAddressesByChainId[chainId];
    if (!addresses) {
      throw new PredictNotDeployedError(chainId);
    }

    const generateSalt = options?.generateSalt ?? generateOrderSalt;
    const predictAccount = options?.predictAccount;
    const logger = new Logger(options?.logLevel);

    let contracts: PredictMulticallContracts | undefined = undefined;
    let signerWallet = signer;

    if (signerWallet) {
      const provider = signerWallet.provider ?? options?.provider ?? ProviderByChainId[chainId];
      const multicallProvider = MulticallWrapper.wrap(provider as AbstractProvider);

      if (!signerWallet.provider) {
        signerWallet = signerWallet.connect(provider) as SignerLike;
      }

      const exchange = makeContract<PredictExchange>(addresses.EXCHANGE, PredictExchangeAbi);
      const position = makeContract<PredictPosition>(addresses.POSITION, PredictPositionAbi);
      const gateway = makeContract<PredictGateway>(addresses.GATEWAY, PredictGatewayAbi);
      const usdt = makeContract<ERC20>(addresses.USDT, ERC20Abi);
      const kernel = makeContract<Kernel>(predictAccount ?? addresses.KERNEL, KernelAbi);
      const validator = makeContract<ECDSAValidator>(addresses.ECDSA_VALIDATOR, ECDSAValidatorAbi);

      contracts = {
        EXCHANGE: exchange(signerWallet),
        POSITION: position(signerWallet),
        GATEWAY: gateway(signerWallet),
        USDT: usdt(signerWallet),
        KERNEL: kernel(signerWallet),
        ECDSA_VALIDATOR: validator(signerWallet),
        multicall: {
          EXCHANGE: exchange(multicallProvider),
          POSITION: position(multicallProvider),
          GATEWAY: gateway(multicallProvider),
          USDT: usdt(multicallProvider),
          KERNEL: kernel(multicallProvider),
          ECDSA_VALIDATOR: validator(multicallProvider),
        },
      };

      if (predictAccount) {
        const contract = contracts.ECDSA_VALIDATOR.contract;
        return contract.ecdsaValidatorStorage(predictAccount).then((owner) => {
          if (owner !== signerWallet?.address) {
            throw new InvalidSignerError();
          }

          return new PredictOrderBuilder(
            chainId,
            addresses,
            generateSalt,
            logger,
            signerWallet,
            predictAccount,
            contracts,
          );
        });
      }
    }

    return new PredictOrderBuilder(chainId, addresses, generateSalt, logger, signerWallet, predictAccount, contracts);
  }

  /** Contract-less legacy builder, for the order amounts and Predict account signing. */
  private readonly legacy: OrderBuilder;

  constructor(
    private readonly chainId: ChainId,
    private readonly addresses: PredictAddresses,
    private readonly generateOrderSalt: () => string,
    private readonly logger: Logger,
    private readonly signer?: SignerLike,
    private readonly predictAccount?: Address,
    readonly contracts?: PredictMulticallContracts,
  ) {
    this.legacy = new OrderBuilder(
      chainId,
      BigInt(1e18),
      { ...AddressesByChainId[chainId], ECDSA_VALIDATOR: addresses.ECDSA_VALIDATOR },
      generateOrderSalt,
      logger,
      signer,
      predictAccount,
    );
  }

  private requireContracts(): PredictMulticallContracts {
    if (this.contracts === undefined) {
      throw new MissingSignerError();
    }

    return this.contracts;
  }

  /** The Predict account, or the signer. */
  private owner(): Address {
    return this.predictAccount ?? this.signer!.address;
  }

  private resolveMaker(maker?: Address): Address {
    if (this.predictAccount) {
      if (maker && maker.toLowerCase() !== this.predictAccount.toLowerCase()) {
        this.logger.warn("[WARN]: When using a Predict account the maker is ignored.");
      }

      return this.predictAccount;
    }

    if (this.signer) {
      if (maker && maker.toLowerCase() !== this.signer.address.toLowerCase()) {
        throw new MakerSignerMismatchError();
      }

      return this.signer.address;
    }

    if (!maker) {
      throw new MissingSignerError();
    }

    return maker;
  }

  /** Sends a write directly, or through the Predict account's Kernel. */
  private send<T extends unknown[]>(
    target: Address,
    fn: ContractFunction<T> & { fragment: FunctionFragment },
    ...args: T
  ): Promise<TransactionResult> {
    const contracts = this.requireContracts();

    if (this.predictAccount) {
      const encoded = Interface.from([fn.fragment]).encodeFunctionData(fn.fragment, args);
      const calldata = concat([target, toBeHex(0n, 32), encoded]);

      return this.handleTransaction(contracts.KERNEL.contract.execute, ZeroHash, calldata);
    }

    return this.handleTransaction(fn, ...args);
  }

  private async handleTransaction<T extends unknown[]>(
    fn: ContractFunction<T>,
    ...args: T
  ): Promise<TransactionResult> {
    try {
      const estimatedGas = await fn.estimateGas(...args);
      const transactionArgs = [...args, { gasLimit: (estimatedGas * 125n) / 100n }] as T;

      const tx = await fn(...transactionArgs);
      const receipt = await tx.wait(1);

      return receipt?.status === 1 ? { success: true, receipt } : { success: false, receipt };
    } catch (error) {
      return { success: false, cause: error as Error };
    }
  }

  private toExchangeOrder(order: PredictSignedOrder): IExchange.OrderStruct {
    return {
      salt: order.salt,
      maker: order.maker,
      positionId: order.positionId,
      makerAmount: order.makerAmount,
      takerAmount: order.takerAmount,
      side: order.side,
      expiration: order.expiration,
      builder: order.builder,
      signature: order.signature,
    };
  }

  /** Amounts for a LIMIT (GTD) order. */
  getLimitOrderAmounts(data: LimitHelperInput): OrderAmounts {
    return this.legacy.getLimitOrderAmounts(data);
  }

  /**
   * Amounts for a MARKET (IOC or FOK) order, from the order book.
   *
   * A buy's fee is charged on top of these amounts. Use {@link getMarketBuyAmountsWithFee} to keep it inside the
   * value, or {@link getMaxMarketBuyAmounts} to spend a whole balance.
   */
  getMarketOrderAmounts(
    data: MarketHelperInput | MarketHelperValueInput,
    book: Optional<Book, "marketId">,
  ): OrderAmounts {
    return this.legacy.getMarketOrderAmounts(data, book);
  }

  /**
   * Amounts for a MARKET buy whose `valueWei` is the total to spend, fee included. It is the largest order whose
   * `makerAmount` plus its estimated fee fits in `valueWei`. The fee is estimated at the book's current prices, so it
   * can move by cents if the book does before the order fills.
   *
   * Order creation still requires `makerAmount + maxFeeWei`, which is more than `valueWei`. Use
   * {@link getMaxMarketBuyAmounts} when the value is the whole balance.
   *
   * @throws {InvalidQuantityError} If what is left of `valueWei` after the fee is under the minimum order.
   */
  getMarketBuyAmountsWithFee(
    data: MarketHelperValueInput,
    book: Optional<Book, "marketId">,
    fees: PredictMarketFees,
  ): PredictMarketBuyAmounts {
    return this.largestMarketBuy(data, book, fees, (buy) => buy.makerAmount + buy.feeWei <= data.valueWei);
  }

  /**
   * Amounts for the largest MARKET buy that `balanceWei` can place, so its `makerAmount` plus the most fee it can
   * be charged fits in the balance. What it actually spends, fee included, comes out under the balance.
   *
   * Your open orders are not accounted for. Order creation also counts what your other open bids in the market
   * reserve, so subtract that from `balanceWei`.
   *
   * @throws {InvalidQuantityError} If the balance cannot place the minimum order.
   */
  getMaxMarketBuyAmounts(
    balanceWei: bigint,
    book: Optional<Book, "marketId">,
    fees: PredictMarketFees,
    options?: Pick<MarketHelperValueInput, "slippageBps" | "isMinAmountOut">,
  ): PredictMarketBuyAmounts {
    const data: MarketHelperValueInput = { ...options, side: Side.BUY, valueWei: balanceWei };
    return this.largestMarketBuy(data, book, fees, (buy) => buy.makerAmount + buy.maxFeeWei <= balanceWei);
  }

  /**
   * The largest buy value, to the micro-USDT, from the 1 USDT minimum up to `data.valueWei`, whose amounts `fit`.
   * Bisects, which holds because a larger value never signs less or pays less fee.
   */
  private largestMarketBuy(
    data: MarketHelperValueInput,
    book: Optional<Book, "marketId">,
    fees: PredictMarketFees,
    fits: (buy: PredictMarketBuyAmounts) => boolean,
  ): PredictMarketBuyAmounts {
    const stepWei = 10n ** 12n;
    const price = (valueWei: bigint): PredictMarketBuyAmounts => {
      const amounts = this.legacy.getMarketOrderAmounts({ ...data, valueWei }, book);
      return {
        ...amounts,
        feeWei: getPredictBuyFee(fees, book.asks, amounts.amount),
        maxFeeWei: getPredictMaxFee(fees, { ...amounts, timeInForce: TimeInForce.IOC }),
      };
    };

    let low = 10n ** 18n / stepWei;
    let high = data.valueWei / stepWei;
    if (high < low || !fits(price(low * stepWei))) {
      throw new InvalidQuantityError();
    }
    while (low < high) {
      const mid = (low + high + 1n) / 2n;
      if (fits(price(mid * stepWei))) low = mid;
      else high = mid - 1n;
    }
    return price(low * stepWei);
  }

  /**
   * A LIMIT order defaults to the latest expiration the API accepts. A MARKET order expires in 5 minutes.
   *
   * @throws {InvalidExpirationError} If `expiresAt` is sooner than 2 minutes or later than 30 days from now.
   * @throws {MakerSignerMismatchError} If `maker` is not the signer.
   */
  buildOrder(strategy: PredictOrderStrategy, data: BuildPredictOrderInput): PredictOrder {
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (strategy === PredictOrderStrategy.MARKET && data.expiresAt) {
      this.logger.warn("[WARN]: expiresAt for market orders is ignored.");
    }

    let expiration: number;
    if (strategy === PredictOrderStrategy.MARKET) {
      expiration = nowSeconds + FIVE_MINUTES_SECONDS;
    } else if (data.expiresAt) {
      expiration = Math.floor(data.expiresAt.getTime() / 1000);

      if (expiration < nowSeconds + PREDICT_MIN_EXPIRATION_SECONDS) {
        throw new InvalidExpirationError(
          `Invalid expiration. Must be at least ${PREDICT_MIN_EXPIRATION_SECONDS} seconds in the future.`,
        );
      }
      if (expiration > nowSeconds + PREDICT_MAX_EXPIRATION_SECONDS) {
        throw new InvalidExpirationError(
          `Invalid expiration. Must be at most ${PREDICT_MAX_EXPIRATION_SECONDS} seconds in the future.`,
        );
      }
    } else {
      expiration = nowSeconds + PREDICT_MAX_EXPIRATION_SECONDS - PREDICT_EXPIRATION_MARGIN_SECONDS;
    }

    return {
      salt: String(data.salt ?? this.generateOrderSalt()),
      maker: this.resolveMaker(data.maker),
      positionId: String(data.positionId),
      makerAmount: String(data.makerAmount),
      takerAmount: String(data.takerAmount),
      side: data.side,
      expiration: String(expiration),
      builder: data.builder ?? ZeroHash,
    };
  }

  buildTypedData(order: PredictOrder): EIP712TypedData {
    return {
      primaryType: PREDICT_ORDER_PRIMARY_TYPE,
      types: {
        EIP712Domain: EIP712_DOMAIN,
        [PREDICT_ORDER_PRIMARY_TYPE]: PREDICT_ORDER_STRUCTURE,
      },
      domain: {
        name: PREDICT_PROTOCOL_NAME,
        version: PREDICT_PROTOCOL_VERSION,
        chainId: this.chainId,
        verifyingContract: this.addresses.EXCHANGE,
      },
      message: {
        salt: order.salt,
        maker: order.maker,
        positionId: order.positionId,
        makerAmount: order.makerAmount,
        takerAmount: order.takerAmount,
        side: order.side,
        expiration: order.expiration,
        builder: order.builder,
      },
    };
  }

  /** The order hash, as the exchange's `hashOrder` returns it. */
  buildTypedDataHash(typedData: EIP712TypedData): string {
    const { EIP712Domain: _, ...typedDataTypes } = typedData.types;

    try {
      return TypedDataEncoder.hash(typedData.domain, typedDataTypes, typedData.message);
    } catch (error) {
      throw new FailedTypedDataEncoderError(error as Error);
    }
  }

  /** A Predict account signs through its Kernel validator, which the exchange verifies via EIP-1271. */
  async signTypedDataOrder(typedData: EIP712TypedData): Promise<PredictSignedOrder> {
    if (!this.signer) {
      throw new MissingSignerError();
    }

    const order = typedData.message as unknown as PredictOrder;
    const { EIP712Domain: _, ...typedDataTypes } = typedData.types;
    const hash = this.buildTypedDataHash(typedData);

    try {
      if (this.predictAccount) {
        const signature = await this.signPredictAccountMessage({ raw: hash });

        return { ...order, hash, signature };
      } else {
        const signature = await this.signer.signTypedData(typedData.domain, typedDataTypes, typedData.message);

        return { ...order, hash, signature };
      }
    } catch (error) {
      throw new FailedOrderSignError(error as Error);
    }
  }

  async signPredictAccountMessage(message: string | { raw: string }): Promise<string> {
    return this.legacy.signPredictAccountMessage(message);
  }

  /**
   * The request body for `POST /v2/orders`.
   *
   * @throws {InvalidPredictOrderOptionsError} If an option does not apply to the time in force.
   */
  buildCreateOrderBody(
    order: PredictSignedOrder,
    amounts: OrderAmounts,
    options: PredictCreateOrderOptions,
  ): PredictCreateOrderBody {
    const { timeInForce, selfTradePrevention, isPostOnly, reservedBalancePolicy, price } = options;

    const body: PredictCreateOrderBody = {
      order: {
        salt: order.salt,
        maker: order.maker,
        positionId: order.positionId,
        makerAmount: order.makerAmount,
        takerAmount: order.takerAmount,
        side: order.side,
        expiration: Number(order.expiration),
        signature: order.signature,
        builder: order.builder,
        hash: order.hash,
      },
      price: String(price ?? amounts.pricePerShare),
      timeInForce,
      selfTradePrevention,
    };

    if (timeInForce === TimeInForce.GTD) {
      if (reservedBalancePolicy !== undefined) {
        throw new InvalidPredictOrderOptionsError("reservedBalancePolicy only applies to IOC and FOK orders.");
      }

      body.isPostOnly = isPostOnly ?? false;
    } else {
      if (isPostOnly !== undefined) {
        throw new InvalidPredictOrderOptionsError("isPostOnly only applies to GTD orders.");
      }

      body.slippageBps = Number(amounts.slippageBps);
      body.isMinAmountOut = amounts.isMinAmountOut;
      if (reservedBalancePolicy !== undefined) {
        body.reservedBalancePolicy = reservedBalancePolicy;
      }
    }

    return body;
  }

  /** USDT balance of the connected account, or of `address`. */
  async balanceOf(address?: string): Promise<bigint> {
    const { contract } = this.requireContracts().USDT;
    return contract.balanceOf(address ?? this.owner());
  }

  async positionBalanceOf(positionId: BigNumberish, address?: string): Promise<bigint> {
    const { contract } = this.requireContracts().POSITION;
    return contract.balanceOf(address ?? this.owner(), positionId);
  }

  async getOrderState(hash: string): Promise<PredictOrderState> {
    const { contract } = this.requireContracts().EXCHANGE;
    const [filled, signatureVerified, cancelledAt, remaining] = await contract.getOrderState(hash);

    return { filled, signatureVerified, cancelledAt, remaining };
  }

  /** The order's unfilled amount, or the exchange's revert if it would refuse to fill it. */
  async validateOrder(order: PredictSignedOrder): Promise<bigint> {
    const { contract, codec } = this.requireContracts().EXCHANGE;
    const exchangeOrder = this.toExchangeOrder(order);

    try {
      return await contract.validateOrder(exchangeOrder);
    } catch (error) {
      // the multicall provider returns a revert's data as the call's result, which then fails to decode.
      if (isError(error, "BAD_DATA")) {
        const data = codec.encodeFunctionData("validateOrder", [exchangeOrder]);
        throw codec.makeError(error.value, { to: this.addresses.EXCHANGE, data });
      }

      throw error;
    }
  }

  /** The block from which the account's self-exclusion is in effect, 0 if none. */
  async getSelfExclusion(address?: string): Promise<bigint> {
    const { contract } = this.requireContracts().EXCHANGE;
    return contract.getSelfExclusion(address ?? this.owner());
  }

  /** Cancels on-chain, effective after a block delay. Prefer `POST /v2/orders/remove`, which is immediate. */
  async cancelOrders(orders: PredictSignedOrder[]): Promise<TransactionResult> {
    if (orders.length === 0) {
      return { success: true };
    }

    const { contract } = this.requireContracts().EXCHANGE;
    return this.send(
      this.addresses.EXCHANGE,
      contract.cancelOrders,
      orders.map((order) => this.toExchangeOrder(order)),
    );
  }

  /** Blocks every order of the account from filling, effective after a block delay. */
  async selfExclude(): Promise<TransactionResult> {
    const { contract } = this.requireContracts().EXCHANGE;
    return this.send(this.addresses.EXCHANGE, contract.selfExclude);
  }

  async cancelSelfExclusion(): Promise<TransactionResult> {
    const { contract } = this.requireContracts().EXCHANGE;
    return this.send(this.addresses.EXCHANGE, contract.cancelSelfExclusion);
  }

  /** Locks `amount` collateral into a YES and a NO of the condition. */
  async split(conditionId: BigNumberish, amount: bigint, auth: GatewayAuthorization): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.split, conditionId, amount, auth);
  }

  /** Burns `amount` YES and NO of the condition for `amount` collateral. Leave out `auth` only while the Gateway's `signatureRequired()` is off. */
  async merge(
    conditionId: BigNumberish,
    amount: bigint,
    auth: GatewayAuthorization = EMPTY_GATEWAY_AUTHORIZATION,
  ): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.merge, conditionId, amount, auth);
  }

  /** Locks `amount` collateral into one YES on every market of the category. */
  async splitIntoYesSet(
    categoryId: BigNumberish,
    amount: bigint,
    auth: GatewayAuthorization,
  ): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.splitIntoYesSet, categoryId, amount, auth);
  }

  /**
   * Burns one YES on every market of the category, per unit of `amount`, for `amount` collateral. Leave out `auth` only while the Gateway's `signatureRequired()` is off.
   */
  async mergeYesSet(
    categoryId: BigNumberish,
    amount: bigint,
    auth: GatewayAuthorization = EMPTY_GATEWAY_AUTHORIZATION,
  ): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.mergeYesSet, categoryId, amount, auth);
  }

  /** Locks `cardinality * amount` collateral into `amount` NO on every market of the category. */
  async splitIntoNoSet(
    categoryId: BigNumberish,
    amount: bigint,
    auth: GatewayAuthorization,
  ): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.splitIntoNoSet, categoryId, amount, auth);
  }

  /** Burns `amount` NO on every market of the category for `cardinality * amount` collateral. Leave out `auth` only while the Gateway's `signatureRequired()` is off. */
  async mergeNoSet(
    categoryId: BigNumberish,
    amount: bigint,
    auth: GatewayAuthorization = EMPTY_GATEWAY_AUTHORIZATION,
  ): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.mergeNoSet, categoryId, amount, auth);
  }

  /** Converts `amount` of a NO position into a YES on every other market of its category. */
  async convertNo(positionId: BigNumberish, amount: bigint, auth: GatewayAuthorization): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.convertNo, positionId, amount, auth);
  }

  /** Settles `amount` of a stack position against its resolved picks. Leave out `auth` only while the Gateway's `signatureRequired()` is off. */
  async reduce(
    stackPositionId: BigNumberish,
    amount: bigint,
    auth: GatewayAuthorization = EMPTY_GATEWAY_AUTHORIZATION,
  ): Promise<TransactionResult> {
    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.reduce, stackPositionId, amount, auth);
  }

  /**
   * Redeems resolved positions, across engines, in one transaction. The authorization is for the batches of
   * `groupRedemptions(redemptions)`. Leave out `auth` only while the Gateway's `signatureRequired()` is off.
   */
  async redeem(
    redemptions: PredictRedemption[],
    auth: GatewayAuthorization = EMPTY_GATEWAY_AUTHORIZATION,
  ): Promise<TransactionResult> {
    if (redemptions.length === 0) {
      return { success: true };
    }

    const { positionIds, amounts } = groupRedemptions(redemptions);

    const { contract } = this.requireContracts().GATEWAY;
    return this.send(this.addresses.GATEWAY, contract.redeem, positionIds, amounts, auth);
  }

  /**
   * A BUY needs a collateral allowance to the exchange, and a split one to the Gateway. Nothing else needs an
   * approval: the exchange and the engines move positions by a privilege of their own.
   */
  getApprovalSteps(scope: PredictApprovalScope): ApprovalStep[] {
    switch (scope.operation) {
      case PredictApprovalOperation.TRADE: {
        return scope.side === Side.SELL ? [] : [this.exchangeAllowanceStep()];
      }
      case PredictApprovalOperation.SPLIT: {
        return [this.gatewayAllowanceStep()];
      }
      case PredictApprovalOperation.MERGE:
      case PredictApprovalOperation.REDEEM:
      case PredictApprovalOperation.CONVERT: {
        return [];
      }
    }
  }

  getAllApprovalSteps(): ApprovalStep[] {
    return [this.exchangeAllowanceStep(), this.gatewayAllowanceStep()];
  }

  private exchangeAllowanceStep(): ApprovalStep {
    return {
      id: PREDICT_EXCHANGE_ALLOWANCE_STEP_ID,
      type: PredictApprovalStepType.ERC20_ALLOWANCE,
      spender: this.addresses.EXCHANGE,
      token: this.addresses.USDT,
      ...PREDICT_EXCHANGE_ALLOWANCE_STEP_COPY,
    };
  }

  private gatewayAllowanceStep(): ApprovalStep {
    return {
      id: PREDICT_GATEWAY_ALLOWANCE_STEP_ID,
      type: PredictApprovalStepType.ERC20_ALLOWANCE,
      spender: this.addresses.GATEWAY,
      token: this.addresses.USDT,
      ...PREDICT_GATEWAY_ALLOWANCE_STEP_COPY,
    };
  }

  async checkApprovals(steps: ApprovalStep[]): Promise<ApprovalCheck[]> {
    const { multicall } = this.requireContracts();
    const owner = this.owner();

    const checks = steps.map(async (step): Promise<ApprovalCheck> => {
      if (step.type !== PredictApprovalStepType.ERC20_ALLOWANCE) {
        throw new Error(`Unsupported Predict approval: ${step.id}`);
      }

      const allowance = await multicall.USDT.contract.allowance(owner, step.spender);
      return { step, satisfied: allowance >= MaxInt256 };
    });

    return Promise.all(checks);
  }

  async checkApproval(step: ApprovalStep): Promise<boolean> {
    const [result] = await this.checkApprovals([step]);
    return result!.satisfied;
  }

  async setApproval(step: ApprovalStep, opts?: SetApprovalOptions): Promise<TransactionResult> {
    const spenders = [this.addresses.EXCHANGE, this.addresses.GATEWAY].map((address) => address.toLowerCase());
    if (step.type !== PredictApprovalStepType.ERC20_ALLOWANCE || !spenders.includes(step.spender.toLowerCase())) {
      throw new Error(`Unsupported Predict approval: ${step.id}`);
    }

    const approved = opts?.approved ?? true;
    const { contract } = this.requireContracts().USDT;
    return this.send(this.addresses.USDT, contract.approve, step.spender, approved ? (opts?.amount ?? MaxUint256) : 0n);
  }

  /** Runs the steps in order, skipping satisfied ones and stopping on the first failure by default. */
  async runApprovals(steps: ApprovalStep[], opts?: RunApprovalsOptions): Promise<ApprovalRunReport> {
    const skipSatisfied = opts?.skipSatisfied ?? true;
    const stopOnError = opts?.stopOnError ?? true;
    const onProgress = opts?.onProgress;

    const seen = new Set<string>();
    const uniqueSteps = steps.filter((step) => {
      if (seen.has(step.id)) {
        return false;
      }
      seen.add(step.id);
      return true;
    });

    const results: ApprovalStepResult[] = [];
    let success = true;

    for (const step of uniqueSteps) {
      if (skipSatisfied) {
        onProgress?.({ step, status: PredictApprovalStatus.CHECKING });

        // a failed pre-check falls through to the send rather than aborting the run.
        let alreadySatisfied = false;
        try {
          alreadySatisfied = await this.checkApproval(step);
        } catch {
          alreadySatisfied = false;
        }

        if (alreadySatisfied) {
          onProgress?.({ step, status: PredictApprovalStatus.SKIPPED });
          results.push({ step, status: PredictApprovalStatus.SKIPPED });
          continue;
        }
      }

      onProgress?.({ step, status: PredictApprovalStatus.SUBMITTING });
      const transaction = await this.setApproval(step);
      const status = transaction.success ? PredictApprovalStatus.CONFIRMED : PredictApprovalStatus.FAILED;

      onProgress?.({ step, status, transaction });
      results.push({ step, status, transaction });

      if (!transaction.success) {
        success = false;
        if (stopOnError) {
          break;
        }
      }
    }

    return { success, steps: results };
  }
}
