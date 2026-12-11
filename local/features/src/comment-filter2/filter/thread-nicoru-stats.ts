import { CF2Comment, NicoruCond } from "@/types/filter-types";

export type NormalizedNicoruMode = "include" | "exclude";

export interface NormalizedNicoruCond {
  op: NicoruCond["op"];
  mode: NormalizedNicoruMode;
  value: number;
  rangeEnd?: number;
  isValid: boolean;
}

export interface ThreadNicoruStats {
  totalComments: number;
  minNicoru: number;
  maxNicoru: number;
  countsByValue: Map<number, number>;
  sortedValues: number[];
  /** sortedValues[0..i] の累積件数 (長さ = sortedValues.length + 1, prefixCounts[0] = 0) */
  prefixCounts?: number[];
}

export function toNumericValue(value: unknown): number | null {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export function normalizeNicoruCondition(
  cond?: NicoruCond,
): NormalizedNicoruCond | undefined {
  if (!cond) {
    return undefined;
  }

  const modeValue = (cond.mode ?? "exclude").toString().trim().toLowerCase();
  const mode: NormalizedNicoruMode =
    modeValue === "include" ? "include" : "exclude";

  if (cond.op === "range") {
    if (!Array.isArray(cond.value) || cond.value.length !== 2) {
      return undefined;
    }

    const start = toNumericValue(cond.value[0]);
    const end = toNumericValue(cond.value[1]);
    if (start === null || end === null) {
      return undefined;
    }

    const normalizedStart = Math.min(start, end);
    const normalizedEnd = Math.max(start, end);

    return {
      op: "range",
      mode,
      value: normalizedStart,
      rangeEnd: normalizedEnd,
      isValid: true,
    };
  }

  const numericValue = toNumericValue(cond.value);
  if (numericValue === null) {
    return undefined;
  }

  return {
    op: cond.op,
    mode,
    value: numericValue,
    isValid: true,
  };
}

export function evaluateNicoruPossibility(
  cond: NormalizedNicoruCond,
  stats: ThreadNicoruStats,
): { canBeMet: boolean; canBeUnmet: boolean } {
  const total = stats.totalComments;

  if (total === 0) {
    return { canBeMet: false, canBeUnmet: false };
  }

  switch (cond.op) {
    case "=": {
      const metCount = stats.countsByValue.get(cond.value) ?? 0;
      return {
        canBeMet: metCount > 0,
        canBeUnmet: metCount < total,
      };
    }
    case ">":
      return {
        canBeMet: stats.maxNicoru > cond.value,
        canBeUnmet: stats.minNicoru <= cond.value,
      };
    case "<":
      return {
        canBeMet: stats.minNicoru < cond.value,
        canBeUnmet: stats.maxNicoru >= cond.value,
      };
    case ">=":
      return {
        canBeMet: stats.maxNicoru >= cond.value,
        canBeUnmet: stats.minNicoru < cond.value,
      };
    case "<=":
      return {
        canBeMet: stats.minNicoru <= cond.value,
        canBeUnmet: stats.maxNicoru > cond.value,
      };
    case "range": {
      const start = cond.value;
      const end = cond.rangeEnd ?? cond.value;

      // O(1) 境界早抜け
      if (stats.maxNicoru < start || stats.minNicoru > end) {
        return { canBeMet: false, canBeUnmet: true };
      }

      const sortedValues = stats.sortedValues;
      const prefixCounts = stats.prefixCounts;

      if (prefixCounts && prefixCounts.length === sortedValues.length + 1) {
        // Lean 4 `prefix_sum_range_eq_spec` 証明済み: O(log U) 二分探索 + 累積和差分
        let lo = 0;
        let hi = sortedValues.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sortedValues[mid] < start) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        const startIdx = lo;

        lo = startIdx;
        hi = sortedValues.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sortedValues[mid] <= end) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        const endIdx = lo;

        const metCount = prefixCounts[endIdx] - prefixCounts[startIdx];
        return {
          canBeMet: metCount > 0,
          canBeUnmet: metCount < total,
        };
      }

      let metCount = 0;
      for (const value of sortedValues) {
        if (value < start) {
          continue;
        }
        if (value > end) {
          break;
        }
        metCount += stats.countsByValue.get(value) ?? 0;
      }

      return {
        canBeMet: metCount > 0,
        canBeUnmet: metCount < total,
      };
    }
    default:
      return { canBeMet: true, canBeUnmet: true };
  }
}

export function evaluateNicoruConditionNumeric(
  cond: NormalizedNicoruCond,
  numericValue: number,
): boolean {
  if (!cond.isValid) {
    return true;
  }

  const matches = doesNicoruConditionMatch(cond, numericValue);
  return cond.mode === "include" ? matches : !matches;
}

export function doesNicoruConditionMatch(
  cond: NormalizedNicoruCond,
  numericValue: number,
): boolean {
  switch (cond.op) {
    case "=":
      return numericValue === cond.value;
    case ">":
      return numericValue > cond.value;
    case "<":
      return numericValue < cond.value;
    case ">=":
      return numericValue >= cond.value;
    case "<=":
      return numericValue <= cond.value;
    case "range":
      return (
        cond.rangeEnd !== undefined &&
        numericValue >= cond.value &&
        numericValue <= cond.rangeEnd
      );
    default:
      return true;
  }
}

/**
 * コメントスレッド内の nicoru 分布を単回集計する。
 * スレッド内には0件もあり得るため、その際は min/max=0 で返す。
 */
export function computeThreadNicoruStats(
  comments: CF2Comment[],
): ThreadNicoruStats {
  const countsByValue = new Map<number, number>();

  let minNicoru = Number.POSITIVE_INFINITY;
  let maxNicoru = Number.NEGATIVE_INFINITY;

  for (const comment of comments) {
    const rawValue = comment.nicoruCount;
    const numericValue =
      typeof rawValue === "number"
        ? rawValue
        : Number.isFinite(Number(rawValue))
          ? Number(rawValue)
          : 0;

    countsByValue.set(numericValue, (countsByValue.get(numericValue) ?? 0) + 1);

    if (numericValue < minNicoru) {
      minNicoru = numericValue;
    }
    if (numericValue > maxNicoru) {
      maxNicoru = numericValue;
    }
  }

  if (countsByValue.size === 0) {
    minNicoru = 0;
    maxNicoru = 0;
  }

  const sortedValues = Array.from(countsByValue.keys()).sort((a, b) => a - b);
  const prefixCounts = new Array<number>(sortedValues.length + 1);
  prefixCounts[0] = 0;
  for (let i = 0; i < sortedValues.length; i += 1) {
    prefixCounts[i + 1] =
      prefixCounts[i] + (countsByValue.get(sortedValues[i]) ?? 0);
  }

  return {
    totalComments: comments.length,
    minNicoru,
    maxNicoru,
    countsByValue,
    sortedValues,
    prefixCounts,
  };
}
