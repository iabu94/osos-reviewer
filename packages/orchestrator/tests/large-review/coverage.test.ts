import { describe, expect, it } from "vitest";
import { computeCoverage, formatCoverage } from "../../src/large-review/coverage.js";
import type { ClusterOutcome } from "../../src/large-review/types.js";
import { mkCluster } from "./helpers.js";

const rep = { summary: "s", findings: [] };

describe("computeCoverage", () => {
  it("counts and collects unreviewed and truncated files", () => {
    const trunc = mkCluster("a", ["a.ts"]);
    trunc.files[0].truncated = true;
    const outcomes: ClusterOutcome[] = [
      { cluster: trunc, status: "reviewed", report: rep },
      { cluster: mkCluster("b", ["b1.ts", "b2.ts"]), status: "failed", error: "x" },
      { cluster: mkCluster("c", ["c.ts"]), status: "skipped" },
    ];
    const c = computeCoverage({ outcomes, excluded: [{ path: "p.lock", reason: "lockfile" }] });
    expect(c).toEqual({
      totalClusters: 3,
      reviewedClusters: 1,
      unreviewedFiles: ["b1.ts", "b2.ts", "c.ts"],
      excluded: [{ path: "p.lock", reason: "lockfile" }],
      truncatedFiles: ["a.ts"],
    });
  });
});

describe("formatCoverage", () => {
  const base = { totalClusters: 1, reviewedClusters: 1, unreviewedFiles: [], excluded: [], truncatedFiles: [] };
  it("is empty when everything reviewed", () => {
    expect(formatCoverage(base)).toBe("");
  });
  it("groups excluded by reason and caps at 10", () => {
    const excluded = Array.from({ length: 13 }, (_, i) => ({ path: `f${i}.lock`, reason: "lockfile" }));
    const s = formatCoverage({ ...base, excluded: [...excluded, { path: "m.min.js", reason: "minified" }] });
    expect(s).toContain("lockfile");
    expect(s).toContain("f9.lock");
    expect(s).not.toContain("f10.lock");
    expect(s).toContain("and 3 more");
    expect(s).toContain("m.min.js");
  });
  it("mentions unreviewed and truncated files", () => {
    const s = formatCoverage({ ...base, totalClusters: 2, unreviewedFiles: ["u.ts"], truncatedFiles: ["t.ts"] });
    expect(s).toContain("1 of 2");
    expect(s).toContain("u.ts");
    expect(s).toContain("t.ts");
  });
});
