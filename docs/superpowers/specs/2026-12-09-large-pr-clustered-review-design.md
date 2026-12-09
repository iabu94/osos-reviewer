# Large-PR review: cluster, pre-compute context, review in pieces

Status: draft for approval · Date: 2026-12-09

## Intent and why

Large PRs (many changed files, big diffs) get weaker reviews. Today the whole
focused diff (`git diff target...HEAD -U2`) is pasted into one `claude -p`
prompt (`packages/orchestrator/src/prompt.ts`, `review.ts`). Two things go wrong:

1. **Too much diff.** Noise (lockfiles, generated code, migrations) competes
   with the files that matter, and attention thins out.
2. **Too little context.** The diff shows what changed, not who calls it or its
   FE/BE counterpart. Claude only gets that if it chooses to call the MCP tools
   (`trace_fe_be_integration`, `trace_symbol_impact`, `check_reusability`,
   `get_coding_standards`), and on a big diff it often doesn't.

Goal: on large PRs, every part of the diff is reviewed with its context
already in hand, so quality no longer depends on the model remembering to
look things up.

## Goals

- Large PRs are split into clusters of related changes; each cluster is reviewed
  in its own Claude call with a **pre-computed context pack** injected.
- A final **merge pass** sees all clusters' findings (not diffs) and looks for
  cross-cluster issues.
- No single call can exceed the per-call timeout because of PR size.
- Small PRs keep today's single-call path, unchanged.
- Extra Claude calls per PR are acceptable (confirmed by the user).

## Non-goals

- Making indexing faster (per-file serial embedding in `index-delta.ts`). Speed
  is not the reported problem. Leave as is.
- Changing the finding schema, Teams card or GitHub delivery formats.
- Reviewing the companion repo's own diff (today only the primary repo is
  diffed; the companion is used for context). Unchanged.
- Letting Claude decide the grouping (rejected approach C).

## Anti-goals

- A cluster review that silently drops files. Anything not reviewed must be
  reported as not reviewed.
- Findings lost or rewritten by the merge pass.
- Small PRs getting slower or costlier than today.

## Constraints

- Claude Pro login via the host `claude` CLI; no API key. Calls are
  `claude -p` subprocesses (`claude.ts`), read-only tool allowlist.
- `MAX_CONCURRENT_REVIEWS` defaults to 2; per-call timeout
  `REVIEW_TIMEOUT_MS` defaults to 120s.
- The orchestrator already holds a DB `pool` and an `embedder` during
  `runReview`, and imports `@osos-reviewer/code-intel`; the trace functions
  (`traceFeBeIntegration`, `traceSymbolImpact`, `findSimilarSymbols`) and
  `retrieveCodingStandards` (knowledge) can be called in-process, scoped by
  `reviewId`, without going through MCP.
- The PR delta index (`index_scope = 'pr'`, tagged `reviewId`) is built before
  the Claude step and is what the traces read.
- Diff content is untrusted input; the existing prompt-injection guard text
  must carry into every cluster and merge prompt.

## Approaches considered

- **A. Triage and trim, one call.** Filter noise, rank files, cap the prompt,
  let Claude `Read` the rest. Cheap, but Claude still chooses what to look up;
  fixes noise, not context. Kept only as step 1 of B.
- **B. Cluster, pre-compute context, review in pieces + merge. (Chosen.)**
  The only option that guarantees context reaches the model. Costs more calls
  and more code.
- **C. Claude plans the grouping.** Adaptive, but non-deterministic and relies
  on a model to safely skip files. Rejected.

User picked B and confirmed extra Claude calls are fine.

## Design

New module `packages/orchestrator/src/large-review/` (orchestrator-level, so it
can use the pool, embedder and `runClaude` already in `ReviewDeps`).
`runReview` calls it after PR delta indexing; below the size threshold it
takes the existing single-call path.

### Pipeline

```text
changed files + diff
  -> 1. triage        drop noise, classify file kinds, per-file diff + size
  -> 2. size gate     small? -> existing single-call path
  -> 3. cluster       group related files, bound cluster size
  -> 4. context pack  per cluster, computed in code from the PR index
  -> 5. review        one claude call per cluster (bounded concurrency)
  -> 6. merge         dedupe in code, then one claude call on findings only
  -> ReviewReport (same schema) + coverage note
```

### 1. Triage

Split the unified diff per file. Exclude from review (but list them in the
coverage note): lockfiles (`package-lock.json`, `*.lock`), generated or
minified files, `*.snap`, `*.d.ts`, `bin/`, `obj/`, `dist/`, EF migrations and
designer files, binaries. Remaining files get a kind from path/content:
controller, endpoint, DTO/model, service, repository, validator, component,
migration-like, test, config, other. Kind drives standards queries (step 4)
and review priority.

### 2. Size gate

If filtered diff chars <= `SINGLE_PASS_MAX_CHARS` (default 30,000) and
reviewable files <= `SINGLE_PASS_MAX_FILES` (default 25), use the current
path. Otherwise cluster. (My call on the numbers; make them env-configurable.)

### 3. Clustering (deterministic, union-find)

Nodes are reviewable changed files. Edges join files that are linked by:

- a PR-index relationship between symbols defined in the two files
  (`code_symbols` / relationships rows for this `reviewId`),
- an FE/BE route match from `traceFeBeIntegration` (FE client call <->
  endpoint <-> DTO; the companion repo's changed files count as nodes for
  linking, so a BE endpoint and its FE client land in one cluster),
- same directory feature folder for files with no symbol edges (weak edge).

Bounds: a cluster's diff is capped at `CLUSTER_MAX_CHARS` (default 40,000). An
oversize cluster is split by directory, then by size. Tiny unrelated
leftovers are bin-packed into "misc" clusters up to the same cap. A single
file bigger than the cap becomes its own cluster, with its diff truncated at
hunk boundaries and the truncation recorded in coverage.

### 4. Context pack (per cluster, bounded)

Computed in code by calling the existing functions directly, each result
trimmed to a char budget (reuse the spirit of `mcp-server/src/tools/bound.ts`):

- **Integration:** `traceFeBeIntegration` results touching the cluster's
  symbols (matched pairs, and unmatched backend/frontend sides = likely
  mismatches).
- **Impact:** `traceSymbolImpact` for the cluster's changed public/exported
  symbols (limit top N by kind; depth 2; cap rows).
- **Reusability:** `findSimilarSymbols` for newly added symbols only.
- **Standards:** `retrieveCodingStandards` queried by the cluster's file kinds
  and technology (e.g. controller/endpoint -> dotnet route naming), so the
  rule text is injected rather than hoped for.

The pack is rendered as a labelled, size-capped section in the prompt. Pack
sections that return nothing say so explicitly ("no callers found"), so absence
is information rather than silence.

### 5. Cluster review

Reuses `runClaudeReview` and `REVIEW_OUTPUT_JSON_SCHEMA` unchanged. New prompt
builder next to `buildReviewPrompt` that includes: the injection-guard text,
the cluster's diff only, the context pack, a one-paragraph PR overview (title/
ticket, file counts, other clusters' names) so the model knows it is looking at
a slice. The "must call `get_coding_standards`" rule is relaxed: standards are
supplied; MCP tools stay available for follow-ups. Run clusters with bounded
concurrency (`CLUSTER_CONCURRENCY`, default 2; my call, since reviews already
run 2 at a time on one Pro login). Per-call timeout stays `REVIEW_TIMEOUT_MS`.
A failed or timed-out cluster is retried once; if it still fails it is marked
unreviewed (see Failure handling).

### 6. Merge

- **In code:** dedupe findings across clusters on (filePath, lineStart,
  category, normalized title); keep the higher severity/confidence.
- **One Claude call** (no diffs): input is each cluster's summary and findings
  plus the PR overview. It may (a) add cross-cluster findings, (b) write the
  final `summary`. It may not delete or rewrite cluster findings, so nothing
  is lost. Final report = deduped cluster findings + merge findings, with the
  merge call's summary.

### Failure handling and coverage

- If some clusters fail after retry, the review still completes with the
  findings it has, and the summary gets an explicit line: how many clusters
  reviewed of total, which files were not reviewed, which were excluded as
  noise or truncated. `ReviewMetadata` gets matching counts for logs.
- If the merge call fails, return cluster findings with a plain concatenated
  summary and the same coverage line (don't fail the review).
- If every cluster fails, fail with the existing `claude_failed`/`claude_timeout`
  codes.
- An overall deadline `REVIEW_TOTAL_TIMEOUT_MS` (default 15 min; my call)
  stops launching new clusters; unlaunched ones are reported as unreviewed.

### Logging

Stage log lines per step (`large-review: triage`, `cluster 3/7 running`, etc.)
through the existing `ReviewLogger`, plus per-cluster duration and chars.

## Testing (builder to detail)

Unit tests on triage, clustering (given symbol/route graphs, files land in the
expected clusters; oversize split; misc packing), context-pack bounding, merge
dedupe, and failure/coverage paths, with `runClaude` injected as already done in
`ReviewDeps`. One e2e-style test with a fake `runClaude` over a fixture PR large
enough to trip the gate, using `packages/code-intel/fixtures`.

## Left to the builder

Exact noise-pattern list, file-kind heuristics, edge weights, how many impacted
symbols per pack, prompt wording, whether the merge prompt includes the
per-cluster context pack headlines, and the shape of the new env vars in
`packages/shared/src/config.ts`.

## My calls (please check)

- Thresholds: 30k chars / 25 files for single pass; 40k chars per cluster.
- `CLUSTER_CONCURRENCY` default 2; `REVIEW_TOTAL_TIMEOUT_MS` default 15 min.
- Merge pass may add findings but never edit or delete existing ones.
- Partial failure completes the review with an explicit coverage note instead
  of failing it.
- Small PRs keep the current single-call path unchanged.
- Companion-repo diff stays out of scope.
