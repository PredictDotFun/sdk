import type { BaseWallet } from "ethers";
import type { PredictContracts, PredictMulticallContracts, PredictSignedOrder } from "../src/predict/Types";
import {
  AbiCoder,
  concat,
  Contract,
  getBytes,
  Interface,
  JsonRpcProvider,
  MaxInt256,
  MaxUint256,
  parseEther,
  toBeHex,
  TypedDataEncoder,
  verifyMessage,
  verifyTypedData,
  Wallet,
  ZeroHash,
} from "ethers";
import { ChainId, KernelDomainByChainId, Side } from "../src/Constants";
import { InvalidExpirationError, MakerSignerMismatchError, MissingSignerError } from "../src/Errors";
import { Logger } from "../src/Logger";
import { ERC20Abi, KernelAbi, PredictExchangeAbi, PredictGatewayAbi, PredictPositionAbi } from "../src/abis";
import { eip712WrapHash } from "../src/internal/Utils";
import {
  getCategoryId,
  getConditionId,
  getEngineId,
  groupRedemptions,
  InvalidPredictOrderOptionsError,
  PREDICT_MAX_EXPIRATION_SECONDS,
  PredictAddressesByChainId,
  PredictApprovalOperation,
  PredictNotDeployedError,
  PredictOrderBuilder,
  PredictOrderStrategy,
  ReservedBalancePolicy,
  SelfTradePrevention,
  TimeInForce,
} from "../src/predict";

const addresses = PredictAddressesByChainId[ChainId.BnbTestnet]!;

const mockSigner = {
  address: "0x1111111111111111111111111111111111111111",
  provider: {
    _isMulticallProvider: true,
  },
  signTypedData: jest.fn().mockResolvedValue("0xmocksignature"),
  connect: jest.fn().mockReturnValue({
    signTypedData: jest.fn().mockResolvedValue("0xmocksignature"),
  }),
} as unknown as BaseWallet;

/** A contract write method shaped like an ethers v6 typechain method (callable + `estimateGas`). */
function mockTxMethod(success = true) {
  const fn = jest.fn().mockResolvedValue({
    wait: jest.fn().mockResolvedValue({ status: success ? 1 : 0 }),
  }) as jest.Mock & { estimateGas: jest.Mock };
  fn.estimateGas = jest.fn().mockResolvedValue(21_000n);
  return fn;
}

/** A builder whose node answers the multicall with one call's `success` and `returnData`. */
function makeBuilderWithCallResult(success: boolean, returnData: string) {
  const provider = new JsonRpcProvider("https://node.example/rpc", ChainId.BnbTestnet, { staticNetwork: true });
  const response = AbiCoder.defaultAbiCoder().encode(["tuple(bool,bytes)[]"], [[[success, returnData]]]);
  jest.spyOn(provider, "send").mockResolvedValue(response);

  return PredictOrderBuilder.make(ChainId.BnbTestnet, Wallet.createRandom(), { provider });
}

const toWei = (amount: number) => parseEther(amount.toString());
const nowSeconds = () => Math.floor(Date.now() / 1000);

const signedOrder: PredictSignedOrder = {
  salt: "7",
  maker: "0x00000000000000000000000000000000000000aa",
  positionId: "12345",
  makerAmount: "1000",
  takerAmount: "2000",
  side: Side.BUY,
  expiration: "1800000000",
  builder: ZeroHash,
  hash: "0x" + "ab".repeat(32),
  signature: "0x" + "11".repeat(65),
};

// A chain the SDK has no Predict addresses for.
const UNDEPLOYED_CHAIN_ID = 1 as ChainId;

describe("PredictOrderBuilder.make", () => {
  it("throws PredictNotDeployedError on a chain without Predict addresses", () => {
    expect(() => PredictOrderBuilder.make(UNDEPLOYED_CHAIN_ID)).toThrow(PredictNotDeployedError);
  });

  it("accepts an addresses override on a chain without Predict addresses", () => {
    expect(() => PredictOrderBuilder.make(UNDEPLOYED_CHAIN_ID, undefined, { addresses })).not.toThrow();
  });

  it("reads and writes through the provider the caller names", async () => {
    const provider = new JsonRpcProvider("https://node.example/rpc");
    const signer = Wallet.createRandom();

    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, signer, { provider });

    expect(builder.contracts?.EXCHANGE.contract.runner?.provider).toBe(provider);
  });

  it("prefers the signer's own provider over the named one", async () => {
    const own = new JsonRpcProvider("https://own.example/rpc");
    const named = new JsonRpcProvider("https://named.example/rpc");
    const signer = Wallet.createRandom().connect(own);

    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, signer, { provider: named });

    expect(builder.contracts?.EXCHANGE.contract.runner?.provider).toBe(own);
  });
});

describe("Order hashing", () => {
  // From `hashOrder` on the testnet exchange at 0x888888aE7C528E2Cff3118c9035AF526829Ddb5D.
  it("matches the testnet exchange's hashOrder", () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    const typedData = builder.buildTypedData({
      salt: "7",
      maker: "0x00000000000000000000000000000000000000aa",
      positionId: "12345",
      makerAmount: "1000",
      takerAmount: "2000",
      side: Side.SELL,
      expiration: "1800000000",
      builder: "0x" + "b1".repeat(32),
    });

    expect(builder.buildTypedDataHash(typedData)).toBe(
      "0xe8b753960885520204d592d747b296fa43de405440a7a8cd338151f6defbcb36",
    );
  });

  // The vector of the backend's `hash_order_v2` tests (exchange 0x1000…0001 on chain 56).
  it.each([
    [Side.BUY, "0x74b35f36f42ec3a56888d82b3508ba41ef58a5e4d6b2714dbda6ca100873cc7c"],
    [Side.SELL, "0x2b5fc06456fd5cf1082b891191dc128ef00e0275802f612349ac5e4e3ce9bab2"],
  ])("matches the backend's vector for side %s", (side, expected) => {
    const builder = PredictOrderBuilder.make(ChainId.BnbMainnet, undefined, {
      addresses: { ...addresses, EXCHANGE: "0x1000000000000000000000000000000000000001" },
    });
    const typedData = builder.buildTypedData({
      salt: "7",
      maker: "0x00000000000000000000000000000000000000aa",
      positionId: "12345",
      makerAmount: "1000",
      takerAmount: "2000",
      side,
      expiration: "0",
      builder: ZeroHash,
    });

    expect(builder.buildTypedDataHash(typedData)).toBe(expected);
  });

  it("uses the exchange's type string", () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    const { EIP712Domain: _, ...types } = builder.buildTypedData(
      builder.buildOrder(PredictOrderStrategy.LIMIT, {
        side: Side.BUY,
        positionId: 1n,
        makerAmount: 1n,
        takerAmount: 1n,
        maker: "0x00000000000000000000000000000000000000aa",
      }),
    ).types;

    expect(TypedDataEncoder.from(types).encodeType("Order")).toBe(
      "Order(uint256 salt,address maker,uint256 positionId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint256 expiration,bytes32 builder)",
    );
  });

  it("signs under the exchange's domain", () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    const { domain } = builder.buildTypedData(signedOrder);

    expect(domain).toEqual({
      name: "predict.fun Exchange",
      version: "1",
      chainId: ChainId.BnbTestnet,
      verifyingContract: addresses.EXCHANGE,
    });
  });
});

describe("buildOrder", () => {
  const builder = PredictOrderBuilder.make(ChainId.BnbTestnet, undefined, { generateSalt: () => "1234" });
  const maker = "0x00000000000000000000000000000000000000aa";
  const input = { side: Side.BUY, positionId: 7001n, makerAmount: toWei(4), takerAmount: toWei(10), maker };

  it("builds a LIMIT order with the latest expiration the API accepts by default", () => {
    const before = nowSeconds();
    const order = builder.buildOrder(PredictOrderStrategy.LIMIT, input);
    const expiration = Number(order.expiration);

    expect(order).toEqual(
      expect.objectContaining({
        salt: "1234",
        maker,
        positionId: "7001",
        makerAmount: toWei(4).toString(),
        takerAmount: toWei(10).toString(),
        side: Side.BUY,
        builder: ZeroHash,
      }),
    );
    expect(expiration).toBeLessThanOrEqual(before + PREDICT_MAX_EXPIRATION_SECONDS);
    expect(expiration).toBeGreaterThan(before + PREDICT_MAX_EXPIRATION_SECONDS - 60 * 60);
  });

  it("builds a MARKET order expiring in 5 minutes, ignoring expiresAt", () => {
    const before = nowSeconds();
    const order = builder.buildOrder(PredictOrderStrategy.MARKET, {
      ...input,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    expect(Number(order.expiration)).toBeGreaterThanOrEqual(before + 300);
    expect(Number(order.expiration)).toBeLessThanOrEqual(before + 301);
  });

  it("keeps an expiresAt inside the window", () => {
    const expiresAt = new Date((nowSeconds() + 3600) * 1000);
    const order = builder.buildOrder(PredictOrderStrategy.LIMIT, { ...input, expiresAt });

    expect(order.expiration).toBe(String(Math.floor(expiresAt.getTime() / 1000)));
  });

  it("refuses an expiresAt sooner than 2 minutes", () => {
    const expiresAt = new Date((nowSeconds() + 60) * 1000);
    expect(() => builder.buildOrder(PredictOrderStrategy.LIMIT, { ...input, expiresAt })).toThrow(
      InvalidExpirationError,
    );
  });

  it("refuses an expiresAt later than 30 days", () => {
    const expiresAt = new Date((nowSeconds() + PREDICT_MAX_EXPIRATION_SECONDS + 60) * 1000);
    expect(() => builder.buildOrder(PredictOrderStrategy.LIMIT, { ...input, expiresAt })).toThrow(
      InvalidExpirationError,
    );
  });

  it("carries a builder tag", () => {
    const tag = "0x" + "b1".repeat(32);
    expect(builder.buildOrder(PredictOrderStrategy.LIMIT, { ...input, builder: tag }).builder).toBe(tag);
  });

  it("needs a maker without a signer", () => {
    const { maker: _, ...withoutMaker } = input;
    expect(() => builder.buildOrder(PredictOrderStrategy.LIMIT, withoutMaker)).toThrow(MissingSignerError);
  });

  it("uses the signer as the maker, and refuses a different maker", async () => {
    const signed = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const { maker: _, ...withoutMaker } = input;

    expect(signed.buildOrder(PredictOrderStrategy.LIMIT, withoutMaker).maker).toBe(mockSigner.address);
    expect(() => signed.buildOrder(PredictOrderStrategy.LIMIT, input)).toThrow(MakerSignerMismatchError);
  });
});

describe("signTypedDataOrder", () => {
  it("signs as an EOA, with the order hash", async () => {
    const wallet = Wallet.createRandom();
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, wallet);
    const order = builder.buildOrder(PredictOrderStrategy.LIMIT, {
      side: Side.BUY,
      positionId: 7001n,
      makerAmount: toWei(4),
      takerAmount: toWei(10),
    });
    const typedData = builder.buildTypedData(order);
    const signed = await builder.signTypedDataOrder(typedData);
    const { EIP712Domain: _, ...types } = typedData.types;

    expect(signed.maker).toBe(wallet.address);
    expect(signed.hash).toBe(builder.buildTypedDataHash(typedData));
    expect(verifyTypedData(typedData.domain, types, typedData.message, signed.signature)).toBe(wallet.address);
  });

  it("signs as a Predict account through its Kernel validator", async () => {
    const wallet = Wallet.createRandom();
    const predictAccount = "0x2222222222222222222222222222222222222222";
    const builder = new PredictOrderBuilder(
      ChainId.BnbTestnet,
      addresses,
      () => "1",
      new Logger(),
      wallet,
      predictAccount,
    );

    const order = builder.buildOrder(PredictOrderStrategy.LIMIT, {
      side: Side.SELL,
      positionId: 7001n,
      makerAmount: toWei(10),
      takerAmount: toWei(4),
    });
    const signed = await builder.signTypedDataOrder(builder.buildTypedData(order));

    expect(signed.maker).toBe(predictAccount);

    const prefix = concat(["0x01", addresses.ECDSA_VALIDATOR]).toLowerCase();
    expect(signed.signature.toLowerCase().startsWith(prefix)).toBe(true);

    const digest = eip712WrapHash(signed.hash, {
      ...KernelDomainByChainId[ChainId.BnbTestnet],
      verifyingContract: predictAccount,
    });
    const ecdsa = "0x" + signed.signature.slice(prefix.length);
    expect(verifyMessage(getBytes(digest), ecdsa)).toBe(wallet.address);
  });

  it("throws MissingSignerError without a signer", async () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    await expect(builder.signTypedDataOrder(builder.buildTypedData(signedOrder))).rejects.toBeInstanceOf(
      MissingSignerError,
    );
  });
});

describe("buildCreateOrderBody", () => {
  const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
  const limitAmounts = builder.getLimitOrderAmounts({
    side: Side.BUY,
    pricePerShareWei: toWei(0.4),
    quantityWei: toWei(10),
  });
  const marketAmounts = { ...limitAmounts, slippageBps: 50n, isMinAmountOut: true };

  it("builds a GTD body in the API's wire format", () => {
    const body = builder.buildCreateOrderBody(signedOrder, limitAmounts, {
      timeInForce: TimeInForce.GTD,
      selfTradePrevention: SelfTradePrevention.CANCEL_MAKER,
    });

    expect(body).toEqual({
      order: {
        salt: "7",
        maker: signedOrder.maker,
        positionId: "12345",
        makerAmount: "1000",
        takerAmount: "2000",
        side: 0,
        expiration: 1_800_000_000,
        signature: signedOrder.signature,
        builder: ZeroHash,
        hash: signedOrder.hash,
      },
      price: "400000000000000000",
      timeInForce: "GTD",
      isPostOnly: false,
      selfTradePrevention: "CANCEL_MAKER",
    });
  });

  it("carries isPostOnly on a GTD order", () => {
    const body = builder.buildCreateOrderBody(signedOrder, limitAmounts, {
      timeInForce: TimeInForce.GTD,
      selfTradePrevention: SelfTradePrevention.CANCEL_BOTH,
      isPostOnly: true,
    });

    expect(body.isPostOnly).toBe(true);
  });

  it.each([TimeInForce.IOC, TimeInForce.FOK])("carries the slippage of the amounts on a %s order", (timeInForce) => {
    const body = builder.buildCreateOrderBody(signedOrder, marketAmounts, {
      timeInForce,
      selfTradePrevention: SelfTradePrevention.CANCEL_TAKER,
      reservedBalancePolicy: ReservedBalancePolicy.REJECT_MARKET_ORDER,
    });

    expect(body).toEqual(
      expect.objectContaining({
        timeInForce,
        slippageBps: 50,
        isMinAmountOut: true,
        reservedBalancePolicy: "REJECT_MARKET_ORDER",
      }),
    );
    expect(body).not.toHaveProperty("isPostOnly");
  });

  it("uses an explicit price over the amounts' price", () => {
    const body = builder.buildCreateOrderBody(signedOrder, marketAmounts, {
      timeInForce: TimeInForce.IOC,
      selfTradePrevention: SelfTradePrevention.CANCEL_MAKER,
      price: toWei(0.41),
    });

    expect(body.price).toBe("410000000000000000");
  });

  it("refuses isPostOnly on an immediate order", () => {
    expect(() =>
      builder.buildCreateOrderBody(signedOrder, marketAmounts, {
        timeInForce: TimeInForce.IOC,
        selfTradePrevention: SelfTradePrevention.CANCEL_MAKER,
        isPostOnly: true,
      }),
    ).toThrow(InvalidPredictOrderOptionsError);
  });

  it("refuses reservedBalancePolicy on a GTD order", () => {
    expect(() =>
      builder.buildCreateOrderBody(signedOrder, limitAmounts, {
        timeInForce: TimeInForce.GTD,
        selfTradePrevention: SelfTradePrevention.CANCEL_MAKER,
        reservedBalancePolicy: ReservedBalancePolicy.SKIP_RESERVED_BALANCE_CHECKS,
      }),
    ).toThrow(InvalidPredictOrderOptionsError);
  });
});

describe("Approvals", () => {
  const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);

  it("needs a collateral allowance to the exchange to buy", () => {
    expect(builder.getApprovalSteps({ operation: PredictApprovalOperation.TRADE, side: Side.BUY })).toEqual([
      {
        id: "ERC20_ALLOWANCE:EXCHANGE",
        type: "ERC20_ALLOWANCE",
        spender: addresses.EXCHANGE,
        token: addresses.USDT,
        label: "Exchange Allowance",
        description: "Grants the exchange permission to use your collateral to trade.",
      },
    ]);
  });

  it("needs nothing to sell", () => {
    expect(builder.getApprovalSteps({ operation: PredictApprovalOperation.TRADE, side: Side.SELL })).toEqual([]);
  });

  it("covers both sides when the side is omitted", () => {
    expect(builder.getApprovalSteps({ operation: PredictApprovalOperation.TRADE }).map((s) => s.id)).toEqual([
      "ERC20_ALLOWANCE:EXCHANGE",
    ]);
    expect(builder.getAllApprovalSteps().map((s) => s.id)).toEqual([
      "ERC20_ALLOWANCE:EXCHANGE",
      "ERC20_ALLOWANCE:GATEWAY",
    ]);
  });

  it("needs a collateral allowance to the Gateway to split, and nothing to merge, redeem or convert", () => {
    expect(builder.getApprovalSteps({ operation: PredictApprovalOperation.SPLIT })).toEqual([
      expect.objectContaining({
        id: "ERC20_ALLOWANCE:GATEWAY",
        spender: addresses.GATEWAY,
        token: addresses.USDT,
        label: "Split Allowance",
      }),
    ]);
    for (const operation of [
      PredictApprovalOperation.MERGE,
      PredictApprovalOperation.REDEEM,
      PredictApprovalOperation.CONVERT,
    ]) {
      expect(builder.getApprovalSteps({ operation })).toEqual([]);
    }
  });

  it("is satisfied once the allowance reaches MaxInt256", async () => {
    const signed = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const allowance = jest.fn().mockResolvedValueOnce(MaxInt256).mockResolvedValueOnce(10n);
    (signed.contracts!.multicall.USDT as { contract: unknown }).contract = { allowance };

    const [step] = signed.getAllApprovalSteps();
    expect(await signed.checkApproval(step!)).toBe(true);
    expect(await signed.checkApproval(step!)).toBe(false);
    expect(allowance).toHaveBeenCalledWith(mockSigner.address, addresses.EXCHANGE);
  });

  it("approves MaxUint256 to the exchange", async () => {
    const signed = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const approve = mockTxMethod();
    (signed.contracts!.USDT as { contract: unknown }).contract = { approve };

    const [step] = signed.getAllApprovalSteps();
    const result = await signed.setApproval(step!);

    expect(result.success).toBe(true);
    expect(approve).toHaveBeenCalledWith(addresses.EXCHANGE, MaxUint256, expect.any(Object));
  });

  it("runs the steps, skipping a satisfied one", async () => {
    const signed = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    jest.spyOn(signed, "checkApproval").mockResolvedValue(true);
    const setApproval = jest.spyOn(signed, "setApproval");

    const report = await signed.runApprovals(signed.getAllApprovalSteps());

    expect(report.success).toBe(true);
    expect(report.steps.map((s) => s.status)).toEqual(["skipped", "skipped"]);
    expect(setApproval).not.toHaveBeenCalled();
  });

  it("throws without a signer", async () => {
    const [step] = builder.getAllApprovalSteps();
    await expect(builder.setApproval(step!)).rejects.toBeInstanceOf(MissingSignerError);
  });
});

describe("cancelOrders", () => {
  const exchangeCodec = new Interface(PredictExchangeAbi);
  const exchangeOrder = {
    salt: signedOrder.salt,
    maker: signedOrder.maker,
    positionId: signedOrder.positionId,
    makerAmount: signedOrder.makerAmount,
    takerAmount: signedOrder.takerAmount,
    side: signedOrder.side,
    expiration: signedOrder.expiration,
    builder: signedOrder.builder,
    signature: signedOrder.signature,
  };

  it("does nothing for no orders", async () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    expect(await builder.cancelOrders([])).toEqual({ success: true });
  });

  it("calls the exchange with the signed orders, without their hash", async () => {
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const cancelOrders = mockTxMethod();
    (builder.contracts!.EXCHANGE as { contract: unknown }).contract = { cancelOrders };

    const result = await builder.cancelOrders([signedOrder]);

    expect(result.success).toBe(true);
    expect(cancelOrders).toHaveBeenCalledWith([exchangeOrder], expect.any(Object));
  });

  it("goes through the Kernel for a Predict account", async () => {
    const execute = mockTxMethod();
    const entry = (codec: Interface, contract: unknown) => ({ contract, codec }) as never;
    const base: PredictContracts = {
      EXCHANGE: entry(exchangeCodec, new Contract(addresses.EXCHANGE, exchangeCodec)),
      POSITION: entry(new Interface([]), {}),
      GATEWAY: entry(new Interface([]), {}),
      USDT: entry(new Interface(ERC20Abi), {}),
      KERNEL: entry(new Interface(KernelAbi), { execute }),
      ECDSA_VALIDATOR: entry(new Interface([]), {}),
    };
    const contracts: PredictMulticallContracts = { ...base, multicall: base };
    const builder = new PredictOrderBuilder(
      ChainId.BnbTestnet,
      addresses,
      () => "1",
      new Logger(),
      mockSigner,
      "0x2222222222222222222222222222222222222222",
      contracts,
    );

    await builder.cancelOrders([signedOrder]);

    const calldata = concat([
      addresses.EXCHANGE,
      toBeHex(0n, 32),
      exchangeCodec.encodeFunctionData("cancelOrders", [[exchangeOrder]]),
    ]);
    expect(execute).toHaveBeenCalledWith(ZeroHash, calldata, expect.any(Object));
  });

  it("throws without a signer", async () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    await expect(builder.cancelOrders([signedOrder])).rejects.toBeInstanceOf(MissingSignerError);
  });
});

describe("validateOrder", () => {
  const exchangeCodec = new Interface(PredictExchangeAbi);

  it("returns the unfilled amount", async () => {
    const builder = await makeBuilderWithCallResult(true, exchangeCodec.encodeFunctionResult("validateOrder", [1000n]));
    expect(await builder.validateOrder(signedOrder)).toBe(1000n);
  });

  it("throws the exchange's revert", async () => {
    const revert = exchangeCodec.encodeErrorResult("Exchange__InvalidSignature", [signedOrder.hash]);
    const builder = await makeBuilderWithCallResult(false, revert);

    await expect(builder.validateOrder(signedOrder)).rejects.toMatchObject({
      code: "CALL_EXCEPTION",
      revert: { name: "Exchange__InvalidSignature" },
    });
  });
});

describe("Position ids", () => {
  // [oracleId 3 | engineId 2 | topicId | cardinality 4 | free | ordinal 1 | outcome NO]
  const categoryId = (3n << 232n) | (2n << 224n) | (0xab_cd_efn << 64n) | (4n << 56n);
  const conditionId = (categoryId << 8n) | 1n;
  const positionId = (conditionId << 8n) | 1n;

  it("derives the condition, category and engine of a position", () => {
    expect(getConditionId(positionId)).toBe(conditionId);
    expect(getCategoryId(positionId)).toBe(categoryId);
    expect(getEngineId(positionId)).toBe(2n);
    expect(getConditionId(positionId.toString())).toBe(conditionId);
  });
});

describe("Position", () => {
  it("decodes a freeze", () => {
    const codec = new Interface(PredictPositionAbi);
    const data = codec.encodeErrorResult("Position__Frozen", ["0x00000000000000000000000000000000000000aa"]);
    expect(codec.parseError(data)!.name).toBe("Position__Frozen");
  });
});

describe("Gateway", () => {
  const gatewayCodec = new Interface(PredictGatewayAbi);
  const auth = { validFrom: "1757000000", refBlock: "123", nonce: "4", signature: "0x" + "22".repeat(65) };
  const emptyAuth = { validFrom: "0", refBlock: "0", nonce: "0", signature: "0x" };
  const conditionId = 0x1_23n;
  const binaryPosition = (2n << 240n) | 0x10_00n;
  const negRiskPosition = (3n << 240n) | 0x20_00n;

  it("splits through the Gateway with the authorization", async () => {
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const split = mockTxMethod();
    (builder.contracts!.GATEWAY as { contract: unknown }).contract = { split };

    const result = await builder.split(conditionId, toWei(5), auth);

    expect(result.success).toBe(true);
    expect(split).toHaveBeenCalledWith(conditionId, toWei(5), auth, expect.any(Object));
  });

  it("merges through the Gateway with the authorization", async () => {
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const merge = mockTxMethod();
    (builder.contracts!.GATEWAY as { contract: unknown }).contract = { merge };

    await builder.merge(conditionId, toWei(5), auth);

    expect(merge).toHaveBeenCalledWith(conditionId, toWei(5), auth, expect.any(Object));
  });

  it("redeems in one batch per engine", async () => {
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const redeem = mockTxMethod();
    (builder.contracts!.GATEWAY as { contract: unknown }).contract = { redeem };

    await builder.redeem(
      [
        { positionId: binaryPosition, amount: 1n },
        { positionId: negRiskPosition, amount: 2n },
        { positionId: binaryPosition + 1n, amount: 3n },
      ],
      auth,
    );

    expect(redeem).toHaveBeenCalledWith(
      [[binaryPosition, binaryPosition + 1n], [negRiskPosition]],
      [[1n, 3n], [2n]],
      auth,
      expect.any(Object),
    );
  });

  it("groups redemptions as the Gateway takes them", () => {
    expect(
      groupRedemptions([
        { positionId: binaryPosition.toString(), amount: 1n },
        { positionId: negRiskPosition, amount: 2n },
        { positionId: binaryPosition + 1n, amount: 3n },
      ]),
    ).toEqual({
      positionIds: [[binaryPosition, binaryPosition + 1n], [negRiskPosition]],
      amounts: [[1n, 3n], [2n]],
    });
  });

  it.each(["merge", "mergeYesSet", "mergeNoSet", "reduce"] as const)(
    "%s sends an empty authorization when none is given",
    async (operation) => {
      const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
      const method = mockTxMethod();
      (builder.contracts!.GATEWAY as { contract: unknown }).contract = { [operation]: method };

      await builder[operation](conditionId, toWei(5));

      expect(method).toHaveBeenCalledWith(conditionId, toWei(5), emptyAuth, expect.any(Object));
    },
  );

  it("redeems with an empty authorization when none is given", async () => {
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const redeem = mockTxMethod();
    (builder.contracts!.GATEWAY as { contract: unknown }).contract = { redeem };

    await builder.redeem([{ positionId: binaryPosition, amount: 1n }]);

    expect(redeem).toHaveBeenCalledWith([[binaryPosition]], [[1n]], emptyAuth, expect.any(Object));
  });

  it("encodes a redemption with its authorization", () => {
    const data = gatewayCodec.encodeFunctionData("redeem", [[[binaryPosition]], [[1n]], auth]);
    expect(gatewayCodec.parseTransaction({ data })!.args[2].signature).toBe(auth.signature);
  });

  it("reduces through the Gateway with the authorization", async () => {
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const reduce = mockTxMethod();
    (builder.contracts!.GATEWAY as { contract: unknown }).contract = { reduce };

    await builder.reduce(binaryPosition, toWei(5), auth);

    expect(reduce).toHaveBeenCalledWith(binaryPosition, toWei(5), auth, expect.any(Object));
  });

  it("does nothing to redeem nothing", async () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    expect(await builder.redeem([])).toEqual({ success: true });
  });

  it("goes through the Kernel for a Predict account", async () => {
    const execute = mockTxMethod();
    const entry = (codec: Interface, contract: unknown) => ({ contract, codec }) as never;
    const base: PredictContracts = {
      EXCHANGE: entry(new Interface([]), {}),
      POSITION: entry(new Interface([]), {}),
      GATEWAY: entry(gatewayCodec, new Contract(addresses.GATEWAY, gatewayCodec)),
      USDT: entry(new Interface(ERC20Abi), {}),
      KERNEL: entry(new Interface(KernelAbi), { execute }),
      ECDSA_VALIDATOR: entry(new Interface([]), {}),
    };
    const builder = new PredictOrderBuilder(
      ChainId.BnbTestnet,
      addresses,
      () => "1",
      new Logger(),
      mockSigner,
      "0x2222222222222222222222222222222222222222",
      { ...base, multicall: base },
    );

    await builder.splitIntoNoSet(conditionId >> 8n, toWei(5), auth);

    const calldata = concat([
      addresses.GATEWAY,
      toBeHex(0n, 32),
      gatewayCodec.encodeFunctionData("splitIntoNoSet", [conditionId >> 8n, toWei(5), auth]),
    ]);
    expect(execute).toHaveBeenCalledWith(ZeroHash, calldata, expect.any(Object));
  });

  it("approves the Gateway for collateral", async () => {
    const builder = await PredictOrderBuilder.make(ChainId.BnbTestnet, mockSigner);
    const approve = mockTxMethod();
    (builder.contracts!.USDT as { contract: unknown }).contract = { approve };

    const [step] = builder.getApprovalSteps({ operation: PredictApprovalOperation.SPLIT });
    await builder.setApproval(step!);

    expect(approve).toHaveBeenCalledWith(addresses.GATEWAY, MaxUint256, expect.any(Object));
  });

  it("throws without a signer", async () => {
    const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
    await expect(builder.split(conditionId, 1n, auth)).rejects.toBeInstanceOf(MissingSignerError);
  });
});
