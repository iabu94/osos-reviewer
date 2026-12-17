# Onboard ososerp-app with Ticket-Based Companion Pairing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Review `ososerp-app` PRs, and have backend PRs check out every frontend that has a branch for the PR's ticket.

**Architecture:** A pure selection function in `git-manager` picks companions from all opposite-role repos. `runReview` fetches those repos, creates a worktree and PR index per selected companion, and carries them as `metadata.companions`, which the prompts and clustered review read.

**Tech Stack:** TypeScript (ESM, npm workspaces), Vitest, execa, zod.

**Spec:** `docs/superpowers/specs/2026-12-10-onboard-ososerp-app-design.md`

## Global Constraints

- Node.js 22+, npm 10+. No new dependencies.
- A backend PR with no ticket branch in any frontend uses the first configured frontend on `COMPANION_FALLBACK_BRANCH`, as today.
- A ticket spanning both frontends must check out both. A failed companion fetch fails the review.
- Frontend PRs keep the single backend companion.
- `REPOS_JSON` order: `be`, `fe`, `app`.
- Stage log strings `review stage: resolve companion branch` and `review stage: create companion worktree` stay unchanged.
- Baseline before any change: orchestrator tests 110 passed, 15 skipped (DB-backed). `npm run typecheck -w @osos-reviewer/orchestrator` already fails with 3 errors (2 in `src/github-pr.ts`, 1 in `src/teams-runtime.ts`). Do not fix them here; add no new ones.
- `tests/review.test.ts` takes about 3 minutes on Windows.

## Review Focus

1. A ticket branch pushed since the clone's last fetch is still found (Task 2).
2. A frontend whose fetch fails makes the review fail and clean up, not silently drop it (Task 2).
3. A frontend PR with two frontends configured checks out only the backend (Task 2).
4. A clustered large review loads the PR graph for every companion (Task 2).
5. A branch for `ABC-1234` in one frontend is not matched to ticket `ABC-123` (Task 1).

---

### Task 1: Companion selection and fetch in git-manager

**Files:**
- Modify: `packages/git-manager/src/companion.ts`, `packages/git-manager/src/worktree.ts`, `packages/git-manager/src/index.ts`
- Test: `packages/git-manager/tests/companion.test.ts`

**Interfaces:**
- Consumes: `resolveCompanionBranch({ branches, ticketId, fallbackBranch })`.
- Produces (both exported from `@osos-reviewer/git-manager`):
  - `selectCompanions<T>(input: { candidates: Array<{ repo: T; branches: string[] }>; ticketId: string; fallbackBranch: string }): Array<{ repo: T; branch: string; usedFallback: boolean; reason: string }>`
  - `fetchOrigin(repoPath: string): Promise<void>`

- [ ] **Step 1: Create the branch and commit the spec and plan**

```bash
git checkout -b feat/companion-pairing
git add docs/superpowers/specs/2026-12-10-onboard-ososerp-app-design.md docs/superpowers/plans/2026-12-10-onboard-ososerp-app.md
git commit -m "docs: design and plan for onboarding ososerp-app"
```

- [ ] **Step 2: Write the failing tests** (append to `companion.test.ts`, add `selectCompanions` to the import)

```ts
describe("selectCompanions", () => {
  const base = { ticketId: "ABC-123", fallbackBranch: "origin/develop" };
  const hit = ["origin/develop", "origin/feature/ABC-123"];
  const miss = ["origin/develop", "origin/feature/ABC-1234"];
  const pick = (fe: string[], app: string[]) =>
    selectCompanions({
      ...base,
      candidates: [
        { repo: "fe", branches: fe },
        { repo: "app", branches: app },
      ],
    }).map((c) => [c.repo, c.branch, c.usedFallback, c.reason]);

  it("picks only the repo with a ticket branch", () => {
    expect(pick(hit, miss)).toEqual([["fe", "origin/feature/ABC-123", false, "ticket_match"]]);
    expect(pick(miss, hit)).toEqual([["app", "origin/feature/ABC-123", false, "ticket_match"]]);
  });

  it("picks every repo with a ticket branch, in candidate order", () => {
    expect(pick(hit, hit).map((c) => c[0])).toEqual(["fe", "app"]);
  });

  it("falls back to the first candidate when none matches", () => {
    expect(pick(miss, miss)).toEqual([["fe", "origin/develop", true, "no_ticket_branch"]]);
  });

  it("returns nothing for no candidates", () => {
    expect(selectCompanions({ ...base, candidates: [] })).toEqual([]);
  });
});
```

- [ ] **Step 3: Run to verify failure**

Run: `npm test -w @osos-reviewer/git-manager -- companion`
Expected: FAIL, `selectCompanions is not a function`.

- [ ] **Step 4: Implement**

`selectCompanions` goes in `companion.ts`: resolve each candidate with `resolveCompanionBranch`, return those with `usedFallback: false`; if there are none, return the first candidate's fallback resolution.

`fetchOrigin` goes in `worktree.ts`: move the existing `git fetch --prune origin` call (same `GIT_TERMINAL_PROMPT: "0"` and 60 s timeout) into it, and have `createWorktree` call it when `fetch !== false`. Export both from `index.ts`.

- [ ] **Step 5: Run to verify pass**

Run: `npm test -w @osos-reviewer/git-manager`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add packages/git-manager
git commit -m "feat(git-manager): select all ticket-matching companions"
```

---

### Task 2: Multiple companions through the review

One commit: replacing the `companion*` metadata fields breaks every consumer at once.

**Files:**
- Modify: `packages/shared/src/types.ts`, `packages/shared/src/index.ts`
- Modify: `packages/orchestrator/src/review.ts`, `src/prompt.ts`, `src/large-review/index.ts`, `src/large-review/prompts.ts`
- Test: `packages/orchestrator/tests/review.test.ts`, `tests/prompt.test.ts`, `tests/large-review/{helpers.ts,index.test.ts,prompts.test.ts}`

**Interfaces:**
- Consumes: `selectCompanions`, `fetchOrigin` from Task 1.
- Produces, in `@osos-reviewer/shared`:

```ts
export interface CompanionRef {
  repoId: string;
  branch: string;
  usedFallback: boolean;
  reason: string;
  worktreePath: string;
  headSha: string;
}
```

  `ReviewMetadata` gains `companions: CompanionRef[]` and loses `companionRepoId`, `companionBranch`, `companionUsedFallback`, `companionReason`, `companionHeadSha`.
- `buildReviewPrompt`, `buildClusterPrompt` and `reviewLarge` lose their `companionWorktree` parameter; they read `metadata.companions`.

- [ ] **Step 1: Update existing tests to the new shape**

- `helpers.ts` metadata: `companions: [{ repoId: "c", branch: "cb", usedFallback: false, reason: "r", worktreePath: "/wt/c", headSha: "s2" }]`.
- `prompt.test.ts` `minimalMetadata`: `companions: [{ repoId: "fe", branch: "feature/ABC-123", usedFallback: false, reason: "ticket_branch", worktreePath: "/tmp/c", headSha: "bbb222" }]`. Expect `Companion worktree (fe): /tmp/c`; the `Companion:` line is unchanged.
- Remove every `companionWorktree:` argument.
- `review.test.ts`: `metadata.companionX` assertions become `metadata.companions` assertions. The fallback test expects `[expect.objectContaining({ repoId: "fe", usedFallback: true, reason: "no_ticket_branch", branch: "origin/develop" })]`.

- [ ] **Step 2: Write the failing tests**

In `prompt.test.ts`:

```ts
it("lists every companion with its worktree", () => {
  const prompt = buildReviewPrompt({
    request: { prUrl: "https://github.com/acme/be/pull/1", reviewId: "rev1" },
    metadata: {
      ...minimalMetadata,
      companions: [
        ...minimalMetadata.companions,
        { repoId: "app", branch: "origin/x", usedFallback: false, reason: "ticket_match", worktreePath: "/tmp/app", headSha: "ccc" },
      ],
    },
    diff: "+x\n",
    primaryWorktree: "/tmp/p",
    backendRepoIds: ["be"],
    frontendRepoIds: ["fe", "app"],
  });
  expect(prompt).toContain("Companion worktree (fe): /tmp/c");
  expect(prompt).toContain("Companion worktree (app): /tmp/app");
  expect(prompt).toContain("Companion: app @ origin/x (fallback=false, reason=ticket_match)");
});
```

Add the same three assertions to `large-review/prompts.test.ts` for `buildClusterPrompt` (its first companion is `c` at `/wt/c`).

In `large-review/index.test.ts`:

```ts
it("loads the PR graph for the primary and every companion", async () => {
  const query = vi.fn(async () => ({ rows: [] }));
  const runClaude = vi.fn(async () => ok(successFinding));
  const { input } = baseInput(runClaude);
  await reviewLarge({
    ...input,
    pool: { query } as unknown as Pool,
    metadata: { ...metadata, companions: [...metadata.companions, { ...metadata.companions[0]!, repoId: "app" }] },
  });
  expect(query.mock.calls[0]).toEqual([expect.any(String), ["r1", ["p", "c", "app"]]]);
});
```

In `review.test.ts`, extend `setupPair` to `setupPair({ withApp: true })`, which adds a third fixture repo `{ id: "app", role: "frontend", githubRepo: "acme/app" }` after `fe` and returns it as `app`. Then:

| Test name | Setup | Assertions |
|---|---|---|
| `backend PR checks out every frontend with a ticket branch` | `requireDb: true` with `mockPoolDeps()`, fake `runClaude` | companion ids `["fe","app"]`; `indexPrDelta` repo ids sorted `["app","be","fe"]`; `runClaude` opts `addDirs` has 2 paths equal to the companions' `worktreePath`; review dir removed |
| `frontend PR checks out only the backend` | `prUrl` `.../acme/app/pull/1` | companion ids `["be"]` |
| `finds a ticket branch pushed since the last fetch` | in `app.repoPath`: `git update-ref -d refs/remotes/origin/feature/ABC-123` | companion ids `["fe","app"]` |
| `fails when a companion repo cannot be fetched` | in `app.repoPath`: `git remote set-url origin <nonexistent path>` | `status: "failed"`, `error.code: "review_error"`; review dir removed |

- [ ] **Step 3: Run to verify failure**

Run: `npm test -w @osos-reviewer/orchestrator`
Expected: FAIL in the updated and new tests (`metadata.companions` undefined).

- [ ] **Step 4: Implement**

- `types.ts`: apply the interface change; export `CompanionRef` from `shared/src/index.ts`.
- `review.ts`:
  - Replace `findCompanionRepo` with `findCompanionRepos(config: AppConfig, primaryId: string): RepoConfig[]` (all opposite-role repos in config order; throw the existing `UnknownRepositoryError` when empty).
  - Under the "resolve companion branch" log: for each candidate, `fetchOrigin` then `listRemoteBranches`; pass the results to `selectCompanions`. `resolveCompanionBranch` and its `TicketUnresolvedError` catch go away (`ticketId` is already checked).
  - Create one worktree per selection with `fetch: false`, pushing each onto `created` as soon as it exists so cleanup covers partial failure.
  - Index the primary plus every companion (companion `targetBranch` stays its `defaultBaseBranch`).
  - `addDirs` is every companion `worktreePath`.
- `prompt.ts` and `large-review/prompts.ts`: one `Companion worktree (<repoId>): <path>` line per companion where the old worktree line was, and one `Companion: ...` line per companion where that line was.
- `large-review/index.ts`: `repoIds: [metadata.primaryRepoId, ...metadata.companions.map((c) => c.repoId)]`.

- [ ] **Step 5: Verify**

Run: `npm test -w @osos-reviewer/orchestrator`
Expected: no failures.

Run: `npm run typecheck -w @osos-reviewer/orchestrator`
Expected: only the 3 baseline errors.

Search `packages`, `apps`, `scripts` for `companionRepoId|companionWorktree|companionHeadSha`.
Expected: no matches.

- [ ] **Step 6: Commit**

```bash
git add packages/shared packages/orchestrator
git commit -m "feat(orchestrator): pair backend PRs with every ticket-matching frontend"
```

---

### Task 3: Document pairing

**Files:**
- Modify: `README.md`, `.env.example`

- [ ] **Step 1: README**

Add a `## Companion repos` section before `## Local CLI review` covering: the pairing table from the spec, that config order decides the fallback frontend, that companion repos are fetched before matching, and the three onboarding commands for a new repo (add to `REPOS_JSON`, check out its base branch, run `index-baseline`).

- [ ] **Step 2: `.env.example`**

Above `REPOS_JSON` add: `# Order matters: the first repo of the opposite role is the fallback companion.`

- [ ] **Step 3: Commit**

```bash
git add README.md .env.example
git commit -m "docs: describe companion pairing"
```

---

### Task 4: Onboard ososerp-app on this machine

Local setup only; nothing to commit. `.env` is gitignored and holds secrets: do not print it.

- [ ] **Step 1: Update the app clone**

In `C:\D\REVIEW\ososerp-app`, confirm `git status --short` is empty (stop and ask if not), then `git fetch origin`, `git checkout version/0.14.0`, `git pull --ff-only`.

- [ ] **Step 2: Add the repo to `REPOS_JSON`** in `.env`, after the `fe` entry:

```json
{"id":"app","role":"frontend","localPath":"C:\\D\\REVIEW\\ososerp-app","defaultBaseBranch":"version/0.14.0","githubRepo":"pbsgears/ososerp-app"}
```

- [ ] **Step 3: Check the GitHub token can see the repo**

```bash
node --env-file=.env -e "fetch('https://api.github.com/repos/pbsgears/ososerp-app',{headers:{Authorization:'Bearer '+process.env.GITHUB_TOKEN}}).then(async r=>console.log(r.status,(await r.json()).permissions))"
```

Expected: `200`. A `404` means the token needs this repo added. Comment permission is only proven by the first real review.

- [ ] **Step 4: Build the baseline index**

```bash
docker compose up -d
npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id app
```

Expected: a JSON report with files parsed greater than 0 and no failed files. Report any failed files.

- [ ] **Step 5: Restart and try it**

Restart `npm start`. Ask the user to mention ReviewBot with an open `ososerp-app` PR in Teams; this posts to GitHub and uses Claude, so the user triggers it.
