import { NO_FINDINGS_SUMMARY } from "@osos-reviewer/shared";
import { describe, expect, it, vi } from "vitest";
import { dedupeFindings, mergeReports } from "../../src/large-review/merge.js";
import type { ClusterOutcome, CoverageInfo } from "../../src/large-review/types.js";
import { metadata, mkCluster, mkFinding, request } from "./helpers.js";

describe("dedupeFindings", () => {
  it("collapses duplicates keeping higher severity then confirmed", () => {
    const out = dedupeFindings([
      mkFinding({ filePath: "a.ts", lineStart: 1, title: "Null  Deref", severity: "low" }),
      mkFinding({ filePath: "a.ts", lineStart: 1, title: "null deref", severity: "high" }),
      mkFinding({ filePath: "b.ts", lineStart: 1, title: "t", confidence: "potential" }),
      mkFinding({ filePath: "b.ts", lineStart: 1, title: "T", confidence: "confirmed" }),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0].severity).toBe("high");
    expect(out[1].confidence).toBe("confirmed");
  });
  it("dedupes findings without filePath on category+title", () => {
    const out = dedupeFindings([
      mkFinding({ title: "Same" }),
      mkFinding({ title: " same ", lineStart: 9 }),
      mkFinding({ title: "same", category: "integration" }),
    ]);
    expect(out).toHaveLength(2);
  });
});

const covFull: CoverageInfo = { totalClusters: 2, reviewedClusters: 2, unreviewedFiles: [], excluded: [], truncatedFiles: [] };
const reviewed = (id: string, findings = [mkFinding({ title: `F${id}` })]): ClusterOutcome => ({
  cluster: mkCluster(id),
  status: "reviewed",
  report: { summary: `sum${id}`, findings },
});

describe("mergeReports", () => {
  it("keeps cluster findings, adds merge findings, appends coverage", async () => {
    const runMerge = vi.fn(async () => ({ summary: "merged", findings: [mkFinding({ title: "New" })] }));
    const cov = { ...covFull, unreviewedFiles: ["u.ts"] };
    const r = await mergeReports({ outcomes: [reviewed("a"), reviewed("b")], coverage: cov, runMerge, request, metadata });
    expect(r.findings.map((f) => f.title)).toEqual(["Fa", "Fb", "New"]);
    expect(r.summary.startsWith("merged")).toBe(true);
    expect(r.summary).toContain("u.ts");
  });
  it("falls back to a plain summary when merge rejects", async () => {
    const runMerge = vi.fn(async () => {
      throw new Error("x");
    });
    const r = await mergeReports({ outcomes: [reviewed("a"), reviewed("b")], coverage: covFull, runMerge, request, metadata });
    expect(r.summary).toBe("2 clusters reviewed, 2 findings.");
    expect(r.findings).toHaveLength(2);
  });
  it("logs the merge failure message when a log is given", async () => {
    const runMerge = vi.fn(async () => {
      throw new Error("merge exploded");
    });
    const log = vi.fn();
    await mergeReports({ outcomes: [reviewed("a"), reviewed("b")], coverage: covFull, runMerge, request, metadata, log });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("merge exploded"));
  });
  it("throws when nothing was reviewed", async () => {
    const outcomes: ClusterOutcome[] = [
      { cluster: mkCluster("a"), status: "failed", error: "e" },
      { cluster: mkCluster("b"), status: "skipped" },
    ];
    await expect(
      mergeReports({ outcomes, coverage: covFull, runMerge: vi.fn(), request, metadata }),
    ).rejects.toThrow();
  });
  it("skips merge for a single reviewed cluster", async () => {
    const runMerge = vi.fn();
    const r = await mergeReports({ outcomes: [reviewed("a")], coverage: covFull, runMerge, request, metadata });
    expect(runMerge).not.toHaveBeenCalled();
    expect(r.summary).toBe("suma");
  });
  it("skips merge when all reviewed clusters have zero findings", async () => {
    const runMerge = vi.fn();
    const r = await mergeReports({
      outcomes: [reviewed("a", []), reviewed("b", [])],
      coverage: covFull,
      runMerge,
      request,
      metadata,
    });
    expect(runMerge).not.toHaveBeenCalled();
    expect(r.summary).toBe(NO_FINDINGS_SUMMARY);
    expect(r.findings).toEqual([]);
  });
});
