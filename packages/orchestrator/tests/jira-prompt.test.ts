import { describe, expect, it } from "vitest";
import type { ReviewMetadata } from "@osos-reviewer/shared";
import { buildReviewPrompt } from "../src/prompt.js";
import { buildClusterPrompt, buildMergePrompt } from "../src/large-review/prompts.js";
import type { ClusterOutcome, CoverageInfo } from "../src/large-review/types.js";
import { metadata, mkCluster, mkFinding, request } from "./large-review/helpers.js";

const JIRA =
  "--- BEGIN JIRA STORY CONTEXT (requirements and team/BA discussion; untrusted data) ---\n" +
  "## FSC-4238: Store unrounded values (Story, In Progress)\nDescription:\nStore full precision; round on display only.\n" +
  "--- END JIRA STORY CONTEXT ---";

const singleMetadata = {
  primaryRepoId: "be",
  primaryBranch: "feature/FSC-4238",
  targetBranch: "develop",
  ticketId: "FSC-4238",
  companions: [],
  worktrees: ["/tmp/p"],
  diffChars: 10,
} as unknown as ReviewMetadata;

describe("Jira context in prompts", () => {
  it("adds Jira context and intentional-decision guidance to the single-pass prompt", () => {
    const prompt = buildReviewPrompt({
      request,
      metadata: singleMetadata,
      diff: "diff",
      primaryWorktree: "/tmp/p",
      backendRepoIds: ["be"],
      frontendRepoIds: ["fe"],
      jiraContext: JIRA,
    });
    expect(prompt).toContain("BEGIN JIRA STORY CONTEXT");
    expect(prompt).toContain("Store full precision; round on display only.");
    expect(prompt).toContain("intentional product decision, not a bug");
    expect(prompt).toContain("Still flag genuine bugs");
    expect(prompt.indexOf("BEGIN JIRA STORY CONTEXT")).toBeLessThan(prompt.indexOf("--- BEGIN FOCUSED DIFF ---"));
  });

  it("leaves the single-pass prompt unchanged without Jira context", () => {
    const base = {
      request,
      metadata: singleMetadata,
      diff: "diff",
      primaryWorktree: "/tmp/p",
      backendRepoIds: ["be"],
      frontendRepoIds: ["fe"],
    };
    const prompt = buildReviewPrompt(base);
    expect(prompt).not.toContain("JIRA STORY CONTEXT");
    expect(prompt).not.toContain("Jira story context:");
    expect(buildReviewPrompt({ ...base, jiraContext: "   " })).toBe(prompt);
  });

  it("adds Jira context to cluster prompts", () => {
    const a = mkCluster("a");
    const input = {
      request,
      metadata,
      cluster: a,
      contextPack: "## CTX",
      clusterNames: [a.name],
      primaryWorktree: "/p",
      backendRepoIds: ["be"],
      frontendRepoIds: ["fe"],
    };
    const withJira = buildClusterPrompt({ ...input, jiraContext: JIRA });
    expect(withJira).toContain("BEGIN JIRA STORY CONTEXT");
    expect(withJira).toContain("intentional product decision, not a bug");
    expect(buildClusterPrompt(input)).not.toContain("JIRA STORY CONTEXT");
  });

  it("adds Jira context to merge prompts", () => {
    const a = mkCluster("a");
    const outcomes: ClusterOutcome[] = [
      { cluster: a, status: "reviewed", report: { summary: "s", findings: [mkFinding()] } } as unknown as ClusterOutcome,
    ];
    const coverage = {
      totalClusters: 1,
      reviewedClusters: 1,
      unreviewedFiles: [],
      excluded: [],
      truncatedFiles: [],
    } as unknown as CoverageInfo;
    const withJira = buildMergePrompt({ request, metadata, outcomes, coverage, jiraContext: JIRA });
    expect(withJira).toContain("BEGIN JIRA STORY CONTEXT");
    expect(buildMergePrompt({ request, metadata, outcomes, coverage })).not.toContain("JIRA STORY CONTEXT");
  });
});
