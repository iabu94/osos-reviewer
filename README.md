# OSOS Reviewer

Automated code review for pull requests that span the OSOS backend (.NET) and frontend (Angular) repositories.

Mention **ReviewBot** in Microsoft Teams with a GitHub PR URL, or let a GitHub webhook trigger it when a PR opens. OSOS Reviewer checks out the PR together with its companion branch in the other repo, runs Claude Code over the diff with cross-repo analysis tools, then posts inline comments on the PR and a summary card in Teams.

- **Cross-repo**: finds the matching frontend or backend branch and checks API contracts on both sides.
- **Grounded in your standards**: retrieves rules from the Markdown [knowledge base](knowledge-base).
- **Context-aware**: understands stacked PRs and can use Jira stories and toolbox seed data.
- **Handles large PRs**: filters generated files and splits big diffs into clusters.
- **Read-only**: Claude gets no edit, write or shell tools. Claude settings (including hooks) inside a PR's checkout are ignored. Only the [re-review after comments are addressed](#re-review-after-comments-are-addressed) can approve a PR.

## Contents

- [How it works](#how-it-works)
- [Getting started](#getting-started)
- [Triggering a review](#triggering-a-review)
- [What gets posted](#what-gets-posted)
- [How a review is scoped](#how-a-review-is-scoped)
- [Optional context](#optional-context)
- [Knowledge base and code index](#knowledge-base-and-code-index)
- [Configuration](#configuration)
- [Development](#development)
- [Troubleshooting](#troubleshooting)
- [Further reading](#further-reading)

## How it works

```text
Teams mention ──> POST /teams-hook ──┐
                                     ├──> Review worker (in-process, bounded concurrency)
GitHub webhook ─> POST /github-hook ─┘        │
                                              ├─ resolve PR and companion branches
                                              ├─ create isolated git worktrees
                                              ├─ compute the focused diff
                                              ├─ index changed symbols (Postgres + pgvector)
                                              ├─ run Claude Code headless ──> MCP review tools
                                              ├─ post the GitHub review and label
                                              └─ reply in the Teams thread (Teams trigger only)
```

The API, git worktrees and Claude Code run on the host. Docker provides Postgres, Ollama (embeddings) and an ngrok tunnel. Worktrees and per-PR index rows are removed after every review.

For a full review, Claude can use `Read` and four MCP tools:

| Tool | Purpose |
|------|---------|
| `trace_fe_be_integration` | Find frontend/backend contract mismatches |
| `trace_symbol_impact` | Follow relationships from a changed symbol |
| `check_reusability` | Suggest similar existing symbols (candidates, not proof of duplication) |
| `get_coding_standards` | Retrieve relevant rules from the knowledge base |

## Getting started

### Prerequisites

- Node.js 22+ and npm 10+
- Docker
- [Claude Code](https://claude.com/claude-code) CLI (`claude`) on the host
- Local clones of at least one backend and one frontend repo, with `git fetch` access
- A GitHub token that can read those repos and write PR reviews (including approvals) and labels
- A Teams webhook secret and a reply channel (Power Automate flow or bot credentials)

### 1. Install and sign in

```bash
npm install
cp .env.example .env
claude auth login
```

Leave `ANTHROPIC_API_KEY` unset: it overrides the subscription login and bills API usage instead.

### 2. Configure `.env`

The server needs these values beyond the defaults in `.env.example`:

| Variable | Set it to |
|----------|-----------|
| `REPOS_JSON` | Your repos, as a single-quoted JSON array (see below) |
| `GITHUB_TOKEN` | Token used to read PRs and post reviews |
| `TEAMS_WEBHOOK_SECRET` | Shared secret for `/teams-hook` |
| `TEAMS_REPLY_FLOW_URL` | Power Automate URL for replies, or set `TEAMS_BOT_APP_ID` and `TEAMS_BOT_PASSWORD` instead |
| `GITHUB_WEBHOOK_SECRET` | Secret for `/github-hook`, if you use GitHub triggers |
| `NGROK_AUTHTOKEN`, `NGROK_DOMAIN` | Your ngrok token and reserved domain, if you use the tunnel |

The Teams values are required at startup even if you only use GitHub triggers.

```bash
REPOS_JSON='[
  {"id":"be","role":"backend","localPath":"/repos/be","defaultBaseBranch":"develop","githubRepo":"org/be"},
  {"id":"fe","role":"frontend","localPath":"/repos/fe","defaultBaseBranch":"develop","githubRepo":"org/fe"}
]'
```

### 3. Start the dependencies and build the indexes

```bash
docker compose up -d                       # Postgres and Ollama
docker compose logs -f ollama-init         # wait for "embeddinggemma ready"

npm run ingest -w @osos-reviewer/knowledge
npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id be
npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id fe
```

Baseline indexing reads each clone's working tree, so check out and update its base branch first. Database migrations run automatically.

### 4. Start the server

```bash
npm start
curl http://localhost:3080/healthz         # {"ok":true}
```

`npm start` also starts the Docker services, **including the public ngrok tunnel**. To run only the API:

```bash
npm run start:teams -w @osos-reviewer/api
```

| Service | Host port |
|---------|-----------|
| API | 3080 |
| Postgres | 5433 |
| Ollama | 11434 |
| ngrok inspector | 4040 |

## Triggering a review

### From Microsoft Teams

Point a Teams Outgoing Webhook or Power Automate flow at `https://<public-host>/teams-hook`, then post:

```text
@ReviewBot https://github.com/org/be/pull/123
```

| Authentication header | Success response |
|-----------------------|------------------|
| `Authorization: HMAC <base64>` (Teams Outgoing Webhook) | `200` with an acknowledgement message |
| `x-review-signature: sha256=<hex>` (HMAC-SHA256 of the raw body) | `202` with `reviewId`, `duplicated` and `status` |

Invalid signatures return `401`; messages without a mention or PR URL return `400`. This is a shared-secret check, not Bot Framework JWT validation.

### From GitHub

Add a repository webhook:

- **Payload URL:** `https://<public-host>/github-hook`
- **Content type:** `application/json`
- **Secret:** the value of `GITHUB_WEBHOOK_SECRET`
- **Events:** Pull requests only

A review starts when a non-draft PR is **opened** or marked **ready for review**. Adding the `agent-review:addressed` label starts a [re-review](#re-review-after-comments-are-addressed); the "Pull requests" event already covers labels. Accepted events return `202`. New pushes do not trigger another review.

Events that are ignored return `200` with a `reason`:

- drafts, other events, other PR actions and other added labels
- repos not listed in `REPOS_JSON`
- opened or ready-for-review PRs already labelled `orp-review:pending`, `orp-review:completed`, `agent-review:addressed` or `agent-review:approved`
- opened or ready-for-review branch-sync and promotion PRs (`SKIP_BRANCH_SYNC_PRS`)
- opened or ready-for-review PRs that only change files under the top-level `Brain/` folder (`SKIP_BRAIN_DOCS_PRS`)
- `agent-review:addressed` on a closed PR, or when GitHub delivery is off

### Re-review after comments are addressed

Add the `agent-review:addressed` label to have the comments on a PR checked. Anyone who can label PRs can trigger this. Removing and re-adding the label starts a new check.

The check covers every comment, from people and bots: inline threads with their replies (including outdated and resolved ones), review summaries and conversation comments. The bot's own earlier results and failure notices are left out; with a GitHub App token it cannot look up its own login, so they are checked again as comments, unless the PR has no others. Outdated inline comments are judged with the code they were written on. It does not look for unrelated new problems.

The old `orp-review:pending`, `gb-review:pending` and `agent-review:approved` labels are removed first. Claude (`ADDRESSED_REVIEW_MODEL`) then reads the comments, the diff and the PR and companion checkouts, and judges each comment as fixed, answered (a reply gives a reason that holds up against the code), no action needed, or open.

| Outcome | GitHub review | Labels |
|---------|---------------|--------|
| Nothing open | `APPROVE` | Adds `agent-review:approved`; removes `orp-review:pending` and `gb-review:pending`; keeps `agent-review:addressed` |
| Something open | `REQUEST_CHANGES`, listing each open item with a link and what is missing | Adds `orp-review:pending`; removes `agent-review:approved`, `orp-review:completed` and `agent-review:addressed` |
| Could not check | `COMMENT` with the reason | Same as "something open" |

- "Could not check" never approves. It covers a failed or timed-out check, new commits pushed during it, a PR with no comments, and a result that could not be posted.
- "Could not check" withdraws the bot's earlier approval, which needs a token allowed to dismiss reviews. People's approvals are not touched.
- PRs from forks cannot be checked and end as "could not check".
- If the label is added again while a check is running, the newest check decides and the older one posts nothing.
- If the server is killed during a check, nothing is posted. Add the label again.
- Comments added or edited during the check are not approved over: the check runs again.
- Timeouts and changed comments are retried up to `REVIEW_RETRY_MAX` times before ending as "could not check".
- `gb-review:pending` is not put back.
- Another reviewer's "changes requested" block stays until they clear it.
- The token must be allowed to approve PRs. On PRs opened by the token's own account, the result is posted as `COMMENT`, with the same label changes.
- No Teams message is sent.

### From the command line

The CLI prints the result as JSON and posts nothing to GitHub or Teams. It does not look up the PR, so pass the branches yourself:

```bash
npm run start -w @osos-reviewer/orchestrator -- \
  --pr-url https://github.com/org/be/pull/123 \
  --primary-branch feature/ABC-123 \
  --target-branch develop
```

Set `REQUIRE_DB=true` to index the PR's changes; clustered review of large PRs needs it. The server always does this.

### Duplicate requests

A repeated delivery of the same Teams message, or of the same GitHub PR at the same commit, returns the existing review instead of starting a new one. To re-run a review, including a failed one, post a new Teams message. The [re-review](#re-review-after-comments-are-addressed) is keyed on the webhook delivery instead: adding the label again starts a new check.

## What gets posted

GitHub delivery is on when `GITHUB_TOKEN` is set, unless `GITHUB_REVIEW_DELIVERY=false`. Everything posted starts with `[OR]`. A full review posts as follows; the re-review has its [own outcomes](#re-review-after-comments-are-addressed).

| Outcome | GitHub review | Label |
|---------|---------------|-------|
| One or more findings, any severity | `REQUEST_CHANGES` with inline comments | `orp-review:pending` |
| No findings | None | `orp-review:completed` |
| No findings, but some files were not reviewed | `COMMENT` | `orp-review:pending` |
| Review failed | `COMMENT` describing the failure | None |
| Skipped as docs-only | None | None |

- GitHub does not let you request changes on your own PR. If the token's user is the PR author, the review is posted as `COMMENT`.
- Up to 20 findings are posted inline, most severe first. The rest, and any that cannot be attached to a line in the diff (such as findings in the companion repo), are listed in the review body.
- A requested-changes review remains until it is dismissed or superseded.

For Teams triggers, a card with the PR title, status, finding counts and a link to the review is then posted in the original thread. GitHub triggers do not produce a Teams message.

## How a review is scoped

### Companion branches

Each review includes at least one repo of the opposite role. Ticket ids come from the PR title, or from the head branch if the title has none. For each candidate repo, the first match wins:

1. An open PR with the same ticket id
2. A remote branch containing the ticket id
3. The base branch of a merged PR with the same ticket id
4. A PR with a sufficiently similar branch name or title
5. The same base branch as the PR under review
6. The repo's `defaultBaseBranch`, then `COMPANION_FALLBACK_BRANCH`

Every repo matched by steps 1–4 is checked out. If none match, only the **first** repo of the opposite role in `REPOS_JSON` is used, with its fallback branch.

### Stacked PRs

If the PR builds on another open PR with the same base branch, only its own commits are reviewed. If no parent is found or detection fails, the full diff is used. Disable with `STACKED_PR_SCOPING=false`.

### Base branch changes

If the PR's base branch changes during a review, the review restarts once against the new base.

### Large PRs

Lockfiles, snapshots, generated and minified files, build output, EF migrations and binaries are left out and listed in the summary. If nothing else changed, Claude is not called.

When the remaining diff exceeds `SINGLE_PASS_MAX_CHARS` or `SINGLE_PASS_MAX_FILES`, related files are grouped into clusters. Each cluster is reviewed separately, then a final pass merges duplicates and looks for cross-cluster problems. Failed clusters are retried once; any that still fail are reported as not reviewed. The review fails only if every cluster fails, or up front if it would need more than `LARGE_REVIEW_MAX_CLUSTERS`.

## Optional context

Both sources fail open: if one is unavailable, the review continues without it.

### Jira stories

Set `JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN` to add the summary, description and recent comments of up to four referenced issues to the prompt. This helps avoid flagging intentional product decisions. Keys are read from the PR title, head branch and description; use `JIRA_PROJECT_KEYS` to restrict them.

### Toolbox reference

`ososerp-toolbox` holds translations, document types, menus and seed data. With a local clone, reviews can check it before reporting such items as missing:

```bash
# Run in the directory that contains your first REPOS_JSON clone
git clone https://github.com/pbsgears/ososerp-toolbox.git
```

The reviewer uses the `release/X.Y` branch matching the PR's version, plus related open toolbox PRs. Use `TOOLBOX_LOCAL_PATH` for a different location.

## Knowledge base and code index

### Coding standards

Add Markdown files under `knowledge-base/`, then run ingest again:

```text
knowledge-base/
├── architecture/
├── coding-standards/
│   ├── angular/
│   ├── database/
│   └── dotnet/
└── security/
```

```bash
npm run ingest -w @osos-reviewer/knowledge
```

Unchanged files are skipped, and changing the embedding model re-embeds everything. Files in other top-level folders are ignored with a warning. Ingest refuses to clear the index when it finds no documents unless you pass `--force-empty`.

In Claude Code, the `updating-knowledge-base` skill guides edits to these files.

### Code index

The index stores symbols and relationships from C# and Angular TypeScript files. Re-run `index-baseline` to refresh it after the base branch moves; only changed files are processed. Reviews add temporary rows for the PR and never modify the baseline.

### Adding a repository

1. Add it to `REPOS_JSON` with a unique `id`. Order matters: the first repo of each role is the fallback companion.
2. Check out and update its base branch in the local clone.
3. Run `npm run index-baseline -w @osos-reviewer/code-intel -- --repo-id <id>`.
4. Confirm that `GITHUB_TOKEN` can access it, and add the GitHub webhook if needed.
5. Restart the API.

## Configuration

Settings are read from `.env` in the repo root. Defaults below are those used when a variable is unset; [`.env.example`](.env.example) supplies local values.

### Core

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | Required | Postgres connection string |
| `WORKTREE_ROOT` | Required | Parent directory for temporary worktrees |
| `REPOS_JSON` | Required | Repos: `id`, `role`, `localPath`, `defaultBaseBranch`, `githubRepo` |
| `CLAUDE_CLI_PATH` | `claude` | Claude Code binary |
| `REQUIRE_DB` | `false` | Use the database in CLI reviews |
| `MAX_CONCURRENT_REVIEWS` | `2` | Reviews run in parallel |
| `REVIEW_RETRY_MAX` | `2` | Retries after timeouts, database or delivery failures, and of the re-check when comments change |
| `REVIEW_TIMEOUT_MS` | `120000` | Time limit per Claude call |
| `ADDRESSED_REVIEW_MODEL` | `sonnet` | Claude model for the re-review on `agent-review:addressed` |

### GitHub

| Variable | Default | Description |
|----------|---------|-------------|
| `GITHUB_TOKEN` | – | Required for server reviews |
| `GITHUB_WEBHOOK_SECRET` | – | If unset, `/github-hook` rejects everything with `401` |
| `GITHUB_REVIEW_DELIVERY` | `true` | Post reviews and labels to GitHub |
| `GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY` | `medium` | Kept for compatibility; no longer affects delivery |

### Teams and tunnel

| Variable | Default | Description |
|----------|---------|-------------|
| `TEAMS_WEBHOOK_SECRET` | – | Required by the server. Quote it if it contains `=` |
| `TEAMS_REPLY_FLOW_URL` | – | Power Automate reply URL; takes precedence over bot credentials |
| `TEAMS_BOT_APP_ID`, `TEAMS_BOT_PASSWORD` | – | Bot Connector alternative |
| `TEAMS_WEBHOOK_PORT` | `3080` | API port. The ngrok service always forwards to 3080 |
| `REQUIRE_TEAMS` | `false` | Validate Teams settings; the server always does |
| `NGROK_AUTHTOKEN` | – | Required for the tunnel |
| `NGROK_DOMAIN` | See `docker-compose.yml` | Reserved ngrok domain |

### Review scope

| Variable | Default | Description |
|----------|---------|-------------|
| `TICKET_PATTERN` | `[A-Z]+-\d+` | Regular expression for ticket ids |
| `COMPANION_FALLBACK_BRANCH` | `origin/develop` | Last-resort companion branch |
| `STACKED_PR_SCOPING` | `true` | Review only a stacked PR's own commits |
| `SKIP_BRANCH_SYNC_PRS` | `true` | Ignore branch-sync PRs from the GitHub webhook |
| `SKIP_BRAIN_DOCS_PRS` | `true` | Skip PRs that only change `Brain/` |

### Large PRs

| Variable | Default | Description |
|----------|---------|-------------|
| `SINGLE_PASS_MAX_CHARS` | `30000` | Diff size above which a PR is clustered. Also the most diff sent to the re-review |
| `SINGLE_PASS_MAX_FILES` | `25` | File count above which a PR is clustered |
| `CLUSTER_MAX_CHARS` | `40000` | Maximum diff size per cluster |
| `CLUSTER_CONCURRENCY` | `2` | Clusters reviewed in parallel |
| `LARGE_REVIEW_MAX_CLUSTERS` | `20` | Maximum clusters before the review is refused |
| `REVIEW_TOTAL_TIMEOUT_MS` | `900000` | Overall limit for a clustered review |

### Embeddings and knowledge base

| Variable | Default | Description |
|----------|---------|-------------|
| `EMBEDDING_PROVIDER` | `openai_compatible` | Or `fake`, for tests |
| `EMBEDDING_BASE_URL` | `https://api.openai.com/v1` | `.env.example` uses local Ollama |
| `EMBEDDING_MODEL` | `text-embedding-3-small` | `.env.example` uses `embeddinggemma`. Vectors are 768-dimensional |
| `EMBEDDING_API_KEY` | – | Required unless the provider is `fake`; any value works for Ollama |
| `KNOWLEDGE_BASE_PATH` | `knowledge-base` | Relative to the repo root |

### Jira

| Variable | Default | Description |
|----------|---------|-------------|
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | – | Setting all three enables Jira context |
| `JIRA_CONTEXT_ENABLED` | Automatic | Set to `false` to disable |
| `JIRA_PROJECT_KEYS` | – | Comma-separated allowlist, such as `FSC,CM` |
| `JIRA_TIMEOUT_MS` | `8000` | Time limit per issue |
| `JIRA_MAX_CHARS` | `8000` | Maximum Jira text in the prompt |

### Toolbox

| Variable | Default | Description |
|----------|---------|-------------|
| `TOOLBOX_CONTEXT_ENABLED` | `true` | Use the toolbox reference |
| `TOOLBOX_LOCAL_PATH` | Next to the first repo | Path to the local clone |
| `TOOLBOX_GITHUB_REPO` | `pbsgears/ososerp-toolbox` | Repo searched for related open PRs |
| `TOOLBOX_FALLBACK_BRANCH` | Newest `release/X.Y` | Branch used when no version matches |
| `TOOLBOX_MAX_OPEN_PRS` | `3` | Maximum related PRs checked out |
| `TOOLBOX_FETCH_TIMEOUT_MS` | `60000` | Time limit for toolbox fetches |

## Development

This is an npm workspaces monorepo written in TypeScript.

| Workspace | Responsibility |
|-----------|----------------|
| [`apps/api`](apps/api) | NestJS host for the webhooks and health check |
| [`packages/orchestrator`](packages/orchestrator) | Review lifecycle, worker, prompts, GitHub delivery and CLI |
| [`packages/teams`](packages/teams) | Teams authentication, parsing, cards and replies |
| [`packages/git-manager`](packages/git-manager) | Worktrees, diffs, companion and stacked PR detection |
| [`packages/code-intel`](packages/code-intel) | Code parsing, indexing and tracing |
| [`packages/knowledge`](packages/knowledge) | Knowledge base ingest and retrieval |
| [`packages/mcp-server`](packages/mcp-server) | MCP review tools over stdio |
| [`packages/db`](packages/db) | Postgres client, migrations and review records |
| [`packages/shared`](packages/shared) | Configuration, types and errors |

### Tests

Database tests **truncate tables**, so they use a separate database, which is created if missing:

```bash
docker compose up -d db
export TEST_DATABASE_URL=postgres://review:review@localhost:5433/review_test

npm test
npm run typecheck
```

Run one workspace with `npm test -w @osos-reviewer/orchestrator`.

Smoke scripts cover each area end to end:

| Command | Covers |
|---------|--------|
| `npm run smoke:phase1` | Foundation and all unit tests |
| `npm run smoke:phase2` | Knowledge base. Ingests **fake** embeddings into `DATABASE_URL`; re-run ingest afterwards |
| `npm run smoke:phase3` | Code intelligence |
| `npm run smoke:phase4` | MCP tools |
| `npm run smoke:phase5` | Structured review output, without calling Claude |
| `npm run smoke:phase6` | Teams webhook and card |
| `npm run bench:phase6` | Worker timing with a fake review |

### Windows

Skills in `.claude/skills/` are symlinks. If Claude Code does not list them, enable Developer Mode and check them out again:

```powershell
git config core.symlinks true
Remove-Item .claude\skills\updating-knowledge-base
git checkout -- .claude/skills/updating-knowledge-base
```

## Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| Server exits at startup with `… is required` | A required variable is missing, often a Teams one |
| `/github-hook` returns `401` | `GITHUB_WEBHOOK_SECRET` is unset or differs from the webhook's secret |
| `/github-hook` returns `200` but no review starts | The event was ignored; see `reason` in the response |
| `No configured repo for …` | `githubRepo` does not match the PR's `owner/repo` (the match is case-sensitive) |
| `No companion repository configured` | `REPOS_JSON` has no repo of the opposite role |
| `index_failed` | Often embeddings: check that Ollama is running and the model is pulled |
| `claude_failed` | Run `claude` on the host and check that you are signed in |
| `claude_timeout` | Raise `REVIEW_TIMEOUT_MS` |
| `large_review_cluster_limit` | The PR is too large; split it or raise `LARGE_REVIEW_MAX_CLUSTERS` |

To check embeddings directly:

```bash
curl -s http://localhost:11434/v1/embeddings \
  -H 'Content-Type: application/json' \
  -d '{"model":"embeddinggemma","input":"hello","dimensions":768}'
```

## Further reading

- [Product brief](refs/PRD.md)
- [Review orchestrator spec](docs/superpowers/specs/2026-11-16-review-orchestrator-prd.md)
- [GitHub review delivery design](docs/superpowers/specs/2026-11-18-github-review-delivery-design.md)
- [Large PR review design](docs/superpowers/specs/2026-12-09-large-pr-clustered-review-design.md)
- [Implementation plans](docs/superpowers/plans)

These are point-in-time design documents; where they differ from this README, follow the README.
