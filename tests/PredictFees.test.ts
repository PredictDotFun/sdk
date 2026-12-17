import { parseEther } from "ethers";
import { ChainId, Side } from "../src/Constants";
import { InvalidQuantityError } from "../src/Errors";
import {
  getPredictBuyFee,
  getPredictFillFee,
  getPredictMaxFee,
  PredictOrderBuilder,
  TimeInForce,
} from "../src/predict";

const fees = { feeRateBps: 200, makerFeeBps: 0, feeExponent: 1, decimalPrecision: 2 };
const builder = PredictOrderBuilder.make(ChainId.BnbTestnet);
const book = { updateTimestampMs: 0, asks: [[0.6, 1000]] as [number, number][], bids: [] };

describe("getPredictFillFee", () => {
  it.each([
    [1, "0.48"],
    [2, "0.1152"],
  ])("charges rate × (p(1 - p))^%i × shares", (feeExponent, expected) => {
    expect(getPredictFillFee(200, feeExponent, parseEther("0.6"), parseEther("100"))).toBe(parseEther(expected));
  });

  it.each([0n, parseEther("1.01")])("charges nothing at a price of %s", (priceWei) => {
    expect(getPredictFillFee(200, 1, priceWei, parseEther("100"))).toBe(0n);
  });
});

describe("getPredictBuyFee", () => {
  it("prices each level of the sweep at its own price", () => {
    const asks: [number, number][] = [
      [0.5, 10],
      [0.6, 100],
    ];
    expect(getPredictBuyFee(fees, asks, parseEther("50"))).toBe(parseEther("0.242"));
  });
});

describe("getPredictMaxFee", () => {
  const bid = { makerAmount: parseEther("60"), takerAmount: parseEther("100") };

  it("holds a market buy at the lowest tick, nearly the full rate per dollar", () => {
    const maxFee = getPredictMaxFee(fees, { ...bid, timeInForce: TimeInForce.IOC });
    expect(maxFee).toBeGreaterThanOrEqual(parseEther("1.18812"));
    expect(maxFee).toBeLessThan(parseEther("1.18813"));
  });

  it("holds a plain limit buy like one that may take", () => {
    expect(getPredictMaxFee(fees, { ...bid, timeInForce: TimeInForce.GTD })).toBe(
      getPredictMaxFee(fees, { ...bid, timeInForce: TimeInForce.FOK }),
    );
  });

  it("holds nothing for a post-only buy in a market without a maker fee", () => {
    expect(getPredictMaxFee(fees, { ...bid, timeInForce: TimeInForce.GTD, isPostOnly: true })).toBe(0n);
  });

  it("holds at the curve's peak when the exponent puts it inside the order's reach", () => {
    // (p(1 - p))^2 / p peaks at p = 1/3, where it is 4/27 of the rate per dollar.
    const maxFee = getPredictMaxFee({ ...fees, feeExponent: 2 }, { ...bid, timeInForce: TimeInForce.IOC });
    expect(maxFee).toBeGreaterThanOrEqual(parseEther("0.17777"));
    expect(maxFee).toBeLessThan(parseEther("0.17779"));
  });

  it("holds at the signed price when that is below the curve's peak", () => {
    const cheap = { makerAmount: parseEther("20"), takerAmount: parseEther("100") };
    const maxFee = getPredictMaxFee({ ...fees, feeExponent: 2 }, { ...cheap, timeInForce: TimeInForce.IOC });
    expect(maxFee).toBe(parseEther("0.0512"));
  });
});

describe("getMarketBuyAmountsWithFee", () => {
  it("keeps the order and its estimated fee inside the total", () => {
    const total = parseEther("50");
    const buy = builder.getMarketBuyAmountsWithFee({ side: Side.BUY, valueWei: total }, book, fees);
    expect(buy.makerAmount + buy.feeWei).toBeLessThanOrEqual(total);
    expect(buy.makerAmount + buy.feeWei).toBeGreaterThan(parseEther("49.99"));
    expect(buy.feeWei).toBe(getPredictBuyFee(fees, book.asks, buy.amount));
  });

  it("refuses a total that is under the minimum order once the fee is set aside", () => {
    expect(() => builder.getMarketBuyAmountsWithFee({ side: Side.BUY, valueWei: parseEther("1") }, book, fees)).toThrow(
      InvalidQuantityError,
    );
  });
});

describe("getMaxMarketBuyAmounts", () => {
  it("sizes the largest order the balance can hold, so order creation accepts it", () => {
    const balance = parseEther("50");
    const buy = builder.getMaxMarketBuyAmounts(balance, book, fees);
    expect(buy.makerAmount + buy.maxFeeWei).toBeLessThanOrEqual(balance);
    expect(buy.makerAmount).toBeGreaterThan(parseEther("49"));
    expect(buy.makerAmount + buy.feeWei).toBeLessThan(balance);
  });
});
