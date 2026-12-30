import { describe, expect, it } from "vitest";
import { reviewClusters, splitClusterInHalves } from "../../src/large-review/run-clusters.js";
import { ClusterTimeoutError } from "../../src/large-review/types.js";
import { mkCluster } from "./helpers.js";

const report = { summary: "s", findings: [] };
const tick = () => new Promise((r) => setTimeout(r, 1));

describe("reviewClusters", () => {
  it("limits concurrency and keeps input order", async () => {
    const clusters = ["1", "2", "3", "4", "5"].map((i) => mkCluster(i));
    let inflight = 0;
    let max = 0;
    const out = await reviewClusters({
      clusters,
      concurrency: 2,
      deadlineAt: Infinity,
      reviewOne: async () => {
        inflight++;
        max = Math.max(max, inflight);
        await tick();
        inflight--;
        return report;
      },
    });
    expect(max).toBe(2);
    expect(out.map((o) => o.cluster.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect(out.every((o) => o.status === "reviewed")).toBe(true);
  });

  it("retries once on a plain error", async () => {
    let n = 0;
    const out = await reviewClusters({
      clusters: [mkCluster("a")],
      concurrency: 1,
      deadlineAt: Infinity,
      reviewOne: async () => {
        if (n++ === 0) throw new Error("boom");
        return report;
      },
    });
    expect(n).toBe(2);
    expect(out[0].status).toBe("reviewed");
  });

  it("retries a ClusterTimeoutError once (whole cluster when it cannot be split) and logs it", async () => {
    let n = 0;
    const logs: string[] = [];
    const out = await reviewClusters({
      clusters: [mkCluster("a")],
      concurrency: 1,
      deadlineAt: Infinity,
      log: (m) => logs.push(m),
      reviewOne: async () => {
        n++;
        throw new ClusterTimeoutError("slow");
      },
    });
    expect(n).toBe(2);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ status: "failed", error: "slow" });
    expect(logs).toContain("cluster cluster-a attempt 1 timed out: slow");
    expect(logs).toContain("cluster cluster-a retrying once after timeout");
  });

  it("recovers when the whole-cluster timeout retry succeeds", async () => {
    let n = 0;
    const out = await reviewClusters({
      clusters: [mkCluster("a")],
      concurrency: 1,
      deadlineAt: Infinity,
      reviewOne: async () => {
        if (n++ === 0) throw new ClusterTimeoutError("slow");
        return report;
      },
    });
    expect(out[0].status).toBe("reviewed");
  });

  it("retries a timed-out cluster as halves, in place, without retrying the halves on timeout", async () => {
    const calls: string[] = [];
    const out = await reviewClusters({
      clusters: [mkCluster("a", ["a1.ts", "a2.ts", "a3.ts"]), mkCluster("b")],
      concurrency: 1,
      deadlineAt: Infinity,
      splitCluster: splitClusterInHalves,
      reviewOne: async (c) => {
        calls.push(c.id);
        if (c.id === "a" || c.id === "a.2") throw new ClusterTimeoutError("slow");
        return report;
      },
    });
    expect(calls).toEqual(["a", "a.1", "a.2", "b"]);
    expect(out.map((o) => [o.cluster.id, o.status])).toEqual([
      ["a.1", "reviewed"],
      ["a.2", "failed"],
      ["b", "reviewed"],
    ]);
    expect(out[0].cluster.files.map((f) => f.path)).toEqual(["a1.ts", "a2.ts"]);
  });

  it("skips the timeout retry when less than timeoutRetryMinMs is left", async () => {
    let t = 0;
    let n = 0;
    const logs: string[] = [];
    const out = await reviewClusters({
      clusters: [mkCluster("a", ["a1.ts", "a2.ts"])],
      concurrency: 1,
      deadlineAt: 1000,
      now: () => t,
      timeoutRetryMinMs: 500,
      splitCluster: splitClusterInHalves,
      log: (m) => logs.push(m),
      reviewOne: async () => {
        n++;
        t = 600;
        throw new ClusterTimeoutError("slow");
      },
    });
    expect(n).toBe(1);
    expect(out[0].status).toBe("failed");
    expect(logs.some((l) => l.includes("timeout retry skipped"))).toBe(true);
  });

  it("marks a second half skipped when time runs out after the first half", async () => {
    let t = 0;
    const out = await reviewClusters({
      clusters: [mkCluster("a", ["a1.ts", "a2.ts"])],
      concurrency: 1,
      deadlineAt: 1000,
      now: () => t,
      timeoutRetryMinMs: 300,
      splitCluster: splitClusterInHalves,
      reviewOne: async (c) => {
        if (c.id === "a") {
          t = 100;
          throw new ClusterTimeoutError("slow");
        }
        t = 800;
        return report;
      },
    });
    expect(out.map((o) => [o.cluster.id, o.status])).toEqual([
      ["a.1", "reviewed"],
      ["a.2", "skipped"],
    ]);
  });

  it("fails after two rejections with the message", async () => {
    let n = 0;
    const out = await reviewClusters({
      clusters: [mkCluster("a")],
      concurrency: 1,
      deadlineAt: Infinity,
      reviewOne: async () => {
        n++;
        throw new Error(`bad${n}`);
      },
    });
    expect(out[0]).toMatchObject({ status: "failed", error: "bad2" });
  });

  it("skips unstarted clusters past the deadline; in-flight finish", async () => {
    let t = 0;
    const out = await reviewClusters({
      clusters: [mkCluster("a"), mkCluster("b"), mkCluster("c")],
      concurrency: 1,
      deadlineAt: 100,
      now: () => t,
      reviewOne: async () => {
        t = 150;
        return report;
      },
    });
    expect(out.map((o) => o.status)).toEqual(["reviewed", "skipped", "skipped"]);
  });

  it("splitClusterInHalves balances by diff size and keeps file order", () => {
    const c = mkCluster("x", ["a.ts", "b.ts", "c.ts"]);
    c.files[0].chars = 100;
    const parts = splitClusterInHalves(c)!;
    expect(parts.map((p) => p.files.map((f) => f.path))).toEqual([["a.ts"], ["b.ts", "c.ts"]]);
    expect(parts.map((p) => p.name)).toEqual(["cluster-x (retry 1/2)", "cluster-x (retry 2/2)"]);
    expect(splitClusterInHalves(mkCluster("y"))).toBeNull();
  });

  it("does not start a retry attempt past the deadline", async () => {
    let t = 0;
    let n = 0;
    const out = await reviewClusters({
      clusters: [mkCluster("a")],
      concurrency: 1,
      deadlineAt: 100,
      now: () => t,
      reviewOne: async () => {
        n++;
        t = 150;
        throw new Error("boom");
      },
    });
    expect(n).toBe(1);
    expect(out[0]).toMatchObject({ status: "failed", error: "boom" });
  });
});
