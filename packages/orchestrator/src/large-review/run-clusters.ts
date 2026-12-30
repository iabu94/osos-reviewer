import type { ReviewReport } from "@osos-reviewer/shared";
import { ClusterTimeoutError, type Cluster, type ClusterOutcome } from "./types.js";

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Review clusters with bounded concurrency until the overall deadline.
 *
 * - A plain error is retried once (if the deadline has not passed).
 * - A timeout (ClusterTimeoutError) is retried once when at least `timeoutRetryMinMs`
 *   remain before the deadline: split into smaller clusters by `splitCluster` when it
 *   returns two or more parts (run one after another in the same slot, no further timeout
 *   retry), otherwise the same cluster is run again.
 *
 * Outcomes keep input order; a split cluster is replaced by the outcomes of its parts.
 */
export async function reviewClusters(opts: {
  clusters: Cluster[];
  reviewOne: (c: Cluster) => Promise<ReviewReport>;
  concurrency: number;
  deadlineAt: number;
  now?: () => number;
  log?: (msg: string) => void;
  /** Smaller clusters to retry a timed-out cluster with; null/one part retries it whole. */
  splitCluster?: (c: Cluster) => Cluster[] | null;
  /** Minimum time left before the deadline to start a timeout retry (typically the per-call timeout). */
  timeoutRetryMinMs?: number;
}): Promise<ClusterOutcome[]> {
  const now = opts.now ?? Date.now;
  const minLeft = opts.timeoutRetryMinMs ?? 0;
  const outcomes: ClusterOutcome[][] = new Array(opts.clusters.length);
  let next = 0;

  const timeLeftForRetry = (): boolean => now() < opts.deadlineAt && opts.deadlineAt - now() >= minLeft;

  async function runParts(parts: Cluster[]): Promise<ClusterOutcome[]> {
    const out: ClusterOutcome[] = [];
    for (const part of parts) {
      if (!timeLeftForRetry()) {
        opts.log?.(`cluster ${part.name} skipped: not enough time left before the deadline`);
        out.push({ cluster: part, status: "skipped" });
        continue;
      }
      out.push(...(await runOne(part, false)));
    }
    return out;
  }

  async function runOne(cluster: Cluster, allowTimeoutRetry: boolean): Promise<ClusterOutcome[]> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && now() >= opts.deadlineAt) {
        opts.log?.(`cluster ${cluster.name} retry skipped: deadline reached`);
        break;
      }
      try {
        return [{ cluster, status: "reviewed", report: await opts.reviewOne(cluster) }];
      } catch (e) {
        lastError = e;
        if (!(e instanceof ClusterTimeoutError)) {
          opts.log?.(`cluster ${cluster.name} attempt ${attempt + 1} failed: ${errMsg(e)}`);
          continue;
        }
        opts.log?.(`cluster ${cluster.name} attempt ${attempt + 1} timed out: ${errMsg(e)}`);
        // A timeout is retried once, and only as the cluster's first retry.
        if (!allowTimeoutRetry || attempt > 0) break;
        if (!timeLeftForRetry()) {
          opts.log?.(`cluster ${cluster.name} timeout retry skipped: not enough time left before the deadline`);
          break;
        }
        const parts = opts.splitCluster?.(cluster) ?? null;
        if (parts && parts.length > 1) {
          opts.log?.(
            `cluster ${cluster.name} retrying after timeout as ${parts.length} smaller clusters (${parts
              .map((p) => `${p.files.length} files`)
              .join(", ")})`,
          );
          return runParts(parts);
        }
        opts.log?.(`cluster ${cluster.name} retrying once after timeout`);
      }
    }
    return [{ cluster, status: "failed", error: errMsg(lastError) }];
  }

  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= opts.clusters.length) return;
      const cluster = opts.clusters[i];
      if (now() >= opts.deadlineAt) {
        opts.log?.(`cluster ${cluster.name} skipped: deadline reached`);
        outcomes[i] = [{ cluster, status: "skipped" }];
        continue;
      }
      outcomes[i] = await runOne(cluster, true);
    }
  }

  const n = Math.max(1, Math.min(opts.concurrency, opts.clusters.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return outcomes.flat();
}

/**
 * Split a cluster into two halves of roughly equal diff size, keeping file order.
 * Returns null for a single-file cluster.
 */
export function splitClusterInHalves(cluster: Cluster): Cluster[] | null {
  if (cluster.files.length < 2) return null;
  const total = cluster.files.reduce((n, f) => n + f.chars, 0);
  let acc = 0;
  let cut = 1;
  for (let i = 0; i < cluster.files.length - 1; i++) {
    acc += cluster.files[i].chars;
    cut = i + 1;
    if (acc >= total / 2) break;
  }
  const parts = [cluster.files.slice(0, cut), cluster.files.slice(cut)];
  return parts.map((files, i) => ({
    id: `${cluster.id}.${i + 1}`,
    name: `${cluster.name} (retry ${i + 1}/2)`,
    files,
    linkedFiles: cluster.linkedFiles,
  }));
}
