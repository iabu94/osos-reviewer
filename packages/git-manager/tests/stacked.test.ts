import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { findStackParent, type OpenPull } from "../src/stacked.js";
import { focusedDiff, listChangedFiles } from "../src/diff.js";

type Repo = {
  root: string;
  work: string;
  sha: (ref: string) => Promise<string>;
  commit: (file: string, content: string, message: string) => Promise<string>;
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execa("git", args, { cwd });
  return stdout.trim();
}

/** Bare remote + clone, base branch "sprint". */
async function createRepo(): Promise<Repo> {
  const root = await mkdtemp(join(tmpdir(), "stacked-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, "remote.git");
  const work = join(root, "clone");
  await execa("git", ["init", "--bare", "-b", "sprint", bare]);
  await execa("git", ["clone", bare, work]);
  await git(work, ["config", "user.email", "t@example.com"]);
  await git(work, ["config", "user.name", "T"]);
  await git(work, ["checkout", "-b", "sprint"]);
  await writeFile(join(work, "base.txt"), "base\n");
  await git(work, ["add", "."]);
  await git(work, ["commit", "-m", "base"]);
  await git(work, ["push", "origin", "sprint"]);
  return {
    root,
    work,
    sha: (ref) => git(work, ["rev-parse", ref]),
    commit: async (file, content, message) => {
      await writeFile(join(work, file), content);
      await git(work, ["add", "."]);
      await git(work, ["commit", "-m", message]);
      return git(work, ["rev-parse", "HEAD"]);
    },
  };
}

function pull(number: number, headRef: string, headSha: string, extra: Partial<OpenPull> = {}): OpenPull {
  return {
    number,
    draft: false,
    headRef,
    headSha,
    baseRef: "sprint",
    updatedAt: "2026-12-20T00:00:00Z",
    ...extra,
  };
}

/** Checks out the PR head detached, like a review worktree. */
async function checkout(repo: Repo, ref: string): Promise<void> {
  await git(repo.work, ["checkout", "--detach", ref]);
}

describe("findStackParent", () => {
  it("returns null for a non-stacked PR", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "feat/a"]);
    const head = await repo.commit("a.txt", "a\n", "a");
    await git(repo.work, ["checkout", "sprint"]);
    await git(repo.work, ["checkout", "-b", "feat/other"]);
    const other = await repo.commit("o.txt", "o\n", "o");
    await checkout(repo, head);

    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 10,
      pulls: [pull(10, "feat/a", head), pull(11, "feat/other", other)],
    });
    expect(parent).toBeNull();
  });

  it("finds a single-level stack parent (#16567 -> #16574)", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "feat/16567"]);
    const p = await repo.commit("p.txt", "parent\n", "parent");
    await git(repo.work, ["push", "origin", "feat/16567"]);
    await git(repo.work, ["checkout", "-b", "feat/16574"]);
    const head = await repo.commit("c.txt", "child\n", "child");
    await checkout(repo, head);

    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 16574,
      pulls: [pull(16567, "feat/16567", p), pull(16574, "feat/16574", head)],
    });
    expect(parent).toEqual({
      parentPrNumber: 16567,
      parentBranch: "feat/16567",
      parentHeadSha: p,
      originalBaseBranch: "sprint",
      commitsAhead: 1,
    });

    const scoped = await focusedDiff({ worktreePath: repo.work, targetBranch: "sprint", baseSha: p });
    const full = await focusedDiff({ worktreePath: repo.work, targetBranch: "sprint" });
    expect(scoped).toContain("c.txt");
    expect(scoped).not.toContain("p.txt");
    expect(full).toContain("p.txt");
    expect(
      await listChangedFiles({ worktreePath: repo.work, targetBranch: "sprint", baseSha: p }),
    ).toEqual({ addedOrModified: ["c.txt"], deleted: [] });
  });

  it("picks the closest ancestor in a multi-level stack (#7030 -> #7167 -> #7500 -> #7503)", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "s1"]);
    const s1 = await repo.commit("s1.txt", "1\n", "s1");
    await git(repo.work, ["checkout", "-b", "s2"]);
    const s2 = await repo.commit("s2.txt", "2\n", "s2");
    await git(repo.work, ["checkout", "-b", "s3"]);
    const s3 = await repo.commit("s3.txt", "3\n", "s3");
    await git(repo.work, ["checkout", "-b", "s4"]);
    await repo.commit("s4a.txt", "4a\n", "s4a");
    const head = await repo.commit("s4b.txt", "4b\n", "s4b");
    await checkout(repo, head);

    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 7503,
      pulls: [
        pull(7503, "s4", head),
        pull(7030, "s1", s1),
        pull(7500, "s3", s3),
        pull(7167, "s2", s2),
      ],
    });
    expect(parent?.parentPrNumber).toBe(7500);
    expect(parent?.commitsAhead).toBe(2);
  });

  it("breaks ties on equal distance by most recently updated, then highest number", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "p"]);
    const p = await repo.commit("p.txt", "p\n", "p");
    await git(repo.work, ["checkout", "-b", "c"]);
    const head = await repo.commit("c.txt", "c\n", "c");
    await checkout(repo, head);
    const pulls = [
      pull(20, "p", p, { updatedAt: "2026-12-01T00:00:00Z" }),
      pull(21, "p-copy", p, { updatedAt: "2026-12-05T00:00:00Z" }),
      pull(22, "p-copy2", p, { updatedAt: "2026-12-05T00:00:00Z" }),
    ];
    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 30,
      pulls,
    });
    expect(parent?.parentPrNumber).toBe(22);
  });

  it("ignores an unrelated open PR on the same base, and a PR that is stacked on top of the current PR", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "feat/a"]);
    await repo.commit("a.txt", "a\n", "a");
    const head = await repo.commit("a2.txt", "a2\n", "a2");
    await git(repo.work, ["checkout", "-b", "feat/unrelated", "origin/sprint"]);
    const unrelated = await repo.commit("u.txt", "u\n", "u");
    await git(repo.work, ["checkout", "-b", "feat/child", head]);
    const child = await repo.commit("ch.txt", "ch\n", "ch");
    await checkout(repo, head);

    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 1,
      pulls: [
        pull(2, "feat/unrelated", unrelated),
        pull(3, "feat/child", child),
        pull(4, "feat/a", head, { baseRef: "develop" }),
      ],
    });
    expect(parent).toBeNull();
  });

  it("ignores an open PR whose head is identical to the current head, and the current PR itself", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "feat/a"]);
    const head = await repo.commit("a.txt", "a\n", "a");
    await checkout(repo, head);
    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 1,
      pulls: [pull(1, "feat/a", head), pull(2, "feat/a-dup", head)],
    });
    expect(parent).toBeNull();
  });

  it("ignores a candidate at the base merge-base", async () => {
    const repo = await createRepo();
    const base = await repo.sha("origin/sprint");
    await git(repo.work, ["checkout", "-b", "feat/a"]);
    const head = await repo.commit("a.txt", "a\n", "a");
    await checkout(repo, head);
    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 1,
      pulls: [pull(2, "old", base)],
    });
    expect(parent).toBeNull();
  });

  it("still scopes when the base branch advanced after the stack was created", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "p"]);
    const p = await repo.commit("p.txt", "p\n", "p");
    await git(repo.work, ["checkout", "-b", "c"]);
    const head = await repo.commit("c.txt", "c\n", "c");
    await git(repo.work, ["checkout", "sprint"]);
    await repo.commit("later.txt", "later\n", "later");
    await git(repo.work, ["push", "origin", "sprint"]);
    await git(repo.work, ["fetch", "origin"]);
    await checkout(repo, head);
    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 2,
      pulls: [pull(1, "p", p)],
    });
    expect(parent?.parentPrNumber).toBe(1);
  });

  it("rejects a candidate from an unrelated history", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "--orphan", "orphan"]);
    await git(repo.work, ["rm", "-rf", "."]);
    const orphan = await repo.commit("orphan.txt", "o\n", "orphan");
    await git(repo.work, ["checkout", "-f", "sprint"]);
    await git(repo.work, ["checkout", "-b", "feat/a"]);
    const head = await repo.commit("a.txt", "a\n", "a");
    await checkout(repo, head);
    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 1,
      pulls: [pull(2, "orphan", orphan)],
    });
    expect(parent).toBeNull();
  });

  it("accepts a draft PR as stack parent", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "p"]);
    const p = await repo.commit("p.txt", "p\n", "p");
    await git(repo.work, ["checkout", "-b", "c"]);
    const head = await repo.commit("c.txt", "c\n", "c");
    await checkout(repo, head);
    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 2,
      pulls: [pull(1, "p", p, { draft: true })],
    });
    expect(parent?.parentPrNumber).toBe(1);
  });

  it("skips a candidate whose head cannot be fetched and reports it", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "p"]);
    const p = await repo.commit("p.txt", "p\n", "p");
    await git(repo.work, ["checkout", "-b", "c"]);
    const head = await repo.commit("c.txt", "c\n", "c");
    await checkout(repo, head);
    const errors: number[] = [];
    const parent = await findStackParent({
      worktreePath: repo.work,
      baseBranch: "sprint",
      headSha: head,
      currentPrNumber: 2,
      pulls: [pull(9, "gone", "0123456789abcdef0123456789abcdef01234567"), pull(1, "p", p)],
      onCandidateError: (c) => errors.push(c.number),
    });
    expect(errors).toEqual([9]);
    expect(parent?.parentPrNumber).toBe(1);
  });

  it("throws when the base branch cannot be resolved (caller fails open)", async () => {
    const repo = await createRepo();
    await git(repo.work, ["checkout", "-b", "c"]);
    const head = await repo.commit("c.txt", "c\n", "c");
    await expect(
      findStackParent({
        worktreePath: repo.work,
        baseBranch: "does-not-exist",
        headSha: head,
        currentPrNumber: 2,
        pulls: [],
      }),
    ).rejects.toThrow();
  });
});
