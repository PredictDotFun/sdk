import type { PredictRedemption, PredictRedemptionBatches } from "./Types";
import type { BigNumberish } from "ethers";
import { toBigInt } from "ethers";

/** The condition (market) of a position: `positionId` without its outcome byte. */
export function getConditionId(positionId: BigNumberish): bigint {
  return toBigInt(positionId) >> 8n;
}

/** The category of a position: `positionId` without its ordinal and outcome bytes. */
export function getCategoryId(positionId: BigNumberish): bigint {
  return toBigInt(positionId) >> 16n;
}

/** The engine that manages a position. */
export function getEngineId(positionId: BigNumberish): bigint {
  return (toBigInt(positionId) >> 240n) & 0xffn;
}

/**
 * Groups redemptions into the Gateway's batches, one per engine, in order of first appearance. Request a redemption
 * authorization for exactly this grouping: the same positions grouped differently are a different redemption.
 */
export function groupRedemptions(redemptions: PredictRedemption[]): PredictRedemptionBatches {
  const batches = new Map<bigint, PredictRedemption[]>();
  for (const redemption of redemptions) {
    const engineId = getEngineId(redemption.positionId);
    batches.set(engineId, [...(batches.get(engineId) ?? []), redemption]);
  }

  return {
    positionIds: [...batches.values()].map((batch) => batch.map((r) => toBigInt(r.positionId))),
    amounts: [...batches.values()].map((batch) => batch.map((r) => r.amount)),
  };
}
