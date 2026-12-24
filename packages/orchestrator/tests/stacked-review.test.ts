import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { createFixtureRepo } from "../../git-manager/tests/fixture-repo.js";
import type { OpenPull } from "@osos-reviewer/git-manager";
import { loadConfig, type AppConfig } from "@osos-reviewer/shared";
import { runReview, type ReviewDeps } from "../src/review.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execa("git", args, { cwd });
  return stdout.trim();
}

/**
 * Backend fixture: develop, parent PR branch feature/parent (adds parent.txt),
 * stacked child feature/child (adds child.txt on top of the parent).
 */
async function setup() {
  const be = await createFixtureRepo();
  const fe = await createFixtureRepo();
  cleanups.push(be.cleanup, fe.cleanup);
  const worktreeRoot = await mkdtemp(join(tmpdir(), "orch-stacked-"));
  cleanups.push(() => rm(worktreeRoot, { recursive: true, force: true }));

  const r = be.repoPath;
  await git(r, ["checkout", "-b", "feature/parent", "develop"]);
  await execa("bash", ["-c", "echo parent > parent.txt"], { cwd: r });
  await git(r, ["add", "."]);
  await git(r, ["commit", "-m", "parent"]);
  const parentSha = await git(r, ["rev-parse", "HEAD"]);
  await git(r, ["checkout", "-b", "feature/child"]);
  await execa("bash", ["-c", "echo child > child.txt"], { cwd: r });
  await git(r, ["add", "."]);
  await git(r, ["commit", "-m", "child"]);
  const childSha = await git(r, ["rev-parse", "HEAD"]);
  await git(r, ["push", "origin", "feature/parent", "feature/child"]);
  await git(r, ["checkout", "develop"]);
  await git(r, ["fetch", "origin"]);

  const config = loadConfig({
    DATABASE_URL: "postgres://review:review@localhost:5433/review",
    WORKTREE_ROOT: worktreeRoot,
    EMBEDDING_PROVIDER: "fake",
    REPOS_JSON: JSON.stringify([
      { id: "be", role: "backend", localPath: r, defaultBaseBranch: "develop", githubRepo: "acme/backend" },
      { id: "fe", role: "frontend", localPath: fe.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/frontend" },
    ]),
  });
  return { config, parentSha, childSha };
}

const openPull = (number: number, headRef: string, headSha: string): OpenPull => ({
  number,
  draft: false,
  headRef,
  headSha,
  baseRef: "develop",
  updatedAt: "2026-12-20T00:00:00Z",
});

function claudeSpy() {
  return vi.fn(async (_opts: { prompt: string }) => ({
    exitCode: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      structured_output: { summary: "looks fine", findings: [] },
    }),
    stderr: "",
    timedOut: false,
  }));
}

function deps(
  config: AppConfig,
  runClaude: ReturnType<typeof claudeSpy>,
  pulls?: OpenPull[] | Error,
): ReviewDeps {
  const d: ReviewDeps = {
    config,
    requireDb: false,
    claudeCliPath: "claude",
    mcpServerCommand: "echo",
    mcpServerArgs: [],
    getPrBranches: async () => ({
      primaryBranch: "feature/child",
      targetBranch: "develop",
      headRef: "feature/child",
    }),
    listRemoteBranches: async (repoPath) =>
      (await git(repoPath, ["branch", "-r"])).split("\n").map((l) => l.trim()).filter(Boolean),
    runClaude: runClaude as unknown as ReviewDeps["runClaude"],
  };
  if (pulls !== undefined) {
    d.listOpenPulls = vi.fn(async () => {
      if (pulls instanceof Error) throw pulls;
      return pulls;
    });
  }
  return d;
}

describe("stacked PR scoping in runReview", () => {
  it("scopes the diff, prompt, summary, and metadata to the parent PR head", async () => {
    const { config, parentSha, childSha } = await setup();
    const runClaude = claudeSpy();
    const d = deps(config, runClaude, [
      openPull(100, "feature/parent", parentSha),
      openPull(101, "feature/child", childSha),
    ]);
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/101", reviewId: "rev-stacked" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(d.listOpenPulls).toHaveBeenCalledWith("acme/backend", "develop");
    expect(result.metadata?.stackedParent).toEqual({
      parentPrNumber: 100,
      parentBranch: "feature/parent",
      parentHeadSha: parentSha,
      originalBaseBranch: "develop",
    });
    const prompt = runClaude.mock.calls[0]![0].prompt;
    expect(prompt).toContain("child.txt");
    expect(prompt).not.toContain("parent.txt");
    expect(prompt).toContain("Stacked PR: yes — stacked on open PR #100");
    expect(result.report?.summary).toMatch(/^Stacked PR: this PR is stacked on open PR #100/);
    expect(result.report?.summary).toContain("No actionable issues were identified");
  });

  it("keeps the full base..head diff for a non-stacked PR", async () => {
    const { config, childSha } = await setup();
    const runClaude = claudeSpy();
    const d = deps(config, runClaude, [openPull(101, "feature/child", childSha)]);
    d.getPrBranches = async () => ({
      primaryBranch: "feature/child",
      targetBranch: "develop",
      headRef: "feature/child",
    });
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/101", reviewId: "rev-nonstacked" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(result.metadata?.stackedParent).toBeUndefined();
    const prompt = runClaude.mock.calls[0]![0].prompt;
    expect(prompt).toContain("parent.txt");
    expect(prompt).toContain("child.txt");
    expect(prompt).not.toContain("Stacked PR");
    expect(result.report?.summary).not.toContain("Stacked PR");
  });

  it("fails open to base..head when the GitHub open-PR lookup fails", async () => {
    const { config } = await setup();
    const runClaude = claudeSpy();
    const d = deps(config, runClaude, new Error("GitHub open pull request list failed with status 502"));
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/101", reviewId: "rev-api-fail" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(result.metadata?.stackedParent).toBeUndefined();
    expect(runClaude.mock.calls[0]![0].prompt).toContain("parent.txt");
  });

  it("fails open to base..head when git cannot resolve the base branch", async () => {
    const { config, parentSha } = await setup();
    const runClaude = claudeSpy();
    const d = deps(config, runClaude, [openPull(100, "feature/parent", parentSha)]);
    // Base branch missing locally: merge-base fails, detection fails open.
    d.getPrBranches = async () => ({
      primaryBranch: "feature/child",
      targetBranch: "missing-base",
      headRef: "feature/child",
    });
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/101", reviewId: "rev-git-fail" },
      d,
    );
    // The focused diff itself needs the base branch, so the review fails as before;
    // detection must not throw a different error first.
    expect(result.status).toBe("failed");
    expect(result.error?.message).not.toContain("merge base");
  });

  it("does not scope when STACKED_PR_SCOPING=false", async () => {
    const { config, parentSha, childSha } = await setup();
    const runClaude = claudeSpy();
    const d = deps(
      { ...config, stackedPrScoping: false },
      runClaude,
      [openPull(100, "feature/parent", parentSha), openPull(101, "feature/child", childSha)],
    );
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/101", reviewId: "rev-disabled" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(d.listOpenPulls).not.toHaveBeenCalled();
    expect(result.metadata?.stackedParent).toBeUndefined();
    expect(runClaude.mock.calls[0]![0].prompt).toContain("parent.txt");
  });

  it("passes the parent head to PR delta indexing for the primary repo only", async () => {
    const { config, parentSha, childSha } = await setup();
    const runClaude = claudeSpy();
    const d = deps(config, runClaude, [openPull(100, "feature/parent", parentSha)]);
    const pool = { end: vi.fn(async () => undefined) };
    const indexPrDelta = vi.fn(async () => ({
      filesConsidered: 1,
      filesParsed: 1,
      filesDeleted: 0,
      symbolsUpserted: 1,
      filesFailed: 0,
    }));
    Object.assign(d, {
      requireDb: true,
      indexPrDelta,
      cleanupPrIndex: vi.fn(async () => ({ symbolsDeleted: 0 })),
      dbPoolFactory: () => pool,
      dbHealth: async () => ({ ok: true as const, vector: true }),
    });
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/101", reviewId: "rev-index-stacked" },
      d,
    );
    expect(result.status).toBe("completed");
    const calls = indexPrDelta.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(calls.find((c) => c.repoId === "be")?.baseSha).toBe(parentSha);
    expect(calls.find((c) => c.repoId === "fe")?.baseSha).toBeUndefined();
  });
});

describe("stacked PR that merged a newer base branch (ososerp-web #7506 stacked on #7483)", () => {
  /**
   * develop -> develop2; parent feature/parent adds header.txt lines;
   * child feature/child merges develop2, adds lines.txt and one line to header.txt.
   */
  async function setupMergedBase() {
    const be = await createFixtureRepo();
    const fe = await createFixtureRepo();
    cleanups.push(be.cleanup, fe.cleanup);
    const worktreeRoot = await mkdtemp(join(tmpdir(), "orch-stacked-merge-"));
    cleanups.push(() => rm(worktreeRoot, { recursive: true, force: true }));
    const r = be.repoPath;
    const w = (file: string, content: string) =>
      execa("bash", ["-c", "cat > " + file + " <<'EOF'\n" + content + "EOF"], { cwd: r });

    await w("header.txt", "h1\nh2\nh3\nh4\nh5\nh6\nh7\nh8\n");
    await git(r, ["add", "."]);
    await git(r, ["commit", "-m", "seed"]);
    await git(r, ["push", "origin", "develop"]);

    await git(r, ["checkout", "-b", "feature/parent", "develop"]);
    await w("header.txt", "h1\nPARENTEDIT\nh2\nh3\nh4\nh5\nh6\nh7\nh8\n");
    await git(r, ["add", "."]);
    await git(r, ["commit", "-m", "parent header"]);
    const parentSha = await git(r, ["rev-parse", "HEAD"]);

    await git(r, ["checkout", "develop"]);
    await w("baseadv.txt", "base advanced\n");
    await git(r, ["add", "."]);
    await git(r, ["commit", "-m", "base advanced"]);
    await git(r, ["push", "origin", "develop"]);

    await git(r, ["checkout", "-b", "feature/child", parentSha]);
    await git(r, ["merge", "--no-edit", "origin/develop"]);
    await w("lines.txt", "child lines\n");
    await git(r, ["add", "."]);
    await git(r, ["commit", "-m", "child lines"]);
    await w("header.txt", "h1\nPARENTEDIT\nh2\nh3\nh4\nh5\nh6\nCHILDLOCK\nh7\nh8\n");
    await git(r, ["add", "."]);
    await git(r, ["commit", "-m", "child lock"]);
    const childSha = await git(r, ["rev-parse", "HEAD"]);
    await git(r, ["push", "origin", "feature/parent", "feature/child"]);
    await git(r, ["checkout", "develop"]);
    await git(r, ["fetch", "origin"]);

    const config = loadConfig({
      DATABASE_URL: "postgres://review:review@localhost:5433/review",
      WORKTREE_ROOT: worktreeRoot,
      EMBEDDING_PROVIDER: "fake",
      REPOS_JSON: JSON.stringify([
        { id: "be", role: "backend", localPath: r, defaultBaseBranch: "develop", githubRepo: "acme/backend" },
        { id: "fe", role: "frontend", localPath: fe.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/frontend" },
      ]),
    });
    return { config, parentSha, childSha };
  }

  function claudeWithFindings(findings: unknown[]) {
    return vi.fn(async (_opts: { prompt: string }) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        type: "result",
        subtype: "success",
        structured_output: { summary: "looks fine", findings },
      }),
      stderr: "",
      timedOut: false,
    }));
  }

  const f = (filePath: string, lineStart: number, title: string) => ({
    category: "integration",
    severity: "medium",
    confidence: "confirmed",
    title,
    description: "d",
    evidence: "e",
    filePath,
    lineStart,
  });

  it("detects the parent and reviews only the child's own changes", async () => {
    const { config, parentSha, childSha } = await setupMergedBase();
    const runClaude = claudeSpy();
    const d = deps(config, runClaude, [
      openPull(7483, "feature/parent", parentSha),
      openPull(7506, "feature/child", childSha),
    ]);
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/7506", reviewId: "rev-merged-base" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(result.metadata?.stackedParent?.parentPrNumber).toBe(7483);
    const prompt = runClaude.mock.calls[0]![0].prompt;
    expect(prompt).toContain("lines.txt");
    expect(prompt).toContain("CHILDLOCK");
    expect(prompt).not.toContain("PARENTEDIT");
    expect(prompt).not.toContain("baseadv.txt");
  });

  it("drops findings anchored on parent-PR lines outside the scoped diff", async () => {
    const { config, parentSha, childSha } = await setupMergedBase();
    const runClaude = claudeWithFindings([
      f("header.txt", 2, "parent header issue"),
      f("header.txt", 7, "child lock issue"),
      f("lines.txt", 1, "child lines issue"),
    ]);
    const d = deps(config, runClaude as unknown as ReturnType<typeof claudeSpy>, [
      openPull(7483, "feature/parent", parentSha),
    ]);
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/7506", reviewId: "rev-merged-base-filter" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(result.report?.findings.map((x) => x.title)).toEqual(["child lock issue", "child lines issue"]);
    expect(result.report?.summary).toContain("Stacked PR scoping removed 1 finding(s)");
  });

  it("passes the synthetic parent + merged base revision to PR delta indexing", async () => {
    const { config, parentSha, childSha } = await setupMergedBase();
    const runClaude = claudeSpy();
    const d = deps(config, runClaude, [openPull(7483, "feature/parent", parentSha)]);
    const pool = { end: vi.fn(async () => undefined) };
    const indexPrDelta = vi.fn(async () => ({
      filesConsidered: 1,
      filesParsed: 1,
      filesDeleted: 0,
      symbolsUpserted: 1,
      filesFailed: 0,
    }));
    Object.assign(d, {
      requireDb: true,
      indexPrDelta,
      cleanupPrIndex: vi.fn(async () => ({ symbolsDeleted: 0 })),
      dbPoolFactory: () => pool,
      dbHealth: async () => ({ ok: true as const, vector: true }),
    });
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/7506", reviewId: "rev-merged-base-index" },
      d,
    );
    expect(result.status).toBe("completed");
    const be = indexPrDelta.mock.calls.map((c) => c[0] as Record<string, unknown>).find((c) => c.repoId === "be");
    expect(be?.baseSha).toBeUndefined();
    expect(typeof be?.baseRev).toBe("string");
    expect(be?.baseRev).not.toBe(parentSha);
  });

  it("still reviews the full diff when STACKED_PR_SCOPING=false", async () => {
    const { config, parentSha, childSha } = await setupMergedBase();
    const runClaude = claudeSpy();
    const d = deps(
      { ...config, stackedPrScoping: false },
      runClaude,
      [openPull(7483, "feature/parent", parentSha), openPull(7506, "feature/child", childSha)],
    );
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/7506", reviewId: "rev-merged-base-off" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(result.metadata?.stackedParent).toBeUndefined();
    expect(runClaude.mock.calls[0]![0].prompt).toContain("PARENTEDIT");
  });
});
