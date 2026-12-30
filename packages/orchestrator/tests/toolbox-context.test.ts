import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { loadConfig } from "@osos-reviewer/shared";
import {
  appendToolboxSection,
  cleanupToolboxContext,
  matchToolboxPull,
  prepareToolboxContext,
  selectToolboxBranch,
  toolboxAddDirs,
  toolboxPromptSection,
  toolboxTicketIds,
  versionFromBranch,
  type ToolboxContext,
} from "../src/toolbox-context.js";

const PATTERN = /[A-Z]+-\d+/;

describe("toolbox branch selection", () => {
  it("extracts versions from app branch names", () => {
    expect(versionFromBranch("version/0.14.0")).toBe("0.14");
    expect(versionFromBranch("origin/version/0.12.3")).toBe("0.12");
    expect(versionFromBranch("feature/pmo-dms/version/0.14.0")).toBe("0.14");
    expect(versionFromBranch("feature/sdm/version/0.14.0/sprint-17")).toBe("0.14");
    expect(versionFromBranch("fsc/v14/sprint-17")).toBe("0.14");
    expect(versionFromBranch("feature/hcm/hr-talent-version-14")).toBe("0.14");
    expect(versionFromBranch("release/0.13")).toBe("0.13");
    expect(versionFromBranch("feature/survey-module")).toBeUndefined();
    expect(versionFromBranch("develop/HRMS/sprint-27/HRMS-10126/CNB/x")).toBeUndefined();
  });

  const releaseBranches = ["master", "release/0.12", "release/0.13", "release/0.14"];

  it("maps the target branch version to release/X.Y", () => {
    expect(
      selectToolboxBranch({
        releaseBranches,
        targetBranch: "version/0.14.0",
        headRef: "FSC-4198",
        companionBranches: [],
        defaultBaseBranches: [],
      }),
    ).toMatchObject({ branch: "release/0.14" });
    expect(
      selectToolboxBranch({
        releaseBranches,
        targetBranch: "fsc/v14/sprint-17",
        headRef: "FSC-4198",
        companionBranches: [],
        defaultBaseBranches: [],
      })?.branch,
    ).toBe("release/0.14");
    expect(
      selectToolboxBranch({
        releaseBranches,
        targetBranch: "version/0.13.1",
        headRef: "x",
        companionBranches: [],
        defaultBaseBranches: ["version/0.14.0"],
      })?.branch,
    ).toBe("release/0.13");
  });

  it("falls back to companion or default base branch versions", () => {
    expect(
      selectToolboxBranch({
        releaseBranches,
        targetBranch: "feature/survey-module",
        headRef: "feature/x",
        companionBranches: ["origin/version/0.14.0"],
        defaultBaseBranches: [],
      })?.branch,
    ).toBe("release/0.14");
    expect(
      selectToolboxBranch({
        releaseBranches,
        targetBranch: "feature/survey-module",
        headRef: "feature/x",
        companionBranches: [],
        defaultBaseBranches: ["version/0.14.0"],
      })?.branch,
    ).toBe("release/0.14");
  });

  it("uses the fallback branch, then the newest release branch", () => {
    expect(
      selectToolboxBranch({
        releaseBranches,
        targetBranch: "feature/survey-module",
        headRef: "feature/x",
        companionBranches: [],
        defaultBaseBranches: [],
        fallbackBranch: "release/0.13",
      })?.branch,
    ).toBe("release/0.13");
    expect(
      selectToolboxBranch({
        releaseBranches,
        targetBranch: "version/0.15.0",
        headRef: "feature/x",
        companionBranches: [],
        defaultBaseBranches: [],
      })?.branch,
    ).toBe("release/0.14");
    expect(
      selectToolboxBranch({
        releaseBranches: ["master"],
        targetBranch: "version/0.14.0",
        headRef: "x",
        companionBranches: [],
        defaultBaseBranches: [],
      }),
    ).toBeUndefined();
  });
});

describe("toolbox open PR matching", () => {
  it("collects ticket ids from title, head branch and body", () => {
    expect(
      toolboxTicketIds(
        { title: "feat: Journal Voucher auto reversal [FSC-4198]", headRef: "edm/Owais/fe", body: "Pairs with toolbox" },
        PATTERN,
      ),
    ).toEqual(["FSC-4198"]);
    expect(toolboxTicketIds({ headRef: "feature/HRMS-20053-leave-plan" }, PATTERN)).toEqual(["HRMS-20053"]);
  });

  it("matches by ticket id or identical branch", () => {
    const pr = { title: "feat: Journal Voucher auto reversal screens", headRef: "FSC-4198" };
    const ids = toolboxTicketIds(pr, PATTERN);
    expect(
      matchToolboxPull(
        { number: 63, title: "feat(Finance): Journal Voucher auto reversal translations [FSC-4198]", headRef: "edm/Owais/Toolbox/5", baseRef: "release/0.14" },
        { ticketIds: ids, branches: [pr.headRef] },
      ),
    ).toBe("same ticket FSC-4198");
    expect(
      matchToolboxPull(
        { number: 39, title: "feat(SelfService): Leave Plan", headRef: "feature/HRMS-20053-self-service-leave-plan", baseRef: "release/0.14" },
        { ticketIds: ["HRMS-20053"], branches: [] },
      ),
    ).toBe("same ticket HRMS-20053");
    expect(
      matchToolboxPull(
        { number: 7, title: "chore", headRef: "shared/branch", baseRef: "release/0.14" },
        { ticketIds: [], branches: ["shared/branch"] },
      ),
    ).toBe("same branch shared/branch");
    expect(
      matchToolboxPull(
        { number: 8, title: "other [FSC-41980]", headRef: "x", baseRef: "release/0.14" },
        { ticketIds: ["FSC-4198"], branches: ["y"] },
      ),
    ).toBeUndefined();
  });
});

describe("toolbox prompt section", () => {
  const available: ToolboxContext = {
    status: "available",
    githubRepo: "pbsgears/ososerp-toolbox",
    branch: "release/0.14",
    branchReason: "target branch version/0.14.0 is version 0.14",
    stale: false,
    checkout: { path: "/wt/r1/toolbox", headSha: "abcdef1234567890" },
    openPrs: [
      { path: "/wt/r1/toolbox-pr-70", headSha: "1234567890abcdef", number: 70, title: "translations", headRef: "tb/x", matchedBy: "same ticket FSC-1" },
    ],
  };

  it("names exact toolbox paths and asks to check them before missing-key findings", () => {
    const s = toolboxPromptSection(available);
    expect(s).toContain("Toolbox worktree: /wt/r1/toolbox");
    expect(s).toContain("/wt/r1/toolbox-pr-70");
    expect(s).toContain("Before reporting a translation key");
    expect(s).toContain("pending");
    expect(s).not.toContain("do not report translation keys");
    expect(toolboxAddDirs(available)).toEqual(["/wt/r1/toolbox", "/wt/r1/toolbox-pr-70"]);
    expect(appendToolboxSection("PROMPT", available).startsWith("PROMPT\n")).toBe(true);
  });

  it("warns when the checkout is stale or open PRs are unknown", () => {
    const s = toolboxPromptSection({ ...available, stale: true });
    expect(s).toContain("do not report translation keys");
    const s2 = toolboxPromptSection({ ...available, openPrsNote: "open toolbox PRs could not be listed" });
    expect(s2).toContain("do not report translation keys");
  });

  it("tells the reviewer not to claim missing keys when unavailable, and is empty when disabled", () => {
    const s = toolboxPromptSection({ status: "unavailable", reason: "no toolbox clone" });
    expect(s).toContain("unavailable");
    expect(s).toContain("do not report translation keys");
    expect(toolboxAddDirs({ status: "unavailable", reason: "x" })).toEqual([]);
    expect(appendToolboxSection("PROMPT", { status: "disabled" })).toBe("PROMPT");
  });
});

describe("toolbox config", () => {
  const baseEnv = {
    DATABASE_URL: "postgres://x",
    WORKTREE_ROOT: "/tmp/wt",
    EMBEDDING_PROVIDER: "fake",
    REPOS_JSON: JSON.stringify([
      { id: "be", role: "backend", localPath: "/workspace/osos-repos/ososerp", defaultBaseBranch: "version/0.14.0" },
    ]),
  };
  it("defaults to enabled with a sibling clone path", () => {
    expect(loadConfig(baseEnv).toolboxContext).toEqual({
      enabled: true,
      localPath: "/workspace/osos-repos/ososerp-toolbox",
      githubRepo: "pbsgears/ososerp-toolbox",
      maxOpenPrs: 3,
      fetchTimeoutMs: 60_000,
    });
  });
  it("honours overrides", () => {
    expect(
      loadConfig({
        ...baseEnv,
        TOOLBOX_CONTEXT_ENABLED: "false",
        TOOLBOX_LOCAL_PATH: "/data/tb",
        TOOLBOX_GITHUB_REPO: "acme/tb",
        TOOLBOX_FALLBACK_BRANCH: "release/0.13",
        TOOLBOX_MAX_OPEN_PRS: "2",
      }).toolboxContext,
    ).toEqual({
      enabled: false,
      localPath: "/data/tb",
      githubRepo: "acme/tb",
      fallbackBranch: "release/0.13",
      maxOpenPrs: 2,
      fetchTimeoutMs: 60_000,
    });
  });
});

async function git(cwd: string, args: string[]) {
  await execa("git", args, { cwd });
}

describe("prepareToolboxContext", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "toolbox-fixture-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bare = join(root, "remote.git");
    const clone = join(root, "ososerp-toolbox");
    const seed = join(root, "seed");
    await execa("git", ["init", "--bare", bare]);
    await mkdir(seed, { recursive: true });
    await git(seed, ["init"]);
    await git(seed, ["config", "user.email", "t@example.com"]);
    await git(seed, ["config", "user.name", "T"]);
    await mkdir(join(seed, "CommonServices/SystemTranslations/GLD"), { recursive: true });
    await writeFile(join(seed, "CommonServices/SystemTranslations/GLD/en.cs"), "label.reversalDate\n");
    await git(seed, ["add", "."]);
    await git(seed, ["commit", "-m", "init"]);
    await git(seed, ["branch", "-M", "master"]);
    await git(seed, ["remote", "add", "origin", bare]);
    await git(seed, ["push", "origin", "master"]);
    await git(seed, ["checkout", "-b", "release/0.14"]);
    await writeFile(
      join(seed, "CommonServices/SystemTranslations/GLD/en.cs"),
      "label.reversalDate\nactionbutton.updateReversal\n",
    );
    await git(seed, ["commit", "-am", "release"]);
    await git(seed, ["push", "origin", "release/0.14"]);
    // Open PR #70 adds tooltip.reversalGenerated on top of release/0.14.
    await git(seed, ["checkout", "-b", "tb/FSC-4198"]);
    await writeFile(
      join(seed, "CommonServices/SystemTranslations/GLD/en.cs"),
      "label.reversalDate\nactionbutton.updateReversal\ntooltip.reversalGenerated\n",
    );
    await git(seed, ["commit", "-am", "pr"]);
    await git(seed, ["push", "origin", "HEAD:refs/pull/70/head"]);
    await execa("git", ["clone", bare, clone]);
    const worktreeRoot = join(root, "wt");
    await mkdir(join(worktreeRoot, "rev1"), { recursive: true });
    return { root, clone, worktreeRoot };
  }

  const config = (localPath: string) => ({
    enabled: true,
    localPath,
    githubRepo: "pbsgears/ososerp-toolbox",
    maxOpenPrs: 3,
    fetchTimeoutMs: 30_000,
  });

  it("checks out the matching release branch and related open PRs", async () => {
    const { clone, worktreeRoot } = await fixture();
    const created: Array<{ repoPath: string; worktreePath: string }> = [];
    const ctx = await prepareToolboxContext(
      {
        config: config(clone),
        worktreeRoot,
        reviewId: "rev1",
        ticketPattern: PATTERN,
        pr: { title: "JV auto reversal [FSC-4198]", headRef: "FSC-4198", targetBranch: "fsc/v14/sprint-17" },
        companions: [],
        repos: [{ defaultBaseBranch: "version/0.14.0" }],
        listOpenPulls: async () => [
          { number: 70, title: "JV translations", headRef: "tb/FSC-4198", baseRef: "release/0.14" },
          { number: 71, title: "unrelated [OBPP-1]", headRef: "other", baseRef: "release/0.14" },
        ],
      },
      created,
    );
    expect(ctx.status).toBe("available");
    if (ctx.status !== "available") return;
    expect(ctx.branch).toBe("release/0.14");
    expect(ctx.stale).toBe(false);
    const { stdout: release } = await execa("cat", [join(ctx.checkout.path, "CommonServices/SystemTranslations/GLD/en.cs")]);
    expect(release).toContain("actionbutton.updateReversal");
    expect(release).not.toContain("tooltip.reversalGenerated");
    expect(ctx.openPrs.map((p) => p.number)).toEqual([70]);
    const { stdout: pr } = await execa("cat", [join(ctx.openPrs[0]!.path, "CommonServices/SystemTranslations/GLD/en.cs")]);
    expect(pr).toContain("tooltip.reversalGenerated");
    expect(created).toHaveLength(2);
    const refs = await execa("git", ["for-each-ref", "refs/toolbox-review"], { cwd: clone });
    expect(refs.stdout).toBe("");

    await cleanupToolboxContext(created);
    await expect(access(join(worktreeRoot, "rev1", "toolbox"))).rejects.toThrow();
    await expect(access(join(worktreeRoot, "rev1", "toolbox-pr-70"))).rejects.toThrow();
    const wts = await execa("git", ["worktree", "list"], { cwd: clone });
    expect(wts.stdout.trim().split("\n")).toHaveLength(1);
  });

  it("keeps the branch when open PR listing fails and marks it in the prompt", async () => {
    const { clone, worktreeRoot } = await fixture();
    const created: Array<{ repoPath: string; worktreePath: string }> = [];
    const ctx = await prepareToolboxContext(
      {
        config: config(clone),
        worktreeRoot,
        reviewId: "rev1",
        ticketPattern: PATTERN,
        pr: { title: "[FSC-4198]", headRef: "FSC-4198", targetBranch: "version/0.14.0" },
        companions: [],
        repos: [],
        listOpenPulls: async () => {
          throw new Error("boom");
        },
      },
      created,
    );
    expect(ctx.status).toBe("available");
    if (ctx.status !== "available") return;
    expect(ctx.openPrsNote).toContain("could not be listed");
    expect(toolboxPromptSection(ctx)).toContain("do not report translation keys");
    await cleanupToolboxContext(created);
  });

  it("is unavailable (not throwing) when the clone is missing or disabled", async () => {
    const { root, worktreeRoot } = await fixture();
    const created: Array<{ repoPath: string; worktreePath: string }> = [];
    const missing = await prepareToolboxContext(
      {
        config: config(join(root, "does-not-exist")),
        worktreeRoot,
        reviewId: "rev1",
        ticketPattern: PATTERN,
        pr: { headRef: "x", targetBranch: "version/0.14.0" },
        companions: [],
        repos: [],
      },
      created,
    );
    expect(missing).toMatchObject({ status: "unavailable" });
    const disabled = await prepareToolboxContext(
      {
        config: { ...config(root), enabled: false },
        worktreeRoot,
        reviewId: "rev1",
        ticketPattern: PATTERN,
        pr: { headRef: "x", targetBranch: "version/0.14.0" },
        companions: [],
        repos: [],
      },
      created,
    );
    expect(disabled).toEqual({ status: "disabled" });
    expect(created).toHaveLength(0);
  });
});

describe("runReview with toolbox context", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(toolboxPath: string | undefined) {
    const { createFixtureRepo } = await import("../../git-manager/tests/fixture-repo.js");
    const be = await createFixtureRepo();
    const fe = await createFixtureRepo();
    cleanups.push(be.cleanup, fe.cleanup);
    const worktreeRoot = await mkdtemp(join(tmpdir(), "orch-tb-wt-"));
    cleanups.push(() => rm(worktreeRoot, { recursive: true, force: true }));
    const config = loadConfig({
      DATABASE_URL: "postgres://review:review@localhost:5433/review",
      WORKTREE_ROOT: worktreeRoot,
      EMBEDDING_PROVIDER: "fake",
      REPOS_JSON: JSON.stringify([
        { id: "be", role: "backend", localPath: be.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/backend" },
        { id: "fe", role: "frontend", localPath: fe.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/frontend" },
      ]),
      ...(toolboxPath ? { TOOLBOX_LOCAL_PATH: toolboxPath } : { TOOLBOX_CONTEXT_ENABLED: "false" }),
    });
    return { config, worktreeRoot };
  }

  async function recordingClaude(outFile: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "rev-claude-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "claude");
    const fixture = new URL("../fixtures/claude/success-no-findings.json", import.meta.url).pathname;
    await writeFile(
      path,
      `#!/bin/sh\n{ for a in "$@"; do printf 'ARG:%s\\n' "$a"; done; echo STDIN; cat; } > '${outFile}'\ncat '${fixture}'\n`,
    );
    const { chmod } = await import("node:fs/promises");
    await chmod(path, 0o755);
    return path;
  }

  async function review(config: ReturnType<typeof loadConfig>, claude: string, reviewId: string) {
    const { runReview } = await import("../src/review.js");
    return runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId },
      {
        config,
        requireDb: false,
        claudeCliPath: claude,
        mcpServerCommand: "echo",
        mcpServerArgs: ["mcp"],
        getPrBranches: async () => ({ primaryBranch: "feature/ABC-123", targetBranch: "develop", headRef: "feature/ABC-123" }),
        listRemoteBranches: async (repoPath) => {
          const { stdout } = await execa("git", ["branch", "-r"], { cwd: repoPath });
          return stdout.split("\n").map((l) => l.trim()).filter(Boolean);
        },
        listToolboxPulls: async () => [],
      },
    );
  }

  it("adds the toolbox worktree to --add-dir and the prompt, and cleans it up", async () => {
    const root = await mkdtemp(join(tmpdir(), "toolbox-fixture-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bare = join(root, "remote.git");
    const clone = join(root, "ososerp-toolbox");
    await execa("git", ["init", "--bare", bare]);
    const seed = join(root, "seed");
    await mkdir(seed);
    await git(seed, ["init"]);
    await git(seed, ["config", "user.email", "t@example.com"]);
    await git(seed, ["config", "user.name", "T"]);
    await writeFile(join(seed, "Menus.cs"), "menu\n");
    await git(seed, ["add", "."]);
    await git(seed, ["commit", "-m", "init"]);
    await git(seed, ["branch", "-M", "release/0.14"]);
    await git(seed, ["remote", "add", "origin", bare]);
    await git(seed, ["push", "origin", "release/0.14"]);
    await execa("git", ["clone", bare, clone]);

    const { config, worktreeRoot } = await setup(clone);
    const out = join(root, "claude-call.txt");
    const result = await review(config, await recordingClaude(out), "rev-tb");
    expect(result.status).toBe("completed");
    const { readFile } = await import("node:fs/promises");
    const call = await readFile(out, "utf8");
    const tbPath = join(worktreeRoot, "rev-tb", "toolbox");
    expect(call).toContain(`ARG:--add-dir\nARG:${tbPath}`);
    expect(call).toContain(`Toolbox worktree: ${tbPath}`);
    expect(call).toContain("Before reporting a translation key");
    await expect(access(join(worktreeRoot, "rev-tb"))).rejects.toThrow();
    const wts = await execa("git", ["worktree", "list"], { cwd: clone });
    expect(wts.stdout.trim().split("\n")).toHaveLength(1);
  });

  it("completes and tells the reviewer not to claim missing keys when the clone is missing", async () => {
    const { config } = await setup("/nonexistent/ososerp-toolbox");
    const dir = await mkdtemp(join(tmpdir(), "tb-out-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const out = join(dir, "call.txt");
    const result = await review(config, await recordingClaude(out), "rev-tb-missing");
    expect(result.status).toBe("completed");
    const { readFile } = await import("node:fs/promises");
    const call = await readFile(out, "utf8");
    expect(call).toContain("Toolbox reference unavailable");
    expect(call).toContain("do not report translation keys");
    expect(call).not.toContain("ARG:--add-dir\nARG:/nonexistent");
  });
});
