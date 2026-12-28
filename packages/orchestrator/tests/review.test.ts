import { describe, it, expect, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFixtureRepo } from "../../git-manager/tests/fixture-repo.js";
import { loadConfig, NO_FINDINGS_SUMMARY, type AppConfig } from "@osos-reviewer/shared";
import { runReview, parsePrUrl } from "../src/review.js";
import type { ReviewDeps } from "../src/review.js";

function fixturePath(name: string): string {
  return fileURLToPath(
    new URL(`../fixtures/claude/${name}`, import.meta.url),
  );
}

async function makeFakeClaude(scriptBody: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rev-claude-"));
  const path = join(dir, "claude");
  await writeFile(path, `#!/bin/sh\n${scriptBody}\n`);
  await chmod(path, 0o755);
  return path;
}

async function makeFakeClaudeFixture(fixtureName: string): Promise<string> {
  const fp = fixturePath(fixtureName);
  return makeFakeClaude(`cat '${fp}'`);
}

describe("parsePrUrl", () => {
  it("parses GitHub PR URLs", () => {
    expect(
      parsePrUrl("https://github.com/acme/backend/pull/42"),
    ).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "backend",
      number: 42,
    });
  });
});

describe("runReview", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setupPair(opts: { withApp?: boolean } = {}): Promise<{
    be: { repoPath: string };
    fe: { repoPath: string };
    app?: { repoPath: string };
    config: AppConfig;
    worktreeRoot: string;
  }> {
    const be = await createFixtureRepo();
    const fe = await createFixtureRepo();
    cleanups.push(be.cleanup, fe.cleanup);
    const app = opts.withApp ? await createFixtureRepo() : undefined;
    if (app) cleanups.push(app.cleanup);
    const worktreeRoot = await mkdtemp(join(tmpdir(), "orch-wt-"));
    cleanups.push(async () =>
      rm(worktreeRoot, { recursive: true, force: true }),
    );

    const config = loadConfig({
      DATABASE_URL: "postgres://review:review@localhost:5433/review",
      WORKTREE_ROOT: worktreeRoot,
      CLAUDE_CLI_PATH: "claude",
      EMBEDDING_PROVIDER: "fake",
      REPOS_JSON: JSON.stringify([
        {
          id: "be",
          role: "backend",
          localPath: be.repoPath,
          defaultBaseBranch: "develop",
          githubRepo: "acme/backend",
        },
        {
          id: "fe",
          role: "frontend",
          localPath: fe.repoPath,
          defaultBaseBranch: "develop",
          githubRepo: "acme/frontend",
        },
        ...(app
          ? [
              {
                id: "app",
                role: "frontend",
                localPath: app.repoPath,
                defaultBaseBranch: "develop",
                githubRepo: "acme/app",
              },
            ]
          : []),
      ]),
    });

    // A primary branch without a ticket id, carrying the same change as feature/ABC-123.
    const { execa } = await import("execa");
    await execa("git", ["push", "origin", "feature/ABC-123:refs/heads/chore/cleanup"], {
      cwd: be.repoPath,
    });

    return { be, fe, app, config, worktreeRoot };
  }

  function baseDeps(
    config: AppConfig,
    claudePath: string,
    headRef: string,
  ): ReviewDeps {
    return {
      config,
      requireDb: false,
      claudeCliPath: claudePath,
      mcpServerCommand: "echo",
      mcpServerArgs: ["mcp"],
      getPrBranches: async () => ({
        primaryBranch: headRef,
        targetBranch: "develop",
        headRef,
      }),
      listRemoteBranches: async (repoPath) => {
        const { execa } = await import("execa");
        const { stdout } = await execa("git", ["branch", "-r"], {
          cwd: repoPath,
        });
        return stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
      },
    };
  }

  it("completes happy path and cleans worktrees", async () => {
    const { config, worktreeRoot } = await setupPair();
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/1",
        reviewId: "rev-happy",
      },
      baseDeps(config, claude, "feature/ABC-123"),
    );

    expect(result.status).toBe("completed");
    expect(result.report?.findings).toEqual([]);
    expect(result.metadata?.ticketId).toBe("ABC-123");
    expect(result.metadata?.companions.map((c) => c.repoId)).toEqual(["fe"]);
    expect(result.metadata?.companions[0]?.branch).toBeTruthy();
    expect(result.metadata?.diffChars).toBeGreaterThan(0);

    await expect(
      access(join(worktreeRoot, "rev-happy")),
    ).rejects.toThrow();
  });

  it("emits progress logs for each review stage", async () => {
    const { config } = await setupPair();
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/1",
        reviewId: "rev-progress-logs",
      },
      { ...baseDeps(config, claude, "feature/ABC-123"), logger },
    );
    expect(result.status).toBe("completed");
    const stageCalls = logger.info.mock.calls.filter((c) =>
      String(c[0]).startsWith("review stage:"),
    );
    const infos = stageCalls.map((c) => c[0] as string);
    expect(infos).toEqual(
      expect.arrayContaining([
        "review stage: claim worktree",
        "review stage: resolve PR branches",
        "review stage: resolve companion branch",
        "review stage: create primary worktree",
        "review stage: create companion worktree",
        "review stage: compute focused diff",
        "review stage: run Claude review",
        "review stage: parse Claude output",
        "review stage: cleanup",
      ]),
    );
    for (const call of stageCalls) {
      expect(call[1]).toBeUndefined();
      expect(call[2]).toEqual({ base: false });
    }
  });

  it("completes without a ticket id and falls back for the companion", async () => {
    const { config, worktreeRoot } = await setupPair();
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/2",
        reviewId: "rev-noticket",
      },
      // "develop" exists on origin; target branch is also "develop".
      baseDeps(config, claude, "chore/cleanup"),
    );

    expect(result.status).toBe("completed");
    expect(result.metadata?.ticketId).toBeNull();
    expect(result.metadata?.companions).toEqual([
      expect.objectContaining({
        repoId: "fe",
        branch: "origin/develop",
        usedFallback: true,
        reason: "same_base_branch",
      }),
    ]);
    await expect(
      access(join(worktreeRoot, "rev-noticket")),
    ).rejects.toThrow();
  });

  it("fails on Claude timeout and still cleans worktrees", async () => {
    const { config, worktreeRoot } = await setupPair();
    const claude = await makeFakeClaude(`sleep 2\necho ok`);
    const deps = baseDeps(config, claude, "feature/ABC-123");
    deps.config = { ...config, reviewTimeoutMs: 50 };

    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/3",
        reviewId: "rev-timeout",
      },
      deps,
    );

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("claude_timeout");
    await expect(
      access(join(worktreeRoot, "rev-timeout")),
    ).rejects.toThrow();
  });

  it("rejects unsafe reviewId before creating worktrees", async () => {
    const { config, worktreeRoot } = await setupPair();
    const claude = await makeFakeClaude(`echo ok`);
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/4",
        reviewId: "..",
      },
      baseDeps(config, claude, "feature/ABC-123"),
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("invalid_review_id");
    await expect(access(join(worktreeRoot, ".."))).resolves.toBeUndefined();
  });

  it("creates missing WORKTREE_ROOT instead of reporting review_id_in_use", async () => {
    const { be, fe } = await setupPair();
    const missingRoot = join(tmpdir(), `orch-missing-${Date.now()}`);
    cleanups.push(async () => rm(missingRoot, { recursive: true, force: true }));
    const config = loadConfig({
      DATABASE_URL: "postgres://review:review@localhost:5433/review",
      WORKTREE_ROOT: missingRoot,
      CLAUDE_CLI_PATH: "claude",
      EMBEDDING_PROVIDER: "fake",
      REPOS_JSON: JSON.stringify([
        {
          id: "be",
          role: "backend",
          localPath: be.repoPath,
          defaultBaseBranch: "develop",
          githubRepo: "acme/backend",
        },
        {
          id: "fe",
          role: "frontend",
          localPath: fe.repoPath,
          defaultBaseBranch: "develop",
          githubRepo: "acme/frontend",
        },
      ]),
    });
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/12",
        reviewId: "rev-missing-root",
      },
      baseDeps(config, claude, "feature/ABC-123"),
    );
    expect(result.error?.code).not.toBe("review_id_in_use");
    expect(result.status).toBe("completed");
  });

  it("returns review_id_in_use only when the review directory already exists", async () => {
    const { config, worktreeRoot } = await setupPair();
    await mkdir(join(worktreeRoot, "rev-exists"), { recursive: false });
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/13",
        reviewId: "rev-exists",
      },
      baseDeps(config, claude, "feature/ABC-123"),
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("review_id_in_use");
  });

  it("records companion fallback when no ticket branch exists", async () => {
    const { config } = await setupPair();
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const deps = baseDeps(config, claude, "feature/ABC-123");
    deps.listRemoteBranches = async () => ["origin/develop"];
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/5",
        reviewId: "rev-fallback",
      },
      deps,
    );
    expect(result.status).toBe("completed");
    expect(result.metadata?.companions).toEqual([
      expect.objectContaining({
        repoId: "fe",
        usedFallback: true,
        // The primary PR targets "develop", which exists in the companion.
        reason: "same_base_branch",
        branch: "origin/develop",
      }),
    ]);
  });

  function mockPoolDeps() {
    const pool = { end: vi.fn(async () => undefined) };
    const indexPrDelta = vi.fn(async () => ({
      filesConsidered: 1,
      filesParsed: 1,
      filesDeleted: 0,
      symbolsUpserted: 2,
      filesFailed: 0,
    }));
    const cleanupPrIndex = vi.fn(async () => ({ symbolsDeleted: 2 }));
    return {
      pool,
      indexPrDelta,
      cleanupPrIndex,
      dbPoolFactory: () => pool as never,
      dbHealth: async () => ({ ok: true as const, vector: true }),
    };
  }

  it("runs PR delta indexing and cleans up PR index", async () => {
    const { config } = await setupPair();
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const mocks = mockPoolDeps();
    const request = {
      prUrl: "https://github.com/acme/backend/pull/6",
      reviewId: "rev-index",
    };
    const result = await runReview(request, {
      ...baseDeps(config, claude, "feature/ABC-123"),
      requireDb: true,
      ...mocks,
    });

    expect(result.status).toBe("completed");
    expect(mocks.indexPrDelta).toHaveBeenCalledTimes(2);
    const calls = mocks.indexPrDelta.mock.calls.map(
      (c) => c[0] as Record<string, unknown>,
    );
    expect(calls.map((c) => c.repoId).sort()).toEqual(["be", "fe"]);
    for (const c of calls) {
      expect(c.reviewId).toBe(request.reviewId);
      expect(c.rootDir).toBe(c.worktreePath);
    }
    expect(mocks.cleanupPrIndex).toHaveBeenCalledWith(
      mocks.pool,
      request.reviewId,
    );
    expect(mocks.pool.end).toHaveBeenCalled();
  });

  it("cleans up PR index when Claude fails", async () => {
    const { config } = await setupPair();
    const claude = await makeFakeClaude(`exit 1`);
    const mocks = mockPoolDeps();
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/7",
        reviewId: "rev-claude-fail",
      },
      {
        ...baseDeps(config, claude, "feature/ABC-123"),
        requireDb: true,
        ...mocks,
      },
    );
    expect(result.error?.code).toBe("claude_failed");
    expect(mocks.cleanupPrIndex).toHaveBeenCalledWith(
      mocks.pool,
      "rev-claude-fail",
    );
  });

  it("fails with index_failed and still cleans up", async () => {
    const { config, worktreeRoot } = await setupPair();
    const claude = await makeFakeClaude(`echo ok`);
    const mocks = mockPoolDeps();
    mocks.indexPrDelta.mockRejectedValueOnce(new Error("boom"));
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/8",
        reviewId: "rev-index-fail",
      },
      {
        ...baseDeps(config, claude, "feature/ABC-123"),
        requireDb: true,
        ...mocks,
      },
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("index_failed");
    expect(mocks.cleanupPrIndex).toHaveBeenCalledWith(
      mocks.pool,
      "rev-index-fail",
    );
    await expect(
      access(join(worktreeRoot, "rev-index-fail")),
    ).rejects.toThrow();
  });

  it("completed review attaches structured report from Claude stdout", async () => {
    const { config } = await setupPair();
    const claude = await makeFakeClaudeFixture("success-finding.json");
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/9",
        reviewId: "rev-report",
      },
      baseDeps(config, claude, "feature/ABC-123"),
    );
    expect(result.status).toBe("completed");
    expect(result.report?.findings[0]?.category).toBe("integration");
    expect(result.diagnostics?.inputTokens).toBe(100);
  });

  it("missing structured_output fails with invalid_review_output", async () => {
    const { config } = await setupPair();
    const claude = await makeFakeClaudeFixture("missing-structured-output.json");
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/10",
        reviewId: "rev-missing-structured",
      },
      baseDeps(config, claude, "feature/ABC-123"),
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("invalid_review_output");
  });

  /** Adds a commit with `files` to feature/ABC-123 and pushes it. */
  async function addToFeature(repoPath: string, files: Record<string, string>) {
    const { execa } = await import("execa");
    const git = (args: string[]) => execa("git", args, { cwd: repoPath });
    await git(["checkout", "feature/ABC-123"]);
    for (const [name, content] of Object.entries(files)) {
      await mkdir(join(repoPath, name, ".."), { recursive: true });
      await writeFile(join(repoPath, name), content);
    }
    await git(["add", "-A"]);
    await git(["commit", "-m", "more"]);
    await git(["push", "origin", "feature/ABC-123"]);
    await git(["checkout", "develop"]);
  }

  function fakeRunClaude(fixture: string) {
    const stdout = readFileSync(fixturePath(fixture), "utf8");
    return vi.fn(async (_opts: { prompt: string }) => ({
      exitCode: 0,
      stdout,
      stderr: "",
      timedOut: false,
    }));
  }

  it("small PR makes one Claude call with the noise-filtered diff", async () => {
    const { be, config } = await setupPair();
    await addToFeature(be.repoPath, { "package-lock.json": '{"lockfileVersion":3}\n' });
    const runClaude = fakeRunClaude("success-no-findings.json");
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/20", reviewId: "rev-small" },
      { ...baseDeps(config, "claude", "feature/ABC-123"), runClaude },
    );
    expect(result.status).toBe("completed");
    expect(runClaude).toHaveBeenCalledTimes(1);
    const prompt = runClaude.mock.calls[0]![0].prompt;
    expect(prompt).toContain("+world");
    expect(prompt).not.toContain("lockfileVersion");
    expect(result.metadata?.largeReview).toBeUndefined();
    expect(result.report?.summary).toContain("Coverage:");
    expect(result.report?.summary).toContain("package-lock.json");
  });

  it("all-noise PR completes without calling Claude", async () => {
    const { config } = await setupPair();
    const runClaude = fakeRunClaude("success-no-findings.json");
    const be = config.repos.find((r) => r.id === "be")!;
    // Rewrite the feature branch so its only change is a lockfile.
    const { execa } = await import("execa");
    const git = (args: string[]) => execa("git", args, { cwd: be.localPath });
    await git(["checkout", "feature/ABC-123"]);
    await git(["reset", "--hard", "develop"]);
    await writeFile(join(be.localPath, "yarn.lock"), "# lock\n");
    await git(["add", "yarn.lock"]);
    await git(["commit", "-m", "lockfile only"]);
    await git(["push", "-f", "origin", "feature/ABC-123"]);
    await git(["checkout", "develop"]);
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/23", reviewId: "rev-noise" },
      { ...baseDeps(config, "claude", "feature/ABC-123"), runClaude },
    );
    expect(runClaude).not.toHaveBeenCalled();
    expect(result.status).toBe("completed");
    expect(result.report?.findings).toEqual([]);
    expect(result.report?.summary.startsWith(NO_FINDINGS_SUMMARY)).toBe(true);
    expect(result.report?.summary).toContain("yarn.lock");
  });

  it("over-threshold PR without a DB pool falls back to the single call", async () => {
    const { be, config } = await setupPair();
    await addToFeature(be.repoPath, { "src/a/one.ts": "export const a = 1;\n", "src/b/two.ts": "export const b = 2;\n" });
    const runClaude = fakeRunClaude("success-no-findings.json");
    const deps = { ...baseDeps(config, "claude", "feature/ABC-123"), runClaude };
    deps.config = { ...config, largeReview: { ...config.largeReview, singlePassMaxFiles: 1 } };
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/21", reviewId: "rev-large-nodb" },
      deps,
    );
    expect(result.status).toBe("completed");
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(runClaude.mock.calls[0]![0].prompt).not.toContain("BEGIN PRE-SUPPLIED CONTEXT");
    expect(result.metadata?.largeReview).toBeUndefined();
  });

  it("over-threshold PR with a DB pool takes the clustered path", async () => {
    const { be, config } = await setupPair();
    await addToFeature(be.repoPath, {
      "src/a/one.ts": "export const a = 1;\n",
      "src/a/two.ts": "export const b = 2;\n",
      "package-lock.json": "{}\n",
    });
    const runClaude = fakeRunClaude("success-finding.json");
    const mocks = mockPoolDeps();
    const pool = Object.assign(mocks.pool, { query: vi.fn(async () => ({ rows: [] })) });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deps: ReviewDeps = {
      ...baseDeps(config, "claude", "feature/ABC-123"),
      requireDb: true,
      ...mocks,
      dbPoolFactory: () => pool as never,
      runClaude,
      logger,
    };
    deps.config = { ...config, largeReview: { ...config.largeReview, singlePassMaxFiles: 1 } };
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/22", reviewId: "rev-large-db" },
      deps,
    );
    expect(result.status).toBe("completed");
    // Two clusters (src/a and misc for hello.txt) plus one merge call.
    const prompts = runClaude.mock.calls.map((c) => c[0].prompt);
    expect(prompts).toHaveLength(3);
    const clusterPrompts = prompts.filter((p) => p.includes("BEGIN PRE-SUPPLIED CONTEXT"));
    expect(clusterPrompts).toHaveLength(2);
    // The excluded lockfile is named only in the manifest (it is part of the PR), never in the cluster diff.
    for (const p of clusterPrompts) {
      expect(p).toContain("lockfile (1): package-lock.json");
      const diffPart = p.slice(p.indexOf("--- BEGIN FOCUSED DIFF ---"));
      expect(diffPart).not.toContain("package-lock.json");
    }
    expect(result.claudeStdout).toBeUndefined();
    expect(result.report?.findings).toHaveLength(1);
    expect(result.report?.findings[0]?.category).toBe("integration");
    expect(result.metadata?.largeReview).toEqual({
      clusters: 2,
      reviewedClusters: 2,
      excludedFiles: 1,
      unreviewedFiles: 0,
    });
    expect(result.diagnostics?.inputTokens).toBe(300);
    const infos = logger.info.mock.calls.map((c) => String(c[0]));
    expect(infos.some((m) => m.startsWith("large-review: tokens in=300"))).toBe(true);
    expect(mocks.cleanupPrIndex).toHaveBeenCalled();
  });

  it("backend PR checks out every frontend with a ticket branch", async () => {
    const { config, worktreeRoot } = await setupPair({ withApp: true });
    const runClaude = fakeRunClaude("success-no-findings.json");
    const mocks = mockPoolDeps();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/30", reviewId: "rev-both" },
      { ...baseDeps(config, "claude", "feature/ABC-123"), requireDb: true, ...mocks, runClaude },
    );
    expect(result.status).toBe("completed");
    const companions = result.metadata!.companions;
    expect(companions.map((c) => c.repoId)).toEqual(["fe", "app"]);
    const indexed = mocks.indexPrDelta.mock.calls.map(
      (c) => (c as unknown as [{ repoId: string }])[0].repoId,
    );
    expect(indexed.sort()).toEqual(["app", "be", "fe"]);
    const opts = runClaude.mock.calls[0]![0] as unknown as { addDirs: string[] };
    expect(opts.addDirs).toHaveLength(2);
    expect(opts.addDirs).toEqual(companions.map((c) => c.worktreePath));
    await expect(access(join(worktreeRoot, "rev-both"))).rejects.toThrow();
  });

  it("frontend PR checks out only the backend", async () => {
    const { config } = await setupPair({ withApp: true });
    const runClaude = fakeRunClaude("success-no-findings.json");
    const result = await runReview(
      { prUrl: "https://github.com/acme/app/pull/1", reviewId: "rev-app-pr" },
      { ...baseDeps(config, "claude", "feature/ABC-123"), runClaude },
    );
    expect(result.status).toBe("completed");
    expect(result.metadata?.primaryRepoId).toBe("app");
    expect(result.metadata?.companions.map((c) => c.repoId)).toEqual(["be"]);
  });

  it("finds a ticket branch pushed since the last fetch", async () => {
    const { app, config } = await setupPair({ withApp: true });
    const { execa } = await import("execa");
    await execa("git", ["update-ref", "-d", "refs/remotes/origin/feature/ABC-123"], {
      cwd: app!.repoPath,
    });
    const runClaude = fakeRunClaude("success-no-findings.json");
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/31", reviewId: "rev-late-push" },
      { ...baseDeps(config, "claude", "feature/ABC-123"), runClaude },
    );
    expect(result.metadata?.companions.map((c) => c.repoId)).toEqual(["fe", "app"]);
  });

  it("fails when a companion repo cannot be fetched", async () => {
    const { app, config, worktreeRoot } = await setupPair({ withApp: true });
    const { execa } = await import("execa");
    await execa("git", ["remote", "set-url", "origin", join(app!.repoPath, "missing.git")], {
      cwd: app!.repoPath,
    });
    const runClaude = fakeRunClaude("success-no-findings.json");
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/32", reviewId: "rev-fetch-fail" },
      { ...baseDeps(config, "claude", "feature/ABC-123"), runClaude },
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("review_error");
    expect(runClaude).not.toHaveBeenCalled();
    await expect(access(join(worktreeRoot, "rev-fetch-fail"))).rejects.toThrow();
  });

  it("empty findings completes with NO_FINDINGS_SUMMARY", async () => {
    const { config } = await setupPair();
    const claude = await makeFakeClaudeFixture("success-no-findings.json");
    const result = await runReview(
      {
        prUrl: "https://github.com/acme/backend/pull/11",
        reviewId: "rev-no-findings",
      },
      baseDeps(config, claude, "feature/ABC-123"),
    );
    expect(result.status).toBe("completed");
    expect(result.report?.findings).toEqual([]);
    expect(result.report?.summary).toBe(NO_FINDINGS_SUMMARY);
  });

  describe("companion PR resolution", () => {
    type Pull = {
      number: number;
      title: string;
      state: string;
      mergedAt: string | null;
      updatedAt: string;
      headRef: string;
      baseRef: string;
    };
    const pr = (p: Partial<Pull>): Pull => ({
      number: 50,
      title: "",
      state: "open",
      mergedAt: null,
      updatedAt: "2026-12-20T00:00:00Z",
      headRef: "feature/x",
      baseRef: "develop",
      ...p,
    });

    /** Pushes `branch` (from develop) to the fixture's bare origin and fetches it. */
    async function pushBranch(repoPath: string, branch: string) {
      const { execa } = await import("execa");
      await execa("git", ["push", "origin", `develop:refs/heads/${branch}`], {
        cwd: repoPath,
      });
      await execa("git", ["fetch", "origin"], { cwd: repoPath });
    }

    function depsWith(
      config: AppConfig,
      runClaude: ReturnType<typeof fakeRunClaude>,
      prBranches: { headRef: string; targetBranch?: string; title?: string },
      pulls?: Pull[] | Error,
    ): ReviewDeps {
      const deps = baseDeps(config, "claude", prBranches.headRef);
      deps.getPrBranches = async () => ({
        primaryBranch: prBranches.headRef,
        targetBranch: prBranches.targetBranch ?? "develop",
        headRef: prBranches.headRef,
        title: prBranches.title,
      });
      deps.runClaude = runClaude as unknown as ReviewDeps["runClaude"];
      if (pulls !== undefined) {
        deps.listCompanionPulls = vi.fn(async () => {
          if (pulls instanceof Error) throw pulls;
          return pulls;
        });
      }
      return deps;
    }

    it("uses an open companion PR head branch", async () => {
      const { fe, config } = await setupPair();
      await pushBranch(fe.repoPath, "fe-holidays-ui");
      const runClaude = fakeRunClaude("success-no-findings.json");
      const deps = depsWith(
        config,
        runClaude,
        { headRef: "feature/ABC-123" },
        [pr({ title: "[ABC-123] holidays UI", headRef: "fe-holidays-ui" })],
      );
      const result = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/41", reviewId: "rev-open-pr" },
        deps,
      );
      expect(result.status).toBe("completed");
      expect(deps.listCompanionPulls).toHaveBeenCalledWith("acme/frontend");
      expect(result.metadata?.companions).toEqual([
        expect.objectContaining({
          repoId: "fe",
          branch: "origin/fe-holidays-ui",
          usedFallback: false,
          reason: "companion_pr_open",
        }),
      ]);
    });

    it("uses a merged companion PR base branch when no ticket branch exists", async () => {
      const { fe, config } = await setupPair();
      await pushBranch(fe.repoPath, "feature/fleet/version/0.14.0");
      const { execa } = await import("execa");
      // Remove the ticket branch from origin so runReview's fetch prunes it.
      await execa("git", ["push", "origin", "--delete", "feature/ABC-123"], {
        cwd: fe.repoPath,
      });
      const runClaude = fakeRunClaude("success-no-findings.json");
      const result = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/42", reviewId: "rev-merged-pr" },
        depsWith(config, runClaude, { headRef: "feature/ABC-123" }, [
          pr({
            title: "ABC-123 ui",
            state: "closed",
            mergedAt: "2026-12-21T00:00:00Z",
            headRef: "deleted-fe-branch",
            baseRef: "feature/fleet/version/0.14.0",
          }),
        ]),
      );
      expect(result.status).toBe("completed");
      expect(result.metadata?.companions[0]).toMatchObject({
        branch: "origin/feature/fleet/version/0.14.0",
        reason: "companion_pr_merged_base",
      });
    });

    it("falls back to git branch resolution when the companion PR lookup fails", async () => {
      const { config } = await setupPair();
      const runClaude = fakeRunClaude("success-no-findings.json");
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const result = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/43", reviewId: "rev-pr-fail" },
        {
          ...depsWith(
            config,
            runClaude,
            { headRef: "feature/ABC-123" },
            new Error("GitHub companion pull request list failed with status 403"),
          ),
          logger,
        },
      );
      expect(result.status).toBe("completed");
      expect(result.metadata?.companions[0]).toMatchObject({
        branch: "origin/feature/ABC-123",
        reason: "ticket_match",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        "companion PR lookup failed; falling back to git branch resolution",
        expect.objectContaining({ repoId: "fe" }),
      );
    });

    it("does not query companion PRs when no ticket id is found", async () => {
      const { config } = await setupPair();
      const runClaude = fakeRunClaude("success-no-findings.json");
      const deps = depsWith(config, runClaude, { headRef: "chore/cleanup", title: "chore" }, []);
      const result = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/44", reviewId: "rev-no-ticket-q" },
        deps,
      );
      expect(result.status).toBe("completed");
      expect(deps.listCompanionPulls).not.toHaveBeenCalled();
      expect(result.metadata?.ticketId).toBeNull();
    });

    it("uses the same base branch, then the companion default base branch", async () => {
      const { be, fe, config } = await setupPair();
      // The primary needs its target branch to compute the focused diff.
      await pushBranch(be.repoPath, "feature/fleet/version/0.14.0");
      await pushBranch(fe.repoPath, "feature/fleet/version/0.14.0");
      await pushBranch(fe.repoPath, "version/0.14.0");
      const runClaude = fakeRunClaude("success-no-findings.json");
      const same = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/45", reviewId: "rev-same-base" },
        depsWith(
          config,
          runClaude,
          {
            headRef: "chore/cleanup",
            targetBranch: "feature/fleet/version/0.14.0",
          },
          [],
        ),
      );
      expect(same.status).toBe("completed");
      expect(same.metadata?.companions[0]).toMatchObject({
        branch: "origin/feature/fleet/version/0.14.0",
        usedFallback: true,
        reason: "same_base_branch",
      });

      await pushBranch(be.repoPath, "feature/other");
      // Drop the companion's ticket branch so no ticket-specific match exists.
      const { execa } = await import("execa");
      await execa("git", ["push", "origin", "--delete", "feature/ABC-123"], {
        cwd: fe.repoPath,
      });

      const feConfig: AppConfig = {
        ...config,
        companionFallbackBranch: "origin/develop",
        repos: config.repos.map((r) =>
          r.id === "fe" ? { ...r, defaultBaseBranch: "version/0.14.0" } : r,
        ),
      };
      const dflt = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/46", reviewId: "rev-default-base" },
        depsWith(
          feConfig,
          runClaude,
          { headRef: "feature/ABC-123", targetBranch: "feature/other" },
          [],
        ),
      );
      expect(dflt.status).toBe("completed");
      expect(dflt.metadata?.companions[0]).toMatchObject({
        branch: "origin/version/0.14.0",
        usedFallback: true,
        reason: "no_ticket_branch",
      });
    });

    it("tells the review prompt when no ticket id was found", async () => {
      const { config } = await setupPair();
      const runClaude = fakeRunClaude("success-no-findings.json");
      const result = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/47", reviewId: "rev-prompt-noticket" },
        depsWith(config, runClaude, { headRef: "chore/cleanup", title: "chore: cleanup" }),
      );
      expect(result.status).toBe("completed");
      const prompt = runClaude.mock.calls[0]![0].prompt;
      expect(prompt).toContain("Ticket: none (no ticket id found in PR title or branch)");
      expect(prompt).toContain("reason=same_base_branch");
    });

    it("takes the ticket from the title even when the branch names another", async () => {
      const { fe, config } = await setupPair();
      await pushBranch(fe.repoPath, "feature/XYZ-777-ui");
      const runClaude = fakeRunClaude("success-no-findings.json");
      const result = await runReview(
        { prUrl: "https://github.com/acme/backend/pull/48", reviewId: "rev-title-wins" },
        depsWith(
          config,
          runClaude,
          { headRef: "feature/ABC-123", title: "[XYZ-777] paired change" },
          [],
        ),
      );
      expect(result.status).toBe("completed");
      expect(result.metadata?.ticketId).toBe("XYZ-777");
      expect(result.metadata?.companions[0]).toMatchObject({
        branch: "origin/feature/XYZ-777-ui",
        reason: "ticket_match",
      });
    });
  });
});
