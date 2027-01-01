import { afterEach, describe, expect, it, vi } from "vitest";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { loadConfig } from "@osos-reviewer/shared";
import { createFixtureRepo } from "../../../git-manager/tests/fixture-repo.js";
import { runAddressedCheck, type AddressedCheckDeps } from "../../src/addressed/check.js";
import type { PrComment } from "../../src/addressed/comments.js";
import type { CommentVerdict } from "../../src/addressed/verdicts.js";
import type { runClaudeReview } from "../../src/claude.js";

const BRANCH = "feature/ABC-123";
const PR_URL = "https://github.com/acme/backend/pull/1";

type ClaudeResult = Awaited<ReturnType<typeof runClaudeReview>>;

function comment(ref: string, extra: Partial<PrComment> = {}): PrComment {
  return {
    ref,
    key: `conversation:${ref}`,
    kind: "conversation",
    author: "alice",
    body: `Body of ${ref}`,
    url: `${PR_URL}#${ref}`,
    replies: [],
    ...extra,
  };
}

function claudeResult(extra: Partial<ClaudeResult> = {}): ClaudeResult {
  return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...extra };
}

function verdictsResult(...verdicts: Array<[string, CommentVerdict["verdict"]]>): ClaudeResult {
  return claudeResult({
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      structured_output: {
        verdicts: verdicts.map(([id, verdict]) => ({ id, verdict, reason: `${id} is ${verdict}.` })),
      },
    }),
  });
}

const ALL_ADDRESSED = verdictsResult(["C1", "fixed"], ["C2", "answered"]);

describe("runAddressedCheck", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  /** Backend PR and frontend companion repos, with two comments and a passing Claude. */
  async function setup() {
    const be = await createFixtureRepo();
    const fe = await createFixtureRepo();
    const worktreeRoot = await mkdtemp(join(tmpdir(), "addressed-wt-"));
    cleanups.push(be.cleanup, fe.cleanup, () => rm(worktreeRoot, { recursive: true, force: true }));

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
      ]),
    });

    const headSha = async () =>
      (await execa("git", ["rev-parse", `origin/${BRANCH}`], { cwd: be.repoPath })).stdout.trim();
    const runClaude = vi.fn<typeof runClaudeReview>(async () => ALL_ADDRESSED);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deps = {
      review: {
        config,
        claudeCliPath: "claude",
        mcpServerCommand: "echo",
        mcpServerArgs: ["mcp"],
        getPrBranches: async () => ({
          primaryBranch: BRANCH,
          targetBranch: "develop",
          headRef: BRANCH,
        }),
        listRemoteBranches: async () => [`origin/${BRANCH}`, "origin/develop"],
        runClaude,
        logger,
      },
      fetchComments: vi.fn(async () => [comment("C1"), comment("C2")]),
      fetchHeadSha: vi.fn(headSha),
    } satisfies AddressedCheckDeps;

    return { be, fe, worktreeRoot, headSha, runClaude, logger, deps };
  }

  const check = (deps: AddressedCheckDeps, reviewId = "addr-1") =>
    runAddressedCheck({ prUrl: PR_URL, reviewId }, deps);

  /** Worktrees git still has registered, besides the repo's own checkout. */
  async function extraWorktrees(repoPath: string): Promise<number> {
    const { stdout } = await execa("git", ["worktree", "list"], { cwd: repoPath });
    return stdout.split("\n").length - 1;
  }

  it("approves when every comment is addressed", async () => {
    const { deps, headSha } = await setup();
    expect(await check(deps)).toEqual({ kind: "approved", headSha: await headSha(), checked: 2 });
  });

  it("returns open items", async () => {
    const { deps, runClaude, headSha } = await setup();
    runClaude.mockResolvedValue(verdictsResult(["C1", "fixed"], ["C2", "open"]));
    expect(await check(deps)).toEqual({
      kind: "open",
      headSha: await headSha(),
      checked: 2,
      open: [{ comment: comment("C2"), reason: "C2 is open." }],
    });
  });

  it.each([
    ["sonnet", "sonnet"],
    ["opus", "opus"],
    [undefined, "sonnet"],
  ])("calls Claude once, read-only, on the configured model (%s)", async (configured, model) => {
    const { deps, runClaude, worktreeRoot } = await setup();
    deps.review.config.addressedReviewModel = configured;
    await check(deps);
    expect(runClaude).toHaveBeenCalledTimes(1);
    expect(runClaude.mock.calls[0]![0]).toMatchObject({
      model,
      readOnly: true,
      cwd: join(worktreeRoot, "addr-1", "be"),
      addDirs: [join(worktreeRoot, "addr-1", "fe")],
      timeoutMs: deps.review.config.reviewTimeoutMs,
    });
  });

  it("does not approve a PR without comments", async () => {
    const { deps, runClaude } = await setup();
    deps.fetchComments.mockResolvedValue([]);
    expect(await check(deps)).toEqual({
      kind: "unchecked",
      code: "no_comments",
      reason: "There are no comments on this PR to check.",
      retryable: false,
    });
    expect(runClaude).not.toHaveBeenCalled();
  });

  const newCommits = {
    kind: "unchecked",
    code: "new_commits",
    reason: "New commits were pushed during the check.",
    retryable: false,
  };
  const newComments = {
    kind: "unchecked",
    code: "new_comments",
    reason: "Comments were added or edited during the check.",
    retryable: true,
  };
  const withNewReply = [
    comment("C1", { replies: [{ key: "inline:99", author: "bob", body: "Not yet" }] }),
    comment("C2"),
  ];

  it("does not approve when the head moved", async () => {
    const { deps } = await setup();
    deps.fetchHeadSha.mockResolvedValue("f".repeat(40));
    expect(await check(deps)).toEqual(newCommits);
  });

  it("does not approve when a comment arrived during the check", async () => {
    const { deps } = await setup();
    deps.fetchComments
      .mockResolvedValueOnce([comment("C1"), comment("C2")])
      .mockResolvedValueOnce(withNewReply);
    expect(await check(deps)).toEqual(newComments);
  });

  /** An inline thread with one reply, and a conversation comment. */
  const thread = (body = "Add a null check", reply = "Done in abc123") => [
    comment("C1", {
      key: "inline:1",
      kind: "inline",
      body,
      replies: [{ key: "inline:2", author: "bob", body: reply }],
    }),
    comment("C2"),
  ];

  it.each([
    ["comment", thread("Add a null check and a test")],
    ["reply", thread(undefined, "Not done after all")],
  ])("does not approve when a %s was edited during the check", async (_name, after) => {
    const { deps } = await setup();
    deps.fetchComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce(after);
    expect(await check(deps)).toEqual(newComments);
  });

  it.each([
    ["nothing changed", thread()],
    [
      "only the position of a comment changed",
      thread().map((c) => ({ ...c, line: 9, outdated: true, diffHunk: "@@ -1 +9 @@" })),
    ],
    [
      "a deleted root leaves an unchanged reply as its own comment",
      [comment("C1", { key: "inline:2", kind: "inline", body: "Done in abc123" }), comment("C2")],
    ],
  ])("approves when %s", async (_name, after) => {
    const { deps } = await setup();
    deps.fetchComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce(after);
    expect(await check(deps)).toMatchObject({ kind: "approved", checked: 2 });
  });

  it("reports new commits when comments arrived as well", async () => {
    const { deps } = await setup();
    deps.fetchHeadSha.mockResolvedValue("f".repeat(40));
    deps.fetchComments
      .mockResolvedValueOnce([comment("C1"), comment("C2")])
      .mockResolvedValueOnce(withNewReply);
    expect(await check(deps)).toEqual(newCommits);
  });

  it("does not count a deleted comment as new", async () => {
    const { deps } = await setup();
    deps.fetchComments
      .mockResolvedValueOnce([comment("C1"), comment("C2")])
      .mockResolvedValueOnce([comment("C1")]);
    expect(await check(deps)).toMatchObject({ kind: "approved", checked: 2 });
  });

  it("reports a timeout", async () => {
    const { deps, runClaude } = await setup();
    runClaude.mockResolvedValue(claudeResult({ exitCode: 124, timedOut: true }));
    expect(await check(deps)).toEqual({
      kind: "unchecked",
      code: "claude_timeout",
      reason: "The check timed out.",
      retryable: true,
    });
  });

  it.each<[string, () => Promise<ClaudeResult>, string]>([
    [
      "output that is not JSON",
      async () => claudeResult({ stdout: "not json" }),
      "Claude stdout is not JSON",
    ],
    [
      "verdicts that do not match the schema",
      async () =>
        claudeResult({ stdout: JSON.stringify({ structured_output: { verdicts: "all fixed" } }) }),
      "Expected array",
    ],
    [
      "a non-zero exit, even with passing verdicts",
      async () => ({ ...ALL_ADDRESSED, exitCode: 2, stderr: "secret detail" }),
      "secret detail",
    ],
    [
      "a thrown error",
      async () => {
        throw new Error("spawn failed");
      },
      "spawn failed",
    ],
  ])("reports %s and logs the cause", async (_name, run, logged) => {
    const { deps, runClaude, logger } = await setup();
    runClaude.mockImplementation(run);
    expect(await check(deps)).toEqual({
      kind: "unchecked",
      code: "check_failed",
      reason: "The check failed.",
      retryable: false,
    });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), {
      err: expect.stringContaining(logged),
    });
  });

  it.each<[string, (deps: Awaited<ReturnType<typeof setup>>["deps"]) => void]>([
    ["the comments", (deps) => deps.fetchComments.mockRejectedValueOnce(new Error("GitHub down"))],
    [
      "the comments again",
      (deps) =>
        deps.fetchComments
          .mockResolvedValueOnce([comment("C1"), comment("C2")])
          .mockRejectedValueOnce(new Error("GitHub down")),
    ],
    ["the head commit", (deps) => deps.fetchHeadSha.mockRejectedValueOnce(new Error("GitHub down"))],
  ])("does not approve when it cannot fetch %s", async (_name, fail) => {
    const { deps, logger } = await setup();
    fail(deps);
    expect(await check(deps)).toMatchObject({ kind: "unchecked", code: "check_failed" });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), { err: "GitHub down" });
  });

  it("always cleans up", async () => {
    const { deps, runClaude, worktreeRoot, be, fe } = await setup();
    let during: string[] = [];
    runClaude.mockImplementationOnce(async () => {
      during = await readdir(join(worktreeRoot, "addr-ok"));
      return ALL_ADDRESSED;
    });
    expect((await check(deps, "addr-ok")).kind).toBe("approved");
    expect(during.sort()).toEqual(["be", "fe"]);

    runClaude.mockRejectedValueOnce(new Error("boom"));
    expect((await check(deps, "addr-fail")).kind).toBe("unchecked");

    expect(await readdir(worktreeRoot)).toEqual([]);
    expect(await extraWorktrees(be.repoPath)).toBe(0);
    expect(await extraWorktrees(fe.repoPath)).toBe(0);
  });

  it("cleans up when the companion worktree cannot be created", async () => {
    const { deps, runClaude, worktreeRoot, be, logger } = await setup();
    deps.review.listRemoteBranches = async () => ["origin/feature/ABC-123-gone"];
    expect(await check(deps)).toMatchObject({ kind: "unchecked", code: "check_failed" });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), {
      err: expect.stringContaining("ABC-123-gone"),
    });
    expect(runClaude).not.toHaveBeenCalled();
    expect(await readdir(worktreeRoot)).toEqual([]);
    expect(await extraWorktrees(be.repoPath)).toBe(0);
  });

  it("leaves a review directory it did not claim alone", async () => {
    const { deps, worktreeRoot } = await setup();
    const marker = join(worktreeRoot, "addr-1", "in-use");
    await mkdir(join(worktreeRoot, "addr-1"));
    await writeFile(marker, "");
    expect(await check(deps)).toMatchObject({ kind: "unchecked", code: "check_failed" });
    await expect(access(marker)).resolves.toBeUndefined();
  });

  it("rejects a review id that leaves the worktree root", async () => {
    const { deps } = await setup();
    const fetchBranches = vi.spyOn(deps.review, "getPrBranches");
    expect(await check(deps, "../outside")).toMatchObject({
      kind: "unchecked",
      code: "check_failed",
    });
    expect(fetchBranches).not.toHaveBeenCalled();
  });

  it("puts commented files first when the diff is too long", async () => {
    const { deps, runClaude, be } = await setup();
    const git = (...args: string[]) => execa("git", args, { cwd: be.repoPath });
    await git("checkout", BRANCH);
    await writeFile(join(be.repoPath, "a-first.txt"), "first file line\n".repeat(20));
    await writeFile(join(be.repoPath, "package-lock.json"), "{}\n");
    await writeFile(join(be.repoPath, "z-commented.txt"), "commented file line\n".repeat(20));
    await git("add", ".");
    await git("commit", "-m", "more files");
    await git("push", "origin", BRANCH);
    await git("checkout", "develop");

    deps.fetchComments.mockResolvedValue([
      comment("C1", { kind: "inline", path: "z-commented.txt", line: 1 }),
      comment("C2"),
    ]);
    deps.review.config.largeReview.singlePassMaxChars = 700;
    expect(await check(deps)).toMatchObject({ kind: "approved" });

    const { prompt } = runClaude.mock.calls[0]![0];
    expect(prompt).toContain("+commented file line\n".repeat(20).trimEnd());
    expect(prompt).not.toContain("+first file line");
    const omitted = prompt.split("\n").find((l) => l.startsWith("["));
    expect(JSON.parse(omitted!)).toEqual(expect.arrayContaining(["a-first.txt", "package-lock.json"]));
    expect(JSON.parse(omitted!)).not.toContain("z-commented.txt");
  });
});
