import {
  FINDING_SEVERITY_ORDER,
  NO_FINDINGS_SUMMARY,
  type FindingSeverity,
  type RepoConfig,
  type ReviewFinding,
  type ReviewResult,
} from "@osos-reviewer/shared";
import type { GithubPullDetails } from "./github-pr.js";

export const GITHUB_REVIEW_MARKER_PREFIX =
  "<!-- review-orchestrator:reviewId=";
export const MAX_INLINE_COMMENTS = 20;
/** Default minimum severity that marks a PR orp-review:pending. */
export const DEFAULT_MIN_ACTIONABLE_SEVERITY: FindingSeverity = "medium";

export type GithubReviewBuildOptions = {
  /**
   * Findings below this severity do not make a review actionable (label only).
   * Every finding, minor ones included, is a candidate for an inline comment.
   */
  minActionableSeverity?: FindingSeverity;
  /** Configured repos (REPOS_JSON), so findings tagged with a repo id or role resolve to their GitHub repo. */
  repos?: readonly ConfiguredRepoRef[];
};

function severityRank(severity: string): number {
  const rank = (FINDING_SEVERITY_ORDER as readonly string[]).indexOf(severity);
  // Unknown severities are treated as actionable so nothing is silently hidden.
  return rank === -1 ? FINDING_SEVERITY_ORDER.length : rank;
}

export function isActionableFinding(
  finding: Pick<ReviewFinding, "severity">,
  minActionableSeverity: FindingSeverity = DEFAULT_MIN_ACTIONABLE_SEVERITY,
): boolean {
  return severityRank(finding.severity) >= severityRank(minActionableSeverity);
}

/** Split findings into actionable (>= threshold) and minor (< threshold) findings. */
export function partitionFindings(
  findings: readonly ReviewFinding[],
  minActionableSeverity: FindingSeverity = DEFAULT_MIN_ACTIONABLE_SEVERITY,
): { actionable: ReviewFinding[]; minor: ReviewFinding[] } {
  const actionable: ReviewFinding[] = [];
  const minor: ReviewFinding[] = [];
  for (const f of findings) {
    (isActionableFinding(f, minActionableSeverity) ? actionable : minor).push(f);
  }
  return { actionable, minor };
}

/**
 * Reviewer prefix for every comment OR posts to GitHub (review bodies and
 * inline comments). Plain text, followed by one space.
 */
export const OR_REVIEW_PREFIX = "[OR]";

/**
 * Put `[OR] ` at the start of the visible text. A leading Markdown heading
 * marker stays first (`## [OR] Code review failed`). Text that already has the
 * prefix is returned unchanged, so it is never doubled.
 */
export function withOrPrefix(text: string): string {
  const heading = /^(#{1,6}\s+)([\s\S]*)$/.exec(text);
  const lead = heading ? heading[1]! : "";
  const rest = heading ? heading[2]! : text;
  if (rest === OR_REVIEW_PREFIX || rest.startsWith(`${OR_REVIEW_PREFIX} `)) {
    return text;
  }
  return `${lead}${OR_REVIEW_PREFIX} ${rest}`;
}

export function reviewIdMarker(reviewId: string): string {
  return `${GITHUB_REVIEW_MARKER_PREFIX}${reviewId} -->`;
}

export type GithubInlineComment = {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
  start_line?: number;
  start_side?: "RIGHT";
};

/** Review events this service may submit. Never APPROVE. */
export type GithubReviewEvent = "COMMENT" | "REQUEST_CHANGES";

export type GithubReviewPayload = {
  commit_id: string;
  event: GithubReviewEvent;
  body: string;
  comments: GithubInlineComment[];
};

/** Why a finding could not be posted as an inline comment. */
export type UnplacedReason =
  | "cross-repo"
  | "no file path"
  | "no line"
  | "file not in the PR diff"
  | "line not in the PR diff"
  | `over the ${typeof MAX_INLINE_COMMENTS} inline comment cap`
  | "GitHub rejected the inline placement";

export type UnplacedFinding = {
  finding: ReviewFinding;
  reason: UnplacedReason;
};

/** A completed review with findings, split into inline comments and body-only findings. */
export type GithubReviewPlan = {
  commitId: string;
  marker: string;
  /** One short line with counts by severity, e.g. "7 comments: 1 medium, 4 low, 2 info." */
  countsLine: string;
  /** One short line saying how many PR files were not reviewed; absent when all were. */
  unreviewedLine?: string;
  inline: Array<{ finding: ReviewFinding; comment: GithubInlineComment }>;
  unplaced: UnplacedFinding[];
};

function normalizePath(filePath: string): string {
  return filePath.replace(/^\.\//, "");
}

/** Configured repo (REPOS_JSON entry) used to resolve repo ids and roles in findings. */
export type ConfiguredRepoRef = Pick<RepoConfig, "id" | "role" | "githubRepo">;

/**
 * True when a finding's `repo` names the PR's own repository: empty, `owner/repo`, the
 * repo name, or a configured repo id / role (e.g. `be`, `frontend`) or githubRepo that
 * resolves to this repository. Comparison is case-insensitive. Anything else is cross-repo.
 */
export function repoMatches(
  findingRepo: string | undefined,
  owner: string,
  repo: string,
  repos: readonly ConfiguredRepoRef[] = [],
): boolean {
  const value = findingRepo?.trim().toLowerCase();
  if (!value) {
    return true;
  }
  const full = `${owner}/${repo}`.toLowerCase();
  if (value === full || value === repo.toLowerCase()) {
    return true;
  }
  return repos.some((r) => {
    const gh = r.githubRepo?.toLowerCase();
    if (gh !== full) {
      return false;
    }
    return (
      r.id.toLowerCase() === value ||
      r.role.toLowerCase() === value
    );
  });
}

/** Number of PR files a completed review did not review (clusters failed or out of time). */
export function unreviewedFileCount(result: ReviewResult): number {
  const n = result.metadata?.largeReview?.unreviewedFiles ?? 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** One short body line about unreviewed files, or null when every file was reviewed. */
export function unreviewedFilesLine(result: ReviewResult): string | null {
  const n = unreviewedFileCount(result);
  if (n === 0) {
    return null;
  }
  return `${n} ${n === 1 ? "file was" : "files were"} not reviewed (review timed out or failed for part of the PR).`;
}

/**
 * RIGHT-side line numbers of each diff hunk, parsed from a file patch as
 * returned by the pulls files API. Context and added lines are commentable on
 * the RIGHT side; deleted lines are not.
 */
export function parseRightSideHunks(patch: string): Array<Set<number>> {
  const hunks: Array<Set<number>> = [];
  let current: Set<number> | null = null;
  let rightLine = 0;
  for (const raw of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      current = new Set<number>();
      hunks.push(current);
      rightLine = Number(header[1]);
      continue;
    }
    if (!current) {
      continue;
    }
    if (raw.startsWith("-") || raw.startsWith("\\")) {
      continue;
    }
    // " " context, "+" added; an empty string is an empty context line.
    current.add(rightLine);
    rightLine += 1;
  }
  return hunks;
}

type Placement =
  | { ok: true; multiLine: boolean }
  | { ok: false; reason: UnplacedReason };

function locateFinding(
  finding: ReviewFinding,
  pull: Pick<GithubPullDetails, "owner" | "repo" | "filePaths" | "filePatches">,
  repos: readonly ConfiguredRepoRef[] = [],
): Placement {
  if (!repoMatches(finding.repo, pull.owner, pull.repo, repos)) {
    return { ok: false, reason: "cross-repo" };
  }
  if (!finding.filePath) {
    return { ok: false, reason: "no file path" };
  }
  if (finding.lineStart == null || finding.lineStart <= 0) {
    return { ok: false, reason: "no line" };
  }
  const path = normalizePath(finding.filePath);
  if (!pull.filePaths.includes(path)) {
    return { ok: false, reason: "file not in the PR diff" };
  }
  const patch = pull.filePatches?.[path];
  if (patch == null) {
    // Patch unavailable (binary, too large, or not fetched): let GitHub decide.
    return {
      ok: true,
      multiLine: finding.lineEnd != null && finding.lineEnd > finding.lineStart,
    };
  }
  const hunks = parseRightSideHunks(patch);
  const start = finding.lineStart;
  const hunk = hunks.find((h) => h.has(start));
  if (!hunk) {
    return { ok: false, reason: "line not in the PR diff" };
  }
  const end = finding.lineEnd;
  const multiLine =
    end != null && end > start && hunk.has(end);
  return { ok: true, multiLine };
}

function inlineCommentBody(finding: ReviewFinding): string {
  const lines = [
    withOrPrefix(`**${finding.severity.toUpperCase()}** — ${finding.title}`),
    finding.evidence,
  ];
  if (finding.suggestedAction) {
    lines.push(`Suggested: ${finding.suggestedAction}`);
  }
  return lines.join("\n\n");
}

function toInlineComment(
  finding: ReviewFinding,
  multiLine: boolean,
): GithubInlineComment {
  const path = normalizePath(finding.filePath!);
  const lineStart = finding.lineStart!;
  const base: GithubInlineComment = {
    path,
    line: lineStart,
    side: "RIGHT",
    body: inlineCommentBody(finding),
  };
  if (multiLine) {
    return {
      ...base,
      start_line: lineStart,
      line: finding.lineEnd!,
      start_side: "RIGHT",
    };
  }
  return base;
}

/** Stable sort, most severe first, so the inline cap keeps important findings. */
function sortBySeverityDesc(
  findings: readonly ReviewFinding[],
): ReviewFinding[] {
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        severityRank(b.finding.severity) - severityRank(a.finding.severity) ||
        a.index - b.index,
    )
    .map((x) => x.finding);
}

export function severityCountsLine(findings: readonly ReviewFinding[]): string {
  const counts = new Map<string, number>();
  for (const f of findings) {
    counts.set(f.severity, (counts.get(f.severity) ?? 0) + 1);
  }
  const order = [...FINDING_SEVERITY_ORDER].reverse() as string[];
  const parts: string[] = [];
  for (const sev of order) {
    const n = counts.get(sev);
    if (n) {
      parts.push(`${n} ${sev}`);
    }
    counts.delete(sev);
  }
  for (const [sev, n] of counts) {
    parts.push(`${n} ${sev}`);
  }
  const noun = findings.length === 1 ? "comment" : "comments";
  return `${findings.length} ${noun}: ${parts.join(", ")}.`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function unplacedBullet({ finding, reason }: UnplacedFinding): string {
  const loc = finding.filePath
    ? `\`${normalizePath(finding.filePath)}${
        finding.lineStart != null && finding.lineStart > 0
          ? `:${finding.lineStart}`
          : ""
      }\``
    : finding.repo
      ? `\`${finding.repo}\``
      : "no file";
  const repoPrefix =
    reason === "cross-repo" && finding.repo ? `${finding.repo}:` : "";
  return `- **[${finding.severity.toUpperCase()}]** ${oneLine(finding.title)} (${repoPrefix}${loc}) — ${reason}`;
}

/** Render the minimal review body: marker, counts line, unreviewed-files line, and unplaced findings. */
export function renderReviewBody(
  plan: Pick<GithubReviewPlan, "marker" | "countsLine" | "unreviewedLine">,
  unplaced: readonly UnplacedFinding[],
): string {
  // The hidden marker stays first and unchanged so retry dedup still works.
  const parts = [plan.marker, "", withOrPrefix(plan.countsLine)];
  if (plan.unreviewedLine) {
    parts.push(plan.unreviewedLine);
  }
  if (unplaced.length > 0) {
    parts.push(
      "",
      `Not posted inline (${unplaced.length}):`,
      ...sortBySeverityDescUnplaced(unplaced).map(unplacedBullet),
    );
  }
  return parts.join("\n");
}

function sortBySeverityDescUnplaced(
  unplaced: readonly UnplacedFinding[],
): UnplacedFinding[] {
  return unplaced
    .map((u, index) => ({ u, index }))
    .sort(
      (a, b) =>
        severityRank(b.u.finding.severity) - severityRank(a.u.finding.severity) ||
        a.index - b.index,
    )
    .map((x) => x.u);
}

export function planGithubReview(
  result: ReviewResult,
  pull: Pick<
    GithubPullDetails,
    "owner" | "repo" | "headSha" | "filePaths" | "filePatches"
  >,
  options: Pick<GithubReviewBuildOptions, "repos"> = {},
): GithubReviewPlan {
  const findings = result.report?.findings ?? [];
  const inline: GithubReviewPlan["inline"] = [];
  const unplaced: UnplacedFinding[] = [];
  for (const finding of sortBySeverityDesc(findings)) {
    const placement = locateFinding(finding, pull, options.repos);
    if (!placement.ok) {
      unplaced.push({ finding, reason: placement.reason });
      continue;
    }
    if (inline.length >= MAX_INLINE_COMMENTS) {
      unplaced.push({
        finding,
        reason: `over the ${MAX_INLINE_COMMENTS} inline comment cap`,
      });
      continue;
    }
    inline.push({
      finding,
      comment: toInlineComment(finding, placement.multiLine),
    });
  }
  const unreviewedLine = unreviewedFilesLine(result);
  return {
    commitId: pull.headSha,
    marker: reviewIdMarker(result.reviewId),
    countsLine: severityCountsLine(findings),
    ...(unreviewedLine ? { unreviewedLine } : {}),
    inline,
    unplaced,
  };
}

export function payloadFromPlan(
  plan: GithubReviewPlan,
  inline: GithubReviewPlan["inline"] = plan.inline,
  unplaced: readonly UnplacedFinding[] = plan.unplaced,
): GithubReviewPayload {
  return {
    commit_id: plan.commitId,
    event: "COMMENT",
    body: renderReviewBody(plan, unplaced),
    comments: inline.map((c) => c.comment),
  };
}

export function buildGithubReviewPayload(
  result: ReviewResult,
  pull: Pick<
    GithubPullDetails,
    "owner" | "repo" | "headSha" | "filePaths" | "filePatches"
  >,
  options: GithubReviewBuildOptions = {},
): GithubReviewPayload {
  const marker = reviewIdMarker(result.reviewId);

  if (result.status === "failed") {
    const code = result.error?.code ?? "unknown_error";
    const message = result.error?.message ?? "An unknown error occurred.";
    return {
      commit_id: pull.headSha,
      event: "COMMENT",
      body: [
        withOrPrefix("## Code review failed"),
        marker,
        "",
        code,
        message,
      ].join("\n"),
      comments: [],
    };
  }

  const allFindings = result.report?.findings ?? [];
  const unreviewedLine = unreviewedFilesLine(result);
  if (allFindings.length === 0 && unreviewedLine) {
    // No findings, but part of the PR was not reviewed: say so instead of a clean result.
    return {
      commit_id: pull.headSha,
      event: "COMMENT",
      body: [
        marker,
        "",
        withOrPrefix(`No findings in the reviewed files. ${unreviewedLine}`),
      ].join("\n"),
      comments: [],
    };
  }
  if (allFindings.length === 0) {
    return {
      commit_id: pull.headSha,
      event: "COMMENT",
      body: [
        withOrPrefix("## Code review complete"),
        marker,
        "",
        NO_FINDINGS_SUMMARY,
      ].join("\n"),
      comments: [],
    };
  }

  return payloadFromPlan(planGithubReview(result, pull, options));
}
