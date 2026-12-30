# OSOS Reviewer

Teams-triggered, token-efficient cross-repository code review orchestrator (Centroniz). A Microsoft Teams mention with a GitHub PR URL runs a focused review across backend (.NET) and frontend (Angular) repos via Claude Code, MCP tools, Postgres/pgvector indexes, and Adaptive Card replies.

Phases 1–6 are implemented: foundation, document RAG, code intelligence, MCP review tools, structured Claude review, and Teams webhook delivery.

## Architecture

```text
Microsoft Teams (ReviewBot mention + PR URL)
      |
      v
Nest HTTP host (@osos-reviewer/api)  --HMAC-->  202 accepted
      |  (handlers from @osos-reviewer/teams)
      v
Review worker (@osos-reviewer/orchestrator)
      |
      +-- resolve PR branches (GitHub API)
      +-- Git worktrees + focused diff (@osos-reviewer/git-manager)
      +-- PR delta code index (@osos-reviewer/code-intel)
      +-- Claude Code headless (claude -p, structured JSON)
      |         |
      |         v
      |   MCP tools (@osos-reviewer/mcp-server)
      |     trace_fe_be_integration
      |     trace_symbol_impact
      |     check_reusability
      |     get_coding_standards  <-- knowledge RAG (@osos-reviewer/knowledge)
      |
      +-- Adaptive Card reply to Teams thread
      +-- PostgreSQL + pgvector (@osos-reviewer/db)
```

Local CLI reviews skip Teams and call the same `runReview` path directly. `npm start` boots the Nest Teams app (`@osos-reviewer/api`).

## Prerequisites

- Node.js 22+
- npm 10+
- Docker (Postgres, Ollama/EmbeddingGemma; optional ngrok tunnel)
- Claude Code CLI (`claude`) on the **host** for live reviews — use Claude Pro via `claude auth login` (do **not** set `ANTHROPIC_API_KEY`)
- For smoke without embeddings: `EMBEDDING_PROVIDER=fake`

## Setup (hybrid: Docker deps + local API)

The Nest API, orchestrator, git worktrees, and Claude Code run on the host. Docker provides Postgres, Ollama (EmbeddingGemma), and optionally ngrok.

```bash
npm install
cp .env.example .env   # edit REPOS_JSON / paths; REPOS_JSON is single-quoted JSON
# Set NGROK_AUTHTOKEN in .env if you will use the tunnel profile
claude auth login                     # once, Claude Pro on this machine
npm start                             # starts db, ollama and ngrok, then the Nest Teams app on :3080
```

`npm start` first runs a `prestart` script: it waits for Postgres to be healthy, then runs `npm run up` (the whole Compose stack, including the `tunnel` profile; `ollama-init` pulls embeddinggemma). Docker must be running, and the public ngrok tunnel opens on every start (it needs `NGROK_AUTHTOKEN`). To start only the API, use `npm run start:teams -w @osos-reviewer/api`. To start only db + ollama, use `docker compose up -d`.

The Nest Teams app and orchestrator CLI load `.env` via `tsx --env-file=../../.env`. Knowledge ingest and code-intel `index-baseline` load the repo-root `.env` via `dotenv`.

| Service | Host port | Notes |
|---------|-----------|--------|
| Postgres (`db`) | **5433** | Avoids clashing with a local Postgres on 5432 |
| Ollama | **11434** | OpenAI-compatible base `http://localhost:11434/v1`, model `embeddinggemma` (768-d) |
| ngrok | **4040** (inspector) | Fixed HTTPS: `https://primarily-live-stag.ngrok-free.app` → host `:3080`. Point Teams at `…/teams-hook` |
| Nest API | **3080** | Local only; ngrok uses `host.docker.internal:3080` (Docker Desktop / `host-gateway`) |

Create the test database when running DB-backed suites:

```bash
docker compose exec db psql -U review -c 'CREATE DATABASE review_test;'
export TEST_DATABASE_URL=postgres://review:review@localhost:5433/review_test
```

### Windows: enable symlinks for Claude Code skills

Project skills under `.claude/skills/` are git symlinks to `.agents/skills/`. With git's Windows default (`core.symlinks=false`) they check out as plain text files, and Claude Code won't list them under `/`. Enable Windows Developer Mode (or run git as admin), then re-checkout:

```powershell
git config core.symlinks true
Remove-Item .claude\skills\updating-knowledge-base
git checkout -- .claude/skills/updating-knowledge-base
```

Restart the Claude Code session afterwards. Repeat for any other skill under `.claude/skills/`.

Smoke embeddings against Ollama:

```bash
curl -s http://localhost:11434/v1/embeddings \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer ollama' \
  -d '{"model":"embeddinggemma","input":"hello","dimensions":768}'
```

## Environment

| Variable | Default / notes |
|----------|-----------------|
| `DATABASE_URL` | required — e.g. `postgres://review:review@localhost:5433/review` |
| `TEST_DATABASE_URL` | tests only; must differ from `DATABASE_URL` (suites truncate tables) |
| `WORKTREE_ROOT` | required — worktree parent directory |
| `REPOS_JSON` | required — single-quoted JSON array of repo configs (`id`, `role`, `localPath`, `defaultBaseBranch`, optional `githubRepo`) |
| `CLAUDE_CLI_PATH` | `claude` — host binary; authenticate with Pro (`claude auth login`), leave `ANTHROPIC_API_KEY` unset |
| `COMPANION_FALLBACK_BRANCH` | `origin/develop` |
| `STACKED_PR_SCOPING` | `true` (set `false` to always diff against the PR base branch) |
| `SKIP_BRANCH_SYNC_PRS` | `true` (set `false` to review branch-sync / promotion chore PRs in `POST /github-hook`) |
| `SKIP_BRAIN_DOCS_PRS` | `true` — skip docs-only PRs whose changed files are all under the top-level `Brain/` folder, before any Claude call (webhook and `runReview`); set `false` to review them |
| `REVIEW_TIMEOUT_MS` | `120000` |
| `REQUIRE_DB` | `false` — set `true` for PR delta indexing during reviews |
| `KNOWLEDGE_BASE_PATH` | `knowledge-base` (relative to repo root) |
| `EMBEDDING_PROVIDER` | `openai_compatible` or `fake` |
| `EMBEDDING_BASE_URL` | `http://localhost:11434/v1` (Ollama in Compose); or any OpenAI-compatible base |
| `EMBEDDING_API_KEY` | required unless provider is `fake` — use `ollama` for local Ollama (ignored by server) |
| `EMBEDDING_MODEL` | `embeddinggemma` (768-d) when using Compose Ollama |
| `REQUIRE_TEAMS` | `false` — `start:teams` forces `true` |
| `TEAMS_WEBHOOK_SECRET` | HMAC secret for inbound webhooks (quote if it contains `=`) |
| `TEAMS_REPLY_FLOW_URL` | Power Automate HTTP URL for Adaptive Card replies (Teams App path) |
| `TEAMS_BOT_APP_ID` / `TEAMS_BOT_PASSWORD` | Bot Connector OAuth alternative (unused when flow URL is set) |
| `TEAMS_WEBHOOK_PORT` | `3080` |
| `GITHUB_TOKEN` | resolves PR head/base via GitHub API (required for Teams path) |
| `GITHUB_WEBHOOK_SECRET` | secret of the GitHub repository webhook for `POST /github-hook`; when unset the endpoint returns `401` for every request |
| `GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY` | `medium` — accepted for compatibility but no longer used for delivery: every finding (any severity) is posted inline, and any finding makes the review `REQUEST_CHANGES` and marks the PR `orp-review:pending` |
| `MAX_CONCURRENT_REVIEWS` | `2` |
| `REVIEW_RETRY_MAX` | `2` |
| `NGROK_AUTHTOKEN` | required only for `docker compose --profile tunnel` |
| `NGROK_DOMAIN` | reserved hostname (default `primarily-live-stag.ngrok-free.app`) |
| `JIRA_BASE_URL` | optional — Jira Cloud site, e.g. `https://your-site.atlassian.net` |
| `JIRA_EMAIL` | optional — Atlassian account email used for Jira API Basic auth |
| `JIRA_API_TOKEN` | optional — Jira API token (secret; never logged) |
| `JIRA_CONTEXT_ENABLED` | enabled when `JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN` are all set; set `false` to disable |
| `JIRA_TIMEOUT_MS` | `8000` — per-issue Jira request timeout |
| `JIRA_MAX_CHARS` | `8000` — maximum size of the Jira context block injected into review prompts |
| `JIRA_PROJECT_KEYS` | optional — comma-separated allowlist of Jira project keys (e.g. `FSC,CM,OOTB,TM,OBPP`); when unset, all non-denied prefixes are allowed |
| `TOOLBOX_CONTEXT_ENABLED` | `true` — set `false` to review without the ososerp-toolbox reference context |
| `TOOLBOX_LOCAL_PATH` | `<parent of the first REPOS_JSON repo>/ososerp-toolbox` — local clone of the toolbox repository |
| `TOOLBOX_GITHUB_REPO` | `pbsgears/ososerp-toolbox` — repository queried for open toolbox PRs |
| `TOOLBOX_FALLBACK_BRANCH` | unset — toolbox branch used when no version can be derived from the PR branches (otherwise the newest `release/X.Y`) |
| `TOOLBOX_MAX_OPEN_PRS` | `3` — maximum related open toolbox PRs checked out per review |
| `TOOLBOX_FETCH_TIMEOUT_MS` | `60000` — timeout for toolbox git fetch operations |

## Test & smoke

```bash
npm test
npm run smoke:phase1   # foundation
npm run smoke:phase2   # document RAG (fake embeddings OK)
npm run smoke:phase3   # code intelligence
npm run smoke:phase4   # MCP tools
npm run smoke:phase5   # Claude structured review (unit fixtures only)
npm run smoke:phase6   # Teams webhook + Adaptive Card path
npm run bench:phase6   # worker timing with fake runReview → bench-phase6-out.json
```

## Companion repos

Each review checks out the PR's repo plus one or more companion repos of the opposite `role`. The ticket id from the PR's head branch picks them:

| PR repo | Ticket branch found in | Companions checked out |
|---|---|---|
| backend | one frontend | that frontend, on the ticket branch |
| backend | several frontends | all of them, each on its ticket branch |
| backend | no frontend | the first configured frontend, on `COMPANION_FALLBACK_BRANCH` |
| frontend | any | the backend (ticket branch, else fallback) |

The order of `REPOS_JSON` decides the fallback companion. Candidate repos are fetched before matching, so a failed fetch fails the review.

To onboard another repo:

1. Add it to `REPOS_JSON` with a unique `id`, its `role`, `localPath`, `defaultBaseBranch` and `githubRepo`.
2. Check out and update its base branch in that clone (indexing reads the working tree).
3. Run `npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id <id>`.

Then check that `GITHUB_TOKEN` can access the repo and restart the API.

## Local CLI review

Configure `REPOS_JSON` with local clones and `githubRepo` values matching the PR host/owner/repo. For CLI-only runs without GitHub API, pass branches explicitly:

```bash
npm run start -w @osos-reviewer/orchestrator -- \
  --pr-url https://github.com/acme/backend/pull/1 \
  --primary-branch feature/ABC-123 \
  --target-branch develop
```

With `REQUIRE_DB=true`, the review indexes changed files as `index_scope = 'pr'` rows tagged with the `reviewId` (baseline rows are never modified). PR rows are always deleted in the lifecycle `finally`.

## Document RAG

Coding standards, architecture, and security docs are ingested into Postgres (pgvector) and served by `get_coding_standards`.

**Knowledge base layout** (`knowledge-base/`, Markdown only):

```text
knowledge-base/
  coding-standards/<technology>/*.md   # angular, dotnet, database, general
  architecture/...
  security/...
```

Category comes from the top-level folder and technology from the sub-folder.

```bash
npm run ingest -w @osos-reviewer/knowledge
```

- Unchanged documents are skipped only when both file content and embedding model match; changing `EMBEDDING_PROVIDER`/`EMBEDDING_MODEL` re-embeds everything.
- If discovery finds zero documents, ingest refuses to delete the existing index. Pass `--force-empty` to clear it intentionally.
- Markdown under unknown top-level folders is skipped with a warning on stderr.

## Code intelligence

`@osos-reviewer/code-intel` indexes symbols and relationships into Postgres (`code_symbols` plus relationship rows, pgvector embeddings).

**Parsers**

- **.NET (`.cs`)**: `tree-sitter` + `tree-sitter-c-sharp` (controllers, services, DTOs, DbContext, validators).
- **Angular (`.ts`)**: TypeScript compiler API (components, services, interfaces/models).

**Baseline index** (default branch; `index_scope = 'baseline'`):

```bash
npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id be
npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id fe
```

Unchanged files (by content hash) are skipped; stale symbols are replaced; deleted files are removed. An indexing error during review fails with `error.code = "index_failed"`.

## MCP review tools

All four MCP tools are live. They read the same Postgres code index and knowledge base, with structured JSON results bounded under 12 000 characters.

| Tool | Purpose |
|------|---------|
| `trace_fe_be_integration` | Cross-repo FE/BE contract mismatches |
| `trace_symbol_impact` | Relationship impact from a seed symbol |
| `check_reusability` | Similar-symbol candidates for reuse review |
| `get_coding_standards` | Document RAG |

**Example arguments**

```json
{ "backendRepoIds": ["be"], "frontendRepoIds": ["fe"] }
```

```json
{ "symbolName": "OrdersController", "repoIds": ["be"], "maxDepth": 2 }
```

```json
{ "query": "list orders from api", "repoIds": ["be"], "limit": 5 }
```

`check_reusability` explanations use **candidate** wording — hints for human review, not proof of duplication. The MCP server lazily initializes Postgres and the embedder from env on the first tool call.

## Claude structured review

The orchestrator builds a structured review prompt (`buildReviewPrompt`), invokes Claude Code headless with `--permission-mode dontAsk`, JSON output, and `REVIEW_OUTPUT_JSON_SCHEMA`, then validates stdout via `parseClaudeReviewOutput`. Successful runs attach `report` and token/duration `diagnostics` on `ReviewResult`; the CLI prints the full JSON payload.

Allowed tools include read-only `Read` plus the four `mcp__review__*` MCP tools; edit/write/bash tools stay disallowed. Phase 5 smoke only runs unit tests (no live invoke / billing).

## Large PRs

The diff is first triaged: noise (lockfiles, snapshots, `*.d.ts`, minified/generated files, `bin/` `obj/` `dist/`, EF migrations, binaries) is dropped and listed in the summary's coverage note. A PR with only noise completes without a Claude call. Small PRs keep the single Claude call (with the filtered diff). When the reviewable diff exceeds either single-pass threshold **and** the PR index is available (`requireDb`), the review is clustered: related files are grouped, each cluster gets one Claude call with a pre-computed context pack (FE/BE integration, impact, reusability, coding standards), and a final merge call writes the summary and may add cross-cluster findings. Failed clusters are retried once. A cluster that hits the per-call `REVIEW_TIMEOUT_MS` is logged (`large-review: cluster … timed out …`) and retried once when a full per-call timeout still fits before `REVIEW_TOTAL_TIMEOUT_MS`: split into two halves of roughly equal diff size (run one after the other, not retried again on timeout), or re-run whole when it has a single file. Clusters that still fail are listed as not reviewed; the review only fails if no cluster succeeds. `metadata.largeReview` records cluster counts (split halves count as clusters).

**Duplicates.** Cluster findings are deduplicated before the merge call: exact duplicates, and the same issue reported a few lines apart in one file with a similar title. The merge call then sees every finding once, with an id (`F1`, `F2`, …), and returns `duplicateGroups` (its own structured-output schema, `MERGE_OUTPUT_JSON_SCHEMA`): groups of findings that share one root cause, e.g. the same missing check reported in a model, a service and a validator. Each group becomes one finding with the highest severity, the content of the most severe member, the best location (a file of this PR with a line), and `Also reported at: …` in its evidence. Groups are only applied for valid ids; findings with the same generic title in different files are never merged without such a group.

**Review guidance.** The single-pass, cluster and merge prompts carry short general checklists: a frontend item on server-side paging (print/export of only the current page, row numbers restarting per page, page index after edit/delete/reload, selections lost across pages or search), a backend checklist (new kinds of rows in existing tables and their other readers, check-then-insert guards without a unique index, new validations that now also apply to drafts or other previously exempt states), and an instruction to report each root cause once.

| Variable | Default | Meaning |
|----------|---------|---------|
| `SINGLE_PASS_MAX_CHARS` | `30000` | Reviewable diff chars above which a PR is clustered |
| `SINGLE_PASS_MAX_FILES` | `25` | Reviewable file count above which a PR is clustered |
| `CLUSTER_MAX_CHARS` | `40000` | Max diff chars per cluster (larger files are truncated at hunk boundaries) |
| `CLUSTER_CONCURRENCY` | `2` | Cluster Claude calls run in parallel |
| `REVIEW_TOTAL_TIMEOUT_MS` | `900000` | Overall deadline; clusters not started by then are reported as not reviewed |
| `LARGE_REVIEW_MAX_CLUSTERS` | `20` | Safety cap; a clustered review that would need more clusters fails before any Claude call (e.g. huge branch-sync PRs) |

## Microsoft Teams webhook

Teams messages that mention **ReviewBot** and include a GitHub pull request URL trigger an asynchronous review.

```bash
npm start
# API only (no Docker or tunnel startup): npm run start:teams -w @osos-reviewer/api
```

| Route | Response |
|-------|-----------|
| `POST /teams-hook` | Teams Outgoing Webhook: `Authorization: HMAC …` → `200` message ack; or `x-review-signature: sha256=…` → `202` `{ reviewId, duplicated, status: "accepted" }` |
| `GET /healthz` | `200` `{ ok: true }` |

**Authentication:** POST bodies use HMAC-SHA256 in `x-review-signature` (`sha256=<hex>` of the raw body, keyed by `TEAMS_WEBHOOK_SECRET`). Invalid signatures return `401`. Parse/validation failures return `400` with `error` and `message`. This is a shared-secret check — not full Microsoft Bot Framework JWT validation (future hardening).

**Behavior:** The webhook returns **202 immediately**; the in-process worker runs `runReview`, builds a compact Adaptive Card (`AI review of owner/repo#n`, PR title, Head / Status / Findings, **Open GitHub review**), and posts it to the originating thread via **Power Automate** (`TEAMS_REPLY_FLOW_URL`) or Bot Connector when bot credentials are set. Detailed findings are posted on the GitHub PR when delivery is enabled. The flow receives JSON with `serviceUrl`, `conversationId`, `activityId`, `replyToId`, `contentType`, and `card`. **Idempotency** uses Teams activity id or a hash of conversation + PR URL (`reviews.idempotency_key`); duplicate terminal reviews return `duplicated: true` without re-running. **Concurrency** is enforced with a semaphore (`MAX_CONCURRENT_REVIEWS`).

## GitHub webhook

GitHub can trigger reviews directly by sending repository webhooks to `POST /github-hook` on the same Nest server as `/teams-hook` (port `TEAMS_WEBHOOK_PORT`, default 3080).

**GitHub webhook settings:** Payload URL `https://<public-host>/github-hook`, content type `application/json`, a secret (same value as `GITHUB_WEBHOOK_SECRET`), and events limited to **Pull requests**.

| Condition | Response |
|-----------|----------|
| Missing/invalid `X-Hub-Signature-256`, or `GITHUB_WEBHOOK_SECRET` unset | `401` `{ "error": "unauthorized" }` |
| `X-GitHub-Event: ping` | `200` `{ "ok": true, "event": "ping" }` |
| `pull_request` with `action` `opened` or `ready_for_review`, `draft: false`, configured repo, no `orp-review:*` label | `202` `{ "status": "accepted", "reviewId", "duplicated", "prUrl" }` |
| Any other event or `pull_request` action (`synchronize`, `labeled`, `closed`, `edited`, `converted_to_draft`, …), draft PRs, PRs already labeled `orp-review:pending` / `orp-review:completed`, repositories whose `repository.full_name` is not a `githubRepo` in `REPOS_JSON` (case-insensitive), malformed payloads | `200` `{ "status": "ignored", "reason": "…" }` |
| Branch-sync / promotion PRs (`SKIP_BRANCH_SYNC_PRS`) | `200` `{ "status": "ignored", "reason": "branch_sync_pr", … }` |
| Docs-only Brain PRs: every changed file is under the top-level `Brain/` folder (`SKIP_BRAIN_DOCS_PRS`, needs `GITHUB_TOKEN` to list files) | `200` `{ "status": "ignored", "reason": "brain_docs_only_pr", "files": n }` |
| Enqueue failure (e.g. database unavailable) | `500` `{ "error": "internal_error" }` (logged; the server keeps running) |

**Authentication:** the raw body is verified against `X-Hub-Signature-256` (`sha256=<hex>` HMAC-SHA256 keyed by `GITHUB_WEBHOOK_SECRET`) with a constant-time comparison.

**Behavior:** the endpoint returns **202 immediately** and the shared in-process review worker runs `runReview` under the same `MAX_CONCURRENT_REVIEWS` semaphore and graceful-shutdown drain as Teams. **Idempotency** uses `github:<pr url>@<head sha>` as `reviews.idempotency_key`, so redeliveries of the same PR at the same head commit return `duplicated: true` without re-running. GitHub-triggered reviews have no Teams conversation, so the worker **skips the Teams Adaptive Card reply** and only performs GitHub PR review delivery and labeling. Errors while reviewing or delivering are logged and recorded on the review row; they do not crash the server.

**Docs-only Brain PRs** (`SKIP_BRAIN_DOCS_PRS`, default `true`): the webhook lists the PR files (stopping at the first file outside `Brain/`) and ignores the PR when every file is under the top-level `Brain/` folder. Mixed PRs are reviewed. If the file list is unavailable, the PR is enqueued and `runReview` applies the same check to the diff before indexing or any Claude call; that outcome is a clean skip: status `completed`, `metadata.skipReason = "brain_docs_only"`, no GitHub review and no label.

**Base branch changes:** `runReview` re-reads the PR's base branch from GitHub right before computing the diff and again when the review has finished (so before a `large_review_cluster_limit` failure or any result is posted). If the author changed the base in the meantime, the review is restarted once against the new base (`metadata.baseBranchChangedFrom` records the old one). A failed re-check is logged and ignored.

## GitHub PR review delivery

When `GITHUB_TOKEN` is set and `GITHUB_REVIEW_DELIVERY` is not `false`, the Teams worker also posts a GitHub pull-request review to the trigger PR: **`REQUEST_CHANGES`** when a completed review has at least one finding, otherwise **`COMMENT`**. It never posts `APPROVE`. Delivery order is GitHub then Teams.

- **Review event**
  - Review `completed` **with at least one finding** (any severity, including `low`/`info`) → `REQUEST_CHANGES`. A requested-changes review stays in effect on the PR until it is dismissed or superseded by a later review from the same reviewer.
  - GitHub does not allow `REQUEST_CHANGES` on the reviewer's own pull request. When the PR author is the token user (checked with `GET /user`), the review is posted as `COMMENT` instead. If GitHub still rejects `REQUEST_CHANGES` with `422` because it is the reviewer's own PR, the same review is re-posted as `COMMENT`. Either way the inline comments are kept. This fallback is separate from the handling of unplaceable inline comments below.
  - Review `failed` → the failure review is posted as `COMMENT`, unchanged.
- **Reviewer prefix**: every review body and inline comment OR posts to GitHub starts with the plain prefix `[OR] `. Inline comments start `[OR] **MEDIUM** — title`; the minimal body is the hidden marker followed by e.g. `[OR] 7 comments: 1 medium, 4 low, 2 info.`; failed and clean bodies (if ever posted) read `## [OR] Code review failed` / `## [OR] Code review complete`. The hidden marker is unchanged, so retry dedup still works, and the prefix is never added twice. Unplaced-finding bullets inside the body get no extra prefix. Stored findings and the Teams card are unchanged.
- **Review body** is minimal. For a completed review with findings it contains only the hidden HTML marker `<!-- review-orchestrator:reviewId=… -->` (used for idempotent skip on retries, including `REQUEST_CHANGES` reviews) and one line with the finding counts by severity, for example `7 comments: 1 medium, 4 low, 2 info.`. The model summary and the repeated findings list are no longer included; the full summary is still stored and still sent to Teams. When part of a clustered review was not reviewed (clusters timed out or failed), one more line follows the counts line, e.g. `12 files were not reviewed (review timed out or failed for part of the PR).` Completed reviews with no findings and failed reviews keep their previous bodies.
- **Inline comments**: every finding, minor (`low`/`info`) findings included, is posted as an inline comment on its file and line, with its severity tag (e.g. `**LOW**`). This includes reviews whose findings are all minor. At most 20 inline comments are posted; findings are ordered by severity (critical first) before the cap is applied, so the most important findings are placed first.
- **Repo ids**: a finding's `repo` may be `owner/repo`, the repo name, or a configured `REPOS_JSON` `id` or `role` (e.g. `be`, `frontend`); ids and roles that resolve to the PR's own `githubRepo` are treated as same-repo and posted inline. Findings for another repository stay out of the inline comments.
- **Findings that cannot be placed inline** are listed in the review body, one concise bullet each with the reason: cross-repo findings, findings without a file path or line, files not in the PR, lines outside the PR diff, findings over the 20 comment cap, and comments GitHub rejected.
  - Before posting, each finding's line is checked against the file patches returned by the pulls files API, so lines outside the diff go to the body instead of making GitHub reject the review. A multi-line range whose end line is outside the start line's hunk is posted as a single-line comment. Files without a patch (binary or very large) are not pre-checked.
  - GitHub rejects the whole review (`422`) when one inline comment cannot be placed. The poster then isolates the rejected comments with pending probe reviews (created without an `event`, so they are never submitted, and deleted right after), re-posts the review with the accepted comments still inline, and lists only the rejected ones in the body. If that still fails, it posts the review without inline comments and lists them all in the body.
- **Labels** use a two-state `orp-review:*` workflow (all via the GitHub REST labels API):
  - Review `completed` **with at least one finding** (any severity) → one `REQUEST_CHANGES` review (or `COMMENT` on the reviewer's own PR) with inline comments is posted, `orp-review:pending` is added and `orp-review:completed` is removed if present.
  - Review `completed` **with no findings** → **no** GitHub review is posted; `orp-review:completed` is added and `orp-review:pending` is removed if present.
  - Review `completed` **with no findings but unreviewed files** (clusters timed out or failed) → not treated as clean: a `COMMENT` review is posted (marker plus `[OR] No findings in the reviewed files. N files were not reviewed …`) and `orp-review:pending` is applied.
  - Review intentionally skipped (`metadata.skipReason`, e.g. a docs-only Brain PR) → nothing is posted and no label is applied.
  - Review `failed` → the failure `COMMENT` review is posted as before and **no** `orp-review:*` label is applied.
  - Idempotent skip retries (review already posted for this `reviewId`) apply the same label state. Removing a label that is not on the PR (`404`) is ignored.
  - The labels replace the former `ai-review:completed` label.
  - `GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY` no longer changes delivery: every finding is posted inline and any finding marks the PR pending.
- Local CLI `runReview` does **not** post to GitHub; only the worker path (Teams or GitHub webhook) does.
- Set `GITHUB_REVIEW_DELIVERY=false` to keep Teams-only delivery.

## Packages

| Package | Role |
|---------|------|
| `@osos-reviewer/shared` | Config + shared types/errors |
| `@osos-reviewer/db` | Postgres pool, migrate, health, reviews lifecycle |
| `@osos-reviewer/git-manager` | Ticket/companion, worktrees, focused diff |
| `@osos-reviewer/code-intel` | Symbol parsing, baseline + PR delta indexing, retrieval |
| `@osos-reviewer/knowledge` | Knowledge-base discovery, chunking, embeddings, ingest, retrieval |
| `@osos-reviewer/mcp-server` | MCP tools over stdio |
| `@osos-reviewer/orchestrator` | Review lifecycle, CLI review, Teams runtime/worker |
| `@osos-reviewer/teams` | Webhook handler, Adaptive Cards, Bot Connector client |
| `@osos-reviewer/api` | NestJS HTTP host for Teams webhook (`npm start`) |

## Spec & plans

- Spec: `docs/superpowers/specs/2026-11-16-review-orchestrator-prd.md`
- GitHub delivery design: `docs/superpowers/specs/2026-11-18-github-review-delivery-design.md`
- Product brief: `refs/PRD.md`
- Phase 1: `docs/superpowers/plans/2026-11-16-phase1-foundation.md`
- Phase 2: `docs/superpowers/plans/2026-11-17-phase2-document-rag.md`
- Phase 3: `docs/superpowers/plans/2026-11-17-phase3-code-intelligence.md`
- Phase 4: `docs/superpowers/plans/2026-11-17-phase4-mcp-review-capabilities.md`
- Phase 5: `docs/superpowers/plans/2026-11-17-phase5-claude-code-review.md`
- Phase 6: `docs/superpowers/plans/2026-11-17-phase6-teams-integration.md`
- Phase 7: `docs/superpowers/plans/2026-11-18-phase7-github-review-delivery.md`

## Stacked PR scoping

When a PR is stacked on another **open** PR in the same repo that targets the same base branch, the review is scoped to the PR's own commits on top of that parent PR instead of the full diff against the base branch. Candidate parents (drafts included) come from `GET /repos/{owner}/{repo}/pulls?state=open&base=<base>`; a candidate head `P` is a strict stack parent when `P` is neither the PR head nor `merge-base(base, head)`, `P` is an ancestor of the head, `P` is not contained in the base branch, and `P` shares history with the base branch (`P` need not contain `merge-base(base, head)`, because the stacked PR may have merged a newer base branch). The closest parent (fewest commits to the head; ties by most recently updated, then highest PR number) is used, and the focused diff, PR delta indexing, prompts, and the posted summary use `P..head`. If the stacked PR merged base-branch commits that `P` does not contain, the diff is taken against the tree of merging `P` with `merge-base(base, head)` instead, so base-branch changes are excluded too (if that merge conflicts, the review falls back to `P..head`). Findings on the primary repo that point at files or lines outside this scoped diff (for example parent-PR code in a file the stacked PR only touched lightly) are dropped before the report is posted. If no parent is found, the GitHub lookup fails, or git checks fail, the review falls back to the normal `base..head` diff. Disable with `STACKED_PR_SCOPING=false`.

## Jira story context (optional)

When `JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN` are set (and `JIRA_CONTEXT_ENABLED` is not `false`), each review looks for Jira issue keys (for example `FSC-4238`, `OBPP-17371`) in the PR title, head branch, and PR description, in that order. Keys are deduplicated and at most 4 are used; technical/branch look-alikes such as `UTF-8`, `SHA-256`, `SPRINT-17`, or `MAIN-1`, non-Jira URLs in the PR description, and placeholder ids such as `XX-0000` are ignored. Set `JIRA_PROJECT_KEYS` to restrict extraction to an explicit allowlist of project keys.

Each key is fetched from Jira Cloud REST API v3 (`GET /rest/api/3/issue/<key>?fields=summary,description,issuetype,status,comment`) with Basic auth. The description and the latest comments (up to 5 per issue) are converted from Atlassian Document Format to plain text and added to the single-pass, cluster, and merge review prompts as a bounded "Jira story context" block (`JIRA_MAX_CHARS`). The prompt tells the reviewer to treat behavior explicitly requested by the story or decided in BA/team comments as an intentional product decision, while still flagging genuine bugs, security issues, and mismatches with those requirements. Jira text is treated as untrusted data.

This is fail open: if Jira is not configured, or a request fails (401/403/404/5xx, network error, timeout), a warning is logged without credentials and the review continues without that Jira context.

## Toolbox reference context

System translations, document types, menus and other seed data are maintained in `pbsgears/ososerp-toolbox`. The copy under the backend repo (`src/Toolbox`) can lag behind it, and toolbox PRs are often still open when the app PR is reviewed. When toolbox context is enabled and a local clone exists, each review:

1. Fetches the toolbox clone and checks out the toolbox branch that matches the PR's version into `<WORKTREE_ROOT>/<reviewId>/toolbox`. The version is read from the PR target branch, then the head branch, companion branches, and the configured `defaultBaseBranch` values: `version/0.14.0`, `feature/pmo-dms/version/0.14.0` and `fsc/v14/sprint-17` all map to `release/0.14`. If no version matches an existing `release/X.Y` branch, `TOOLBOX_FALLBACK_BRANCH` is used when set, otherwise the newest `release/X.Y` branch.
2. Lists open toolbox PRs (`GITHUB_TOKEN`) and checks out the head of each open PR whose title or head branch carries the same Jira key (from the PR title, head branch or description), or whose head branch equals the PR head or a companion branch, up to `TOOLBOX_MAX_OPEN_PRS`, into `<WORKTREE_ROOT>/<reviewId>/toolbox-pr-<number>`.
3. Adds those directories with `--add-dir` and appends a "TOOLBOX REFERENCE" section to every Claude call (single-pass, cluster and merge). It names the exact paths to search and tells the reviewer to check them before reporting a translation key, document type, menu or other seed data as missing, and to treat content in an open toolbox PR as present but pending.

Toolbox checkouts are removed with the other review worktrees. This is fail open: if the clone is missing or the checkout fails, the review continues and the prompt says the toolbox reference is unavailable and that missing translation keys or seed data must not be reported. If the fetch fails (the local clone may be stale) or open toolbox PRs cannot be listed or checked out, the prompt says the reference may be incomplete and not to report such items as missing solely because they are absent. Toolbox PRs themselves are not reviewed.

One-time setup: clone the toolbox repository next to the app clones, for example `git clone https://github.com/pbsgears/ososerp-toolbox.git /workspace/osos-repos/ososerp-toolbox` (use the same credentials as the other clones).
