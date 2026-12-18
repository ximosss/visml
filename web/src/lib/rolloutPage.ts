export interface RolloutPageTarget {
  identity: string;
  offset: number;
  revision: number | string;
  searchPending: boolean;
  noRuns: boolean;
}

export interface LoadedRolloutPage<T> {
  identity: string;
  revision: number | string;
  result: T;
}

/** A page change can retain the total, but never the previous page's rows.
 * Live refreshes keep the current page readable. A pinned page belongs to
 * its cursor snapshot and is independent of subsequent live revisions.
 */
export function resolveRolloutPage<T extends { offset: number; total: number }>(
  target: RolloutPageTarget,
  loaded: LoadedRolloutPage<T> | null,
) {
  const sameQuery = !target.noRuns && !target.searchPending && loaded?.identity === target.identity;
  const result = sameQuery && loaded.result.offset === target.offset ? loaded.result : null;
  return {
    result,
    total: target.noRuns ? 0 : sameQuery ? loaded.result.total : null,
    isStale: !target.noRuns && !result,
    isCurrent: !!result && (target.offset > 0 || loaded?.revision === target.revision),
  };
}
