import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NO_FINDINGS_SUMMARY, type AppConfig } from "@osos-reviewer/shared";
import type { EmbeddingProvider } from "@osos-reviewer/knowledge";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { reviewLarge, shouldUseLargeReview } from "../../src/large-review/index.js";
import type { FileDiff, TriageResult } from "../../src/large-review/types.js";
import { metadata, request } from "./helpers.js";

const successFinding = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../fixtures/claude/success-finding.json", import.meta.url)), "utf8"),
) as Record<string, unknown>;

const cfg = { singlePassMaxChars: 100, singlePassMaxFiles: 3, clusterMaxChars: 40000, clusterConcurrency: 2, totalTimeoutMs: 900000, maxClusters: 20 };

function file(path: string, chars = 50): FileDiff {
  const diff = `diff --git a/${path} b/${path}\n+${"x".repeat(Math.max(0, chars - 30))}`;
  return { path, diff, chars, kind: "other", status: "modified" };
}

describe("shouldUseLargeReview", () => {
  it("is false at exactly the thresholds", () => {
    const t: TriageResult = { reviewable: [file("a.ts", 40), file("b.ts", 30), file("c.ts", 30)], excluded: [] };
    expect(shouldUseLargeReview(t, cfg)).toBe(false);
  });
  it("is true one char over", () => {
    const t: TriageResult = { reviewable: [file("a.ts", 41), file("b.ts", 30), file("c.ts", 30)], excluded: [] };
    expect(shouldUseLargeReview(t, cfg)).toBe(true);
  });
  it("is true one file over", () => {
    const t: TriageResult = { reviewable: [1, 2, 3, 4].map((i) => file(`f${i}.ts`, 1)), excluded: [] };
    expect(shouldUseLargeReview(t, cfg)).toBe(true);
  });
});

/** 30 files across three feature dirs -> three clusters. */
function triage30(): TriageResult {
  const reviewable: FileDiff[] = [];
  for (const dir of ["a", "b", "c"]) {
    for (let i = 0; i < 10; i++) reviewable.push(file(`src/${dir}/f${i}.ts`, 200));
  }
  return { reviewable, excluded: [{ path: "package-lock.json", reason: "lockfile" }] };
}

function mkConfig(over: Partial<AppConfig["largeReview"]> = {}): AppConfig {
  return {
    reviewTimeoutMs: 1000,
    repos: [
      { id: "p", role: "backend" },
      { id: "c", role: "frontend" },
    ],
    largeReview: { ...cfg, singlePassMaxChars: 30000, singlePassMaxFiles: 25, ...over },
  } as unknown as AppConfig;
}

type ClaudeResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
const ok = (stdout: unknown): ClaudeResult => ({ exitCode: 0, stdout: JSON.stringify(stdout), stderr: "", timedOut: false });

function clusterOf(prompt: string): string | null {
  return /^Cluster: (.+)$/m.exec(prompt)?.[1] ?? null;
}

function envelopeFor(name: string): unknown {
  const so = successFinding.structured_output as { summary: string; findings: Array<Record<string, unknown>> };
  return {
    ...successFinding,
    structured_output: {
      summary: `sum ${name}`,
      findings: [{ ...so.findings[0], title: `Finding ${name}`, filePath: `${name}/f0.ts` }],
    },
  };
}

const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
const contextDeps = {
  traceIntegration: async () => [],
  traceImpact: async () => [],
  findSimilar: async () => [],
  retrieveStandards: async () => [],
};

function baseInput(runClaude: (o: { prompt: string }) => Promise<ClaudeResult>, triage = triage30(), config = mkConfig()) {
  const logs: string[] = [];
  return {
    logs,
    input: {
      request,
      metadata,
      config,
      triage,
      pool,
      embedder: {} as EmbeddingProvider,
      primaryWorktree: "/wt/p",
      claude: { claudeCliPath: "claude", mcpServerCommand: "echo", mcpServerArgs: [], timeoutMs: 1000 },
      runClaude: runClaude as never,
      contextDeps,
      log: (m: string) => logs.push(m),
    },
  };
}

describe("reviewLarge", () => {
  it("runs one call per cluster plus one merge call", async () => {
    const runClaude = vi.fn(async ({ prompt }: { prompt: string }) => {
      const name = clusterOf(prompt);
      if (name) return ok(envelopeFor(name));
      return ok({ ...successFinding, structured_output: { summary: "merged summary", findings: [] } });
    });
    const { input, logs } = baseInput(runClaude);
    const r = await reviewLarge(input);
    expect(r.status).toBe("completed");
    if (r.status !== "completed") return;
    expect(runClaude).toHaveBeenCalledTimes(4);
    expect(r.coverage.totalClusters).toBe(3);
    expect(r.coverage.reviewedClusters).toBe(r.coverage.totalClusters);
    const titles = r.report.findings.map((f) => f.title).sort();
    expect(titles).toEqual(["Finding src/a", "Finding src/b", "Finding src/c"]);
    expect(r.report.summary.startsWith("merged summary")).toBe(true);
    expect(logs).toContain("large-review: merge");
    expect(logs.some((l) => /^large-review: cluster \d\/3 done/.test(l))).toBe(true);
  });

  it("loads the PR graph for the primary and every companion", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const runClaude = vi.fn(async () => ok(successFinding));
    const { input } = baseInput(runClaude);
    await reviewLarge({
      ...input,
      pool: { query } as unknown as Pool,
      metadata: {
        ...metadata,
        companions: [...metadata.companions, { ...metadata.companions[0]!, repoId: "app" }],
      },
    });
    expect(query.mock.calls[0]).toEqual([expect.any(String), ["r1", ["p", "c", "app"]]]);
  });

  it("completes with coverage when one cluster returns invalid output twice", async () => {
    const runClaude = vi.fn(async ({ prompt }: { prompt: string }) => {
      const name = clusterOf(prompt);
      if (name === "src/b") return ok({ type: "result", subtype: "success" });
      if (name) return ok(envelopeFor(name));
      return ok({ ...successFinding, structured_output: { summary: "merged", findings: [] } });
    });
    const { input } = baseInput(runClaude);
    const r = await reviewLarge(input);
    expect(r.status).toBe("completed");
    if (r.status !== "completed") return;
    expect(runClaude.mock.calls.filter((c) => clusterOf(c[0].prompt) === "src/b")).toHaveLength(2);
    expect(r.coverage.reviewedClusters).toBe(2);
    expect(r.coverage.unreviewedFiles).toEqual(Array.from({ length: 10 }, (_, i) => `src/b/f${i}.ts`));
    expect(r.report.summary).toContain("Reviewed 2 of 3 clusters");
  });

  it("fails with claude_timeout when every cluster times out", async () => {
    const runClaude = vi.fn(async () => ({ exitCode: 124, stdout: "", stderr: "", timedOut: true }));
    const { input } = baseInput(runClaude);
    const r = await reviewLarge(input);
    expect(r).toMatchObject({ status: "failed", error: { code: "claude_timeout" } });
    expect(runClaude).toHaveBeenCalledTimes(3);
  });

  it("fails with claude_failed when every cluster exits non-zero", async () => {
    const runClaude = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "boom", timedOut: false }));
    const { input } = baseInput(runClaude);
    const r = await reviewLarge(input);
    expect(r).toMatchObject({ status: "failed", error: { code: "claude_failed" } });
    expect(runClaude).toHaveBeenCalledTimes(6);
  });

  it("skips clusters once the total deadline passes and still completes", async () => {
    const runClaude = vi.fn(async ({ prompt }: { prompt: string }) => {
      await new Promise((res) => setTimeout(res, 60));
      return ok(envelopeFor(clusterOf(prompt) ?? "merge"));
    });
    const { input } = baseInput(runClaude, triage30(), mkConfig({ totalTimeoutMs: 20, clusterConcurrency: 1 }));
    const r = await reviewLarge(input);
    expect(r.status).toBe("completed");
    if (r.status !== "completed") return;
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(r.coverage.reviewedClusters).toBe(1);
    expect(r.coverage.unreviewedFiles).toHaveLength(20);
    expect(r.report.summary).toContain("Reviewed 1 of 3 clusters");
  });

  it("returns NO_FINDINGS_SUMMARY plus coverage without calling Claude when nothing is reviewable", async () => {
    const runClaude = vi.fn();
    const triage: TriageResult = { reviewable: [], excluded: [{ path: "package-lock.json", reason: "lockfile" }] };
    const { input } = baseInput(runClaude, triage);
    const r = await reviewLarge(input);
    expect(runClaude).not.toHaveBeenCalled();
    expect(r.status).toBe("completed");
    if (r.status !== "completed") return;
    expect(r.report.findings).toEqual([]);
    expect(r.report.summary).toBe(`${NO_FINDINGS_SUMMARY}\n\nCoverage:\n- Excluded (lockfile): package-lock.json.`);
  });

  it("sums diagnostics across calls and logs one total line", async () => {
    const usage = [
      { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, cost: 0.01 },
      { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 7, cache_creation_input_tokens: 2, cost: 0.02 },
    ];
    let n = 0;
    const runClaude = vi.fn(async () => {
      const u = usage[n++];
      return ok({
        type: "result",
        subtype: "success",
        is_error: false,
        total_cost_usd: u.cost,
        usage: {
          input_tokens: u.input_tokens,
          output_tokens: u.output_tokens,
          cache_read_input_tokens: u.cache_read_input_tokens,
          cache_creation_input_tokens: u.cache_creation_input_tokens,
        },
        structured_output: { summary: "s", findings: [] },
      });
    });
    const triage: TriageResult = {
      reviewable: [...[0, 1].map((i) => file(`src/a/f${i}.ts`)), ...[0, 1].map((i) => file(`src/b/f${i}.ts`))],
      excluded: [],
    };
    const { input, logs } = baseInput(runClaude, triage);
    const r = await reviewLarge(input);
    expect(runClaude).toHaveBeenCalledTimes(2);
    expect(r.status).toBe("completed");
    expect(r.diagnostics).toEqual({
      inputTokens: 300,
      outputTokens: 30,
      cacheReadTokens: 12,
      cacheCreationTokens: 3,
      totalCostUsd: expect.closeTo(0.03, 10),
    });
    const lines = logs.filter((l) => l.startsWith("large-review: tokens"));
    expect(lines).toEqual(["large-review: tokens in=300 out=30 cost=0.0300 cacheRead=12 cacheCreate=3"]);
  });
});

describe("reviewLarge cluster cap", () => {
  it("fails before any Claude call when the cluster count exceeds maxClusters", async () => {
    const runClaude = vi.fn(async () => ok(successFinding));
    const { input, logs } = baseInput(runClaude, triage30(), mkConfig({ maxClusters: 2 }));
    const r = await reviewLarge(input);
    expect(runClaude).not.toHaveBeenCalled();
    expect(r.status).toBe("failed");
    if (r.status !== "failed") return;
    expect(r.error.code).toBe("large_review_cluster_limit");
    expect(r.error.message).toContain("split into 3 clusters");
    expect(r.error.message).toContain("LARGE_REVIEW_MAX_CLUSTERS limit of 2");
    expect(r.coverage?.totalClusters).toBe(3);
    expect(r.coverage?.reviewedClusters).toBe(0);
    expect(r.coverage?.unreviewedFiles).toHaveLength(30);
    expect(logs.some((l) => l.includes("Clustered review skipped"))).toBe(true);
  });

  it("reviews normally when the cluster count equals maxClusters", async () => {
    const runClaude = vi.fn(async ({ prompt }: { prompt: string }) => {
      const name = clusterOf(prompt);
      if (name) return ok(envelopeFor(name));
      return ok({ ...successFinding, structured_output: { summary: "merged", findings: [] } });
    });
    const { input } = baseInput(runClaude, triage30(), mkConfig({ maxClusters: 3 }));
    const r = await reviewLarge(input);
    expect(r.status).toBe("completed");
    expect(runClaude).toHaveBeenCalledTimes(4);
  });

  it("passes the excluded-file manifest into cluster prompts", async () => {
    const prompts: string[] = [];
    const runClaude = vi.fn(async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      const name = clusterOf(prompt);
      if (name) return ok(envelopeFor(name));
      return ok({ ...successFinding, structured_output: { summary: "merged", findings: [] } });
    });
    const triage = { ...triage30(), excluded: [{ path: "src/Migrations/20261228_X.cs", reason: "database migration" }] };
    const { input } = baseInput(runClaude, triage);
    await reviewLarge(input);
    const clusterPrompts = prompts.filter((p) => clusterOf(p) !== null);
    expect(clusterPrompts.length).toBe(3);
    for (const p of clusterPrompts) expect(p).toContain("database migration (1): src/Migrations/20261228_X.cs");
  });
});
