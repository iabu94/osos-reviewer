import { describe, expect, it } from "vitest";
import { reviewClusters } from "../../src/large-review/run-clusters.js";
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

  it("does not retry a ClusterTimeoutError", async () => {
    let n = 0;
    const out = await reviewClusters({
      clusters: [mkCluster("a")],
      concurrency: 1,
      deadlineAt: Infinity,
      reviewOne: async () => {
        n++;
        throw new ClusterTimeoutError("slow");
      },
    });
    expect(n).toBe(1);
    expect(out[0].status).toBe("failed");
    expect(out[0].error).toBe("slow");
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
