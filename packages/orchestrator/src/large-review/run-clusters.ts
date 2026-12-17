import type { ReviewReport } from "@osos-reviewer/shared";
import { ClusterTimeoutError, type Cluster, type ClusterOutcome } from "./types.js";

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function reviewClusters(opts: {
  clusters: Cluster[];
  reviewOne: (c: Cluster) => Promise<ReviewReport>;
  concurrency: number;
  deadlineAt: number;
  now?: () => number;
  log?: (msg: string) => void;
}): Promise<ClusterOutcome[]> {
  const now = opts.now ?? Date.now;
  const outcomes: ClusterOutcome[] = new Array(opts.clusters.length);
  let next = 0;

  async function runOne(cluster: Cluster): Promise<ClusterOutcome> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && now() >= opts.deadlineAt) {
        opts.log?.(`cluster ${cluster.name} retry skipped: deadline reached`);
        break;
      }
      try {
        return { cluster, status: "reviewed", report: await opts.reviewOne(cluster) };
      } catch (e) {
        lastError = e;
        if (e instanceof ClusterTimeoutError) break;
        opts.log?.(`cluster ${cluster.name} attempt ${attempt + 1} failed: ${errMsg(e)}`);
      }
    }
    return { cluster, status: "failed", error: errMsg(lastError) };
  }

  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= opts.clusters.length) return;
      const cluster = opts.clusters[i];
      if (now() >= opts.deadlineAt) {
        opts.log?.(`cluster ${cluster.name} skipped: deadline reached`);
        outcomes[i] = { cluster, status: "skipped" };
        continue;
      }
      outcomes[i] = await runOne(cluster);
    }
  }

  const n = Math.max(1, Math.min(opts.concurrency, opts.clusters.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return outcomes;
}
