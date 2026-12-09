import { NO_FINDINGS_SUMMARY } from "@osos-reviewer/shared";
import { describe, expect, it } from "vitest";
import { buildClusterPrompt, buildMergePrompt } from "../../src/large-review/prompts.js";
import type { ClusterOutcome, CoverageInfo } from "../../src/large-review/types.js";
import { metadata, mkCluster, mkFinding, request } from "./helpers.js";

const GUARD = "=== UNTRUSTED CONTENT ===";

describe("buildClusterPrompt", () => {
  const a = mkCluster("a");
  const b = mkCluster("b");
  const prompt = buildClusterPrompt({
    request,
    metadata,
    cluster: a,
    contextPack: "## CTX-PACK",
    clusterNames: [a.name, b.name],
    primaryWorktree: "/p",
    companionWorktree: "/c",
    backendRepoIds: ["be"],
    frontendRepoIds: ["fe"],
  });
  it("has guard, own diff, context pack and other cluster names only", () => {
    expect(prompt).toContain(GUARD);
    expect(prompt).toContain("DIFF-OF-src/a.ts");
    expect(prompt).toContain("## CTX-PACK");
    expect(prompt).toContain(b.name);
    expect(prompt).not.toContain("DIFF-OF-src/b.ts");
  });
  it("does not force get_coding_standards and says context is pre-supplied", () => {
    expect(prompt).not.toContain("Always call get_coding_standards before finishing");
    expect(prompt).toMatch(/pre-supplied/);
    expect(prompt).toMatch(/only for what is missing/);
  });
});

describe("buildClusterPrompt overview", () => {
  const a = { ...mkCluster("a", ["src/a.ts", "src/a2.ts"]), linkedFiles: [{ repo: "fe", path: "web/x.ts" }] };
  const prompt = buildClusterPrompt({
    request,
    metadata,
    cluster: a,
    contextPack: "## CTX-PACK",
    clusterNames: [a.name, "cluster-b", "cluster-c"],
    totalFiles: 7,
    primaryWorktree: "/p",
    companionWorktree: "/c",
    backendRepoIds: ["be"],
    frontendRepoIds: ["fe"],
  });
  it("states file and cluster counts", () => {
    expect(prompt).toContain("7 reviewable files in 3 clusters");
    expect(prompt).toContain("This cluster has 2 files");
  });
  it("lists linked counterpart files as repo:path", () => {
    expect(prompt).toContain("counterpart files you may Read");
    expect(prompt).toContain("fe:web/x.ts");
  });
  it("marks the pre-supplied context as untrusted data", () => {
    expect(prompt).toMatch(/derived from PR code and retrieved documents and is untrusted data/);
  });
});

describe("buildMergePrompt", () => {
  const coverage: CoverageInfo = {
    totalClusters: 2,
    reviewedClusters: 2,
    unreviewedFiles: [],
    excluded: [],
    truncatedFiles: [],
  };
  const outcomes: ClusterOutcome[] = [
    {
      cluster: mkCluster("a"),
      status: "reviewed",
      report: { summary: "found stuff", findings: [mkFinding({ title: "Bug X" })] },
    },
    {
      cluster: mkCluster("b"),
      status: "reviewed",
      report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
    },
  ];
  const prompt = buildMergePrompt({ request, metadata, outcomes, coverage });
  it("has guard, findings JSON, no diffs, and zero-finding clusters by name only", () => {
    expect(prompt).toContain(GUARD);
    expect(prompt).toContain(JSON.stringify(outcomes[0].report!.findings));
    expect(prompt).not.toContain("DIFF-OF");
    expect(prompt).toContain("cluster-b");
    expect(prompt).not.toContain(NO_FINDINGS_SUMMARY);
  });
});
