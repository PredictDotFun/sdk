import type { DepthLevel, OrderAmounts } from "../Types";
import { parseEther } from "ethers";
import { TimeInForce } from "./Constants";

const ONE = 10n ** 18n;
const BPS = 10_000n;
/** A signed price may sit up to 1% under the price the book quotes. */
const PRICE_SLACK = 990_000_000_000_000_000n;

/**
 * A market's fee parameters, named as `GET /markets` returns them, so a market can be passed as it is.
 *
 * `feeRateBps` is the taker rate. A referred wallet pays a discounted taker rate, which the fee estimate endpoint
 * returns as `takerFeeBps`. Passing that in its place makes every figure here exact for that wallet. The market's
 * own rate overstates the fee a referred wallet pays.
 */
export interface PredictMarketFees {
  feeRateBps: number;
  makerFeeBps: number;
  feeExponent: number;
  decimalPrecision: number;
}

/** What a bid signs, and how long it may live, which together decide the most fee it can be charged. */
export interface PredictBidTerms {
  makerAmount: bigint;
  takerAmount: bigint;
  timeInForce: TimeInForce;
  /** Only read for a GTD order. */
  isPostOnly?: boolean;
}

/** A market buy's amounts, with the fee it is estimated to pay and the fee order creation holds against it. */
export interface PredictMarketBuyAmounts extends OrderAmounts {
  /** The taker fee at the book's current prices, paid on top of what the fills cost. */
  feeWei: bigint;
  /** The most fee the order can be charged. The balance must cover `makerAmount + maxFeeWei` to place it. */
  maxFeeWei: bigint;
}

const mulDivFloor = (a: bigint, b: bigint, denominator: bigint) => (a * b) / denominator;
const mulDivCeil = (a: bigint, b: bigint, denominator: bigint) => (a * b + denominator - 1n) / denominator;
const minWei = (a: bigint, b: bigint) => (a < b ? a : b);
const maxWei = (a: bigint, b: bigint) => (a > b ? a : b);

/** `(p(1 - p))^exponent` at 1e18, rounded the same way at every step. */
function feeMultiplier(priceWei: bigint, exponent: number, mulDiv: typeof mulDivFloor): bigint {
  const base = mulDiv(priceWei, ONE - priceWei, ONE);
  let multiplier = ONE;
  for (let i = 0; i < exponent; i++) {
    multiplier = mulDiv(multiplier, base, ONE);
  }
  return multiplier;
}

/**
 * The fee charged on one fill, in USDT wei: `rate × (p(1 - p))^exponent × shares`, rounded down.
 *
 * A buyer pays it on top of what the fill costs and a seller has it taken from the proceeds. A fill at a price of
 * zero, or above one, is charged nothing.
 */
export function getPredictFillFee(
  feeRateBps: number,
  feeExponent: number,
  priceWei: bigint,
  sharesWei: bigint,
): bigint {
  if (feeRateBps <= 0 || priceWei <= 0n || priceWei > ONE) return 0n;
  return (BigInt(feeRateBps) * feeMultiplier(priceWei, feeExponent, mulDivFloor) * sharesWei) / (BPS * ONE);
}

/** The taker fee a buy of `sharesWei` pays sweeping `asks`, each level at its own price, as the exchange charges it. */
export function getPredictBuyFee(fees: PredictMarketFees, asks: DepthLevel[], sharesWei: bigint): bigint {
  let remainingWei = sharesWei;
  let feeWei = 0n;
  for (const [price, qty] of asks) {
    if (remainingWei <= 0n) break;
    const levelWei = parseEther(qty.toString());
    const filledWei = minWei(levelWei, remainingWei);
    feeWei += getPredictFillFee(fees.feeRateBps, fees.feeExponent, parseEther(price.toString()), filledWei);
    remainingWei -= filledWei;
  }
  return feeWei;
}

/**
 * The most fee a bid can ever be charged, which order creation requires on top of `makerAmount`. A post-only order
 * can only rest, so it is held at the market's maker rate and its signed price.
 *
 * Spending a fixed amount, the fee per dollar follows `(p(1 - p))^e / p`, which is largest at `(e - 1) / (2e - 1)`.
 * The fee is held at that price, but no lower than the cheapest price the order can reach and no higher than its
 * signed price. An order that may take can fill as low as the book's lowest quote, so with an exponent of 1 it is
 * held at nearly the full rate whatever the book's price.
 */
export function getPredictMaxFee(fees: PredictMarketFees, bid: PredictBidTerms): bigint {
  const isPostOnly = bid.timeInForce === TimeInForce.GTD && bid.isPostOnly === true;
  const canTake = !isPostOnly;
  const canRest = bid.timeInForce === TimeInForce.GTD;
  let feeRateBps = Math.max(fees.makerFeeBps, fees.feeRateBps);
  if (!canTake) feeRateBps = fees.makerFeeBps;
  if (!canRest) feeRateBps = fees.feeRateBps;
  if (feeRateBps <= 0 || bid.takerAmount === 0n) return 0n;

  const signedPriceWei = (bid.makerAmount * ONE) / bid.takerAmount;
  const places = BigInt(Math.min(Math.max(fees.decimalPrecision, 0), 18));
  const floorPriceWei = canTake ? ((ONE / 10n ** places) * PRICE_SLACK) / ONE : signedPriceWei;
  const exponent = BigInt(fees.feeExponent);
  const peakWei = exponent <= 1n ? 0n : ((exponent - 1n) * ONE) / (2n * exponent - 1n);
  const priceWei = minWei(maxWei(peakWei, floorPriceWei), signedPriceWei);
  if (priceWei <= 0n || priceWei > ONE) return 0n;

  const sharesWei = mulDivCeil(bid.makerAmount, ONE, priceWei);
  const multiplier = feeMultiplier(priceWei, fees.feeExponent, mulDivCeil);
  return mulDivCeil(BigInt(feeRateBps) * multiplier, sharesWei, BPS * ONE);
}
