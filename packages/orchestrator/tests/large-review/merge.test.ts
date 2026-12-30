import { NO_FINDINGS_SUMMARY } from "@osos-reviewer/shared";
import { describe, expect, it, vi } from "vitest";
import {
  applyDuplicateGroups,
  combineDuplicates,
  dedupeFindings,
  mergeReports,
  titleSimilarity,
} from "../../src/large-review/merge.js";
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

describe("dedupeFindings: near duplicates", () => {
  it("collapses the same issue reported a few lines apart in one file with similar titles", () => {
    const out = dedupeFindings([
      mkFinding({ filePath: "a.ts", lineStart: 85, title: "Every input change rebuilds all row FormControls", severity: "low" }),
      mkFinding({ filePath: "a.ts", lineStart: 87, title: "Input changes rebuild every row FormControl", severity: "medium" }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe("medium");
    expect(out[0].lineStart).toBe(87);
  });
  it("keeps distinct issues at the same line when titles differ", () => {
    const out = dedupeFindings([
      mkFinding({ filePath: "a.ts", lineStart: 85, title: "Milestone and Deliverables are single-select" }),
      mkFinding({ filePath: "a.ts", lineStart: 85, title: "Every input change rebuilds all row FormControls" }),
    ]);
    expect(out).toHaveLength(2);
  });
  it("keeps the same generic title far apart in one file, and in two files, as separate findings", () => {
    const out = dedupeFindings([
      mkFinding({ filePath: "a.ts", lineStart: 10, title: "Missing null check" }),
      mkFinding({ filePath: "a.ts", lineStart: 200, title: "Missing null check" }),
      mkFinding({ filePath: "b.ts", lineStart: 10, title: "Missing null check" }),
    ]);
    expect(out).toHaveLength(3);
  });
});

describe("titleSimilarity", () => {
  it("ignores case, stop words and simple suffixes", () => {
    expect(titleSimilarity("Rebuilds the controls", "rebuild control")).toBe(1);
    expect(titleSimilarity("Null deref", "Date parsed as UTC")).toBe(0);
  });
});

describe("combineDuplicates", () => {
  it("keeps the highest severity, prefers a location inside the PR diff, and names the other locations", () => {
    const backend = mkFinding({
      repo: "be",
      filePath: "src/Service.cs",
      lineStart: 202,
      title: "Duplicate-link check ignores the tab",
      severity: "medium",
      confidence: "confirmed",
    });
    const frontend = mkFinding({
      filePath: "libs/linked-documents.component.ts",
      lineStart: 113,
      title: "Backend duplicate-link check ignores the tab category",
      severity: "low",
    });
    const merged = combineDuplicates([frontend, backend], new Set(["libs/linked-documents.component.ts"]));
    expect(merged.severity).toBe("medium");
    expect(merged.title).toBe("Duplicate-link check ignores the tab");
    expect(merged.confidence).toBe("confirmed");
    expect(merged.filePath).toBe("libs/linked-documents.component.ts");
    expect(merged.lineStart).toBe(113);
    expect(merged.repo).toBeUndefined();
    expect(merged.evidence).toContain("Also reported at: be:src/Service.cs:202");
  });
});

describe("applyDuplicateGroups", () => {
  const f = [
    mkFinding({ filePath: "Service.cs", lineStart: 202, title: "Duplicate-link check ignores the tab", severity: "medium" }),
    mkFinding({ filePath: "Other.cs", lineStart: 5, title: "Unrelated", severity: "low" }),
    mkFinding({ filePath: "Validator.cs", lineStart: 41, title: "Duplicate-link check blocks both tabs", severity: "high" }),
  ];
  it("collapses each valid group into one finding at its first member's position", () => {
    const r = applyDuplicateGroups(f, [["F1", "F3"]]);
    expect(r.collapsed).toBe(1);
    expect(r.findings.map((x) => x.title)).toEqual(["Duplicate-link check blocks both tabs", "Unrelated"]);
    expect(r.findings[0].severity).toBe("high");
  });
  it("ignores unknown ids, one-member groups, reused ids and malformed input", () => {
    expect(applyDuplicateGroups(f, [["F1", "F9"]]).findings).toHaveLength(3);
    expect(applyDuplicateGroups(f, [["F2"]]).findings).toHaveLength(3);
    expect(applyDuplicateGroups(f, "nope").findings).toHaveLength(3);
    const r = applyDuplicateGroups(f, [["f1", "F2"], ["F1", "F3"]]);
    expect(r.collapsed).toBe(1);
    expect(r.findings).toHaveLength(2);
  });
});

describe("mergeReports duplicate handling", () => {
  it("applies the merge call's duplicateGroups across clusters (one root cause, one finding)", async () => {
    const a: ClusterOutcome = {
      cluster: mkCluster("a", ["Service.cs"]),
      status: "reviewed",
      report: { summary: "a", findings: [mkFinding({ filePath: "Service.cs", lineStart: 202, title: "Duplicate-link check ignores the tab", severity: "medium" })] },
    };
    const b: ClusterOutcome = {
      cluster: mkCluster("b", ["Validator.cs"]),
      status: "reviewed",
      report: { summary: "b", findings: [mkFinding({ filePath: "Validator.cs", lineStart: 41, title: "Duplicate-link check blocks linking in both tabs", severity: "medium" })] },
    };
    const prompts: string[] = [];
    const runMerge = vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      return { summary: "merged", findings: [], duplicateGroups: [["F1", "F2"]] };
    });
    const log = vi.fn();
    const r = await mergeReports({ outcomes: [a, b], coverage: covFull, runMerge, request, metadata, log });
    expect(prompts[0]).toContain('"id":"F1"');
    expect(prompts[0]).toContain('"id":"F2"');
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].evidence).toContain("Also reported at: Validator.cs:41");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("collapsed 1 duplicate"));
  });
  it("does not add a merge-call finding that duplicates an existing one", async () => {
    const runMerge = vi.fn(async () => ({ summary: "m", findings: [mkFinding({ title: "fa" })] }));
    const r = await mergeReports({ outcomes: [reviewed("a"), reviewed("b")], coverage: covFull, runMerge, request, metadata });
    expect(r.findings.map((x) => x.title)).toEqual(["Fa", "Fb"]);
  });
  it("collapses exact duplicates across clusters even when the merge call fails", async () => {
    const dup = mkFinding({ filePath: "x.ts", lineStart: 3, title: "Same bug" });
    const runMerge = vi.fn(async () => {
      throw new Error("x");
    });
    const r = await mergeReports({
      outcomes: [reviewed("a", [dup]), reviewed("b", [{ ...dup, severity: "high" }])],
      coverage: covFull,
      runMerge,
      request,
      metadata,
    });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].severity).toBe("high");
  });
});
