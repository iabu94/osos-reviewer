# Onboard `ososerp-app` with ticket-based companion pairing

## Intent

Review PRs on `pbsgears/ososerp-app` (job portal, Angular) like the other two repos, and let a backend PR on `ososerp` be reviewed against whichever frontend is part of the same ticket. `ososerp` serves the job portal through `JobPortal/JobPortal.Web.Api`.

Ticket numbers in commit subjects since 2026-06-01: 31 touch `ososerp-app`, 15 of those also touch `ososerp`, and 6 of those 15 also touch `ososerp-web`.

## Goals

- `ososerp-app` PRs are reviewed with `ososerp` as companion.
- An `ososerp` PR checks out **every** frontend that has a remote branch for its ticket.

## Non-goals

- Pairing more than one repo for frontend PRs: they keep `ososerp` as their only companion.
- Choosing a frontend by which API files the PR changes.
- Per-repo fallback branches. `COMPANION_FALLBACK_BRANCH` stays global.

## Anti-goals

- A backend PR with no ticket branch in any frontend must behave as it does today.
- A ticket spanning both frontends must not silently drop one.

## Approaches

1. **Config only.** No code change. Backend PRs would never check out `ososerp-app`.
2. **Ticket-based pairing (picked).** Backend PRs follow the ticket branch. Needs the review to handle more than one companion.

## Behaviour

| PR repo | Ticket branch found in | Companions checked out |
|---|---|---|
| `ososerp` | web only | web, on the ticket branch |
| `ososerp` | app only | app, on the ticket branch |
| `ososerp` | both | web and app, each on its ticket branch |
| `ososerp` | neither | web, on the fallback branch |
| `ososerp-web` or `ososerp-app` | any | `ososerp` (ticket branch, else fallback) |

"Neither" uses the first configured repo of the opposite role, so `ososerp-web` must stay listed before `ososerp-app` in `REPOS_JSON`.

"Both" is a proposal: the alternative is to pick one frontend, which is less work but misses the other in 6 of the 15 shared tickets.

## Code changes

- `packages/orchestrator/src/review.ts`: resolve a list of companions; create a worktree and PR delta index for each; pass all worktrees to Claude.
- Fetch each candidate companion repo **before** listing its branches. Today the fetch happens afterwards, so a newly pushed ticket branch is missed. A failed fetch fails the review.
- `packages/shared/src/types.ts`: `ReviewMetadata` carries a list of companions (repo id, branch, fallback flag, reason, head SHA) in place of the single `companion*` fields.
- `packages/orchestrator/src/prompt.ts` and `large-review/prompts.ts`: list every companion and its worktree.
- `packages/orchestrator/src/large-review/index.ts`: include all companion repo ids in retrieval.
- Tests for each row of the table above. README updated.

## Setup

1. Add to `REPOS_JSON`, after the `fe` entry: `{"id":"app","role":"frontend","localPath":"C:\\D\\REVIEW\\ososerp-app","defaultBaseBranch":"version/0.14.0","githubRepo":"pbsgears/ososerp-app"}`.
2. Check out and update `version/0.14.0` in `ososerp-app` (currently on `version/0.13.0`); indexing reads the working tree.
3. `npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id app`.
4. Confirm `GITHUB_TOKEN` can read and comment on `pbsgears/ososerp-app`.
5. Restart the API.

## Left to the builder

Function names, the shape of the companion list, and how the prompt lines are worded.
