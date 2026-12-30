import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { createFixtureRepo } from "../../git-manager/tests/fixture-repo.js";
import { loadConfig, type AppConfig } from "@osos-reviewer/shared";
import { runReview, type ReviewDeps } from "../src/review.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(env: Record<string, string> = {}): Promise<{ config: AppConfig; bePath: string }> {
  const be = await createFixtureRepo();
  const fe = await createFixtureRepo();
  cleanups.push(be.cleanup, fe.cleanup);
  const worktreeRoot = await mkdtemp(join(tmpdir(), "orch-wt-"));
  cleanups.push(() => rm(worktreeRoot, { recursive: true, force: true }));
  const config = loadConfig({
    DATABASE_URL: "postgres://review:review@localhost:5433/review",
    WORKTREE_ROOT: worktreeRoot,
    CLAUDE_CLI_PATH: "claude",
    EMBEDDING_PROVIDER: "fake",
    REPOS_JSON: JSON.stringify([
      { id: "be", role: "backend", localPath: be.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/backend" },
      { id: "fe", role: "frontend", localPath: fe.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/frontend" },
    ]),
    ...env,
  });
  return { config, bePath: be.repoPath };
}

const git = (cwd: string, args: string[]) => execa("git", args, { cwd });

/** Pushes a second base branch whose tip already contains the feature change. */
async function pushFeatureBase(repoPath: string): Promise<void> {
  await git(repoPath, ["push", "origin", "feature/ABC-123:refs/heads/feature/base"]);
  await git(repoPath, ["fetch", "origin"]);
}

/** Rewrites feature/ABC-123 so it changes exactly `files` on top of develop. */
async function rewriteFeature(repoPath: string, files: Record<string, string>): Promise<void> {
  await git(repoPath, ["checkout", "feature/ABC-123"]);
  await git(repoPath, ["reset", "--hard", "develop"]);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(repoPath, name, ".."), { recursive: true });
    await writeFile(join(repoPath, name), content);
  }
  await git(repoPath, ["add", "-A"]);
  await git(repoPath, ["commit", "-m", "rewrite"]);
  await git(repoPath, ["push", "-f", "origin", "feature/ABC-123"]);
  await git(repoPath, ["checkout", "develop"]);
}

function fakeRunClaude() {
  const stdout = readFileSync(
    fileURLToPath(new URL("../fixtures/claude/success-no-findings.json", import.meta.url)),
    "utf8",
  );
  return vi.fn(async (_opts: { prompt: string }) => ({ exitCode: 0, stdout, stderr: "", timedOut: false }));
}

function deps(config: AppConfig, base: { current: string }, extra: Partial<ReviewDeps> = {}): ReviewDeps {
  return {
    config,
    requireDb: false,
    claudeCliPath: "claude",
    mcpServerCommand: "echo",
    mcpServerArgs: [],
    getPrBranches: async () => ({
      primaryBranch: "feature/ABC-123",
      targetBranch: base.current,
      headRef: "feature/ABC-123",
    }),
    listRemoteBranches: async (repoPath) => {
      const { stdout } = await git(repoPath, ["branch", "-r"]);
      return stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    },
    ...extra,
  };
}

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe("runReview: PR base branch changes during the review", () => {
  it("re-checks the base right before the diff and restarts once against the new base (no Claude call on the old base)", async () => {
    const { config, bePath } = await setup();
    await pushFeatureBase(bePath);
    const base = { current: "develop" };
    // The author changes the base right after the branches were resolved.
    const getPrBaseBranch = vi.fn(async () => {
      base.current = "feature/base";
      return base.current;
    });
    const runClaude = fakeRunClaude();
    const log = logger();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/16644", reviewId: "rev-base-1" },
      deps(config, base, { getPrBaseBranch, runClaude, logger: log }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      "PR base branch changed during the review; restarting once against the new base",
      { from: "develop", to: "feature/base" },
    );
    // Second attempt does not re-check (restart only once).
    expect(getPrBaseBranch).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("completed");
    expect(result.metadata?.targetBranch).toBe("feature/base");
    expect(result.metadata?.baseBranchChangedFrom).toBe("develop");
    // feature/base already contains the change, so nothing is reviewable on the new base.
    expect(runClaude).not.toHaveBeenCalled();
  });

  it("re-checks before handing back the result (before posting) and restarts once when the base changed", async () => {
    const { config, bePath } = await setup();
    await pushFeatureBase(bePath);
    const base = { current: "develop" };
    let calls = 0;
    const getPrBaseBranch = vi.fn(async () => {
      calls++;
      if (calls === 2) base.current = "feature/base"; // changed while Claude was running
      return base.current;
    });
    const runClaude = fakeRunClaude();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/16644", reviewId: "rev-base-2" },
      deps(config, base, { getPrBaseBranch, runClaude }),
    );
    expect(getPrBaseBranch).toHaveBeenCalledTimes(2);
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("completed");
    expect(result.metadata?.targetBranch).toBe("feature/base");
    expect(result.metadata?.baseBranchChangedFrom).toBe("develop");
  });

  it("re-checks a cluster-limit-style failure too (any result with metadata) and restarts", async () => {
    const { config, bePath } = await setup();
    await pushFeatureBase(bePath);
    const base = { current: "develop" };
    let calls = 0;
    const getPrBaseBranch = vi.fn(async () => {
      calls++;
      if (calls === 2) base.current = "feature/base";
      return base.current;
    });
    // First attempt fails after the diff (Claude failure stands in for the cluster limit).
    const runClaude = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "boom", timedOut: false }));
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/16644", reviewId: "rev-base-3" },
      deps(config, base, { getPrBaseBranch, runClaude }),
    );
    expect(result.status).toBe("completed");
    expect(result.metadata?.targetBranch).toBe("feature/base");
  });

  it("does nothing extra when the base is unchanged", async () => {
    const { config } = await setup();
    const base = { current: "develop" };
    const getPrBaseBranch = vi.fn(async () => base.current);
    const runClaude = fakeRunClaude();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId: "rev-base-4" },
      deps(config, base, { getPrBaseBranch, runClaude }),
    );
    expect(result.status).toBe("completed");
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(getPrBaseBranch).toHaveBeenCalledTimes(2);
    expect(result.metadata?.baseBranchChangedFrom).toBeUndefined();
  });

  it("fails open when the base re-check errors", async () => {
    const { config } = await setup();
    const base = { current: "develop" };
    const log = logger();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId: "rev-base-5" },
      deps(config, base, {
        getPrBaseBranch: async () => {
          throw new Error("rate limited");
        },
        runClaude: fakeRunClaude(),
        logger: log,
      }),
    );
    expect(result.status).toBe("completed");
    expect(log.warn).toHaveBeenCalledWith(
      "PR base branch re-check failed; continuing with the resolved base",
      { err: "rate limited" },
    );
  });

  it("falls back to getPrBranches when getPrBaseBranch is not provided", async () => {
    const { config } = await setup();
    const base = { current: "develop" };
    const d = deps(config, base, { runClaude: fakeRunClaude() });
    const spy = vi.fn(d.getPrBranches);
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId: "rev-base-6" },
      { ...d, getPrBranches: spy },
    );
    expect(result.status).toBe("completed");
    // Initial resolve + pre-diff re-check + final re-check.
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe("runReview: docs-only Brain PRs", () => {
  it("skips a PR whose changed files are all under Brain/ before any Claude call (clean skip)", async () => {
    const { config, bePath } = await setup();
    await rewriteFeature(bePath, {
      "Brain/PMO/Stories/StoryBoard.md": "# board\n",
      "Brain/PMO/DailyNotes/2026-12-30/note.md": "note\n",
    });
    const runClaude = fakeRunClaude();
    const log = logger();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/16645", reviewId: "rev-brain-1" },
      deps(config, { current: "develop" }, { runClaude, logger: log }),
    );
    expect(runClaude).not.toHaveBeenCalled();
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(result.metadata?.skipReason).toBe("brain_docs_only");
    expect(result.report?.findings).toEqual([]);
    expect(result.report?.summary).toContain("OR skipped this review: all 2 changed files are under the top-level Brain/");
    expect(log.info).toHaveBeenCalledWith("review skipped: docs-only Brain PR", { files: 2 });
  });

  it("still reviews a mixed PR", async () => {
    const { config, bePath } = await setup();
    await rewriteFeature(bePath, { "Brain/notes.md": "n\n", "src/Service.cs": "class S {}\n" });
    const runClaude = fakeRunClaude();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/9", reviewId: "rev-brain-2" },
      deps(config, { current: "develop" }, { runClaude }),
    );
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(result.metadata?.skipReason).toBeUndefined();
  });

  it("reviews docs-only Brain PRs when SKIP_BRAIN_DOCS_PRS=false", async () => {
    const { config, bePath } = await setup({ SKIP_BRAIN_DOCS_PRS: "false" });
    await rewriteFeature(bePath, { "Brain/notes.md": "n\n" });
    const runClaude = fakeRunClaude();
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/9", reviewId: "rev-brain-3" },
      deps(config, { current: "develop" }, { runClaude }),
    );
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(result.metadata?.skipReason).toBeUndefined();
  });
});
