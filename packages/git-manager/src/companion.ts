export type CompanionResolution = {
  branch: string;
  usedFallback: boolean;
  reason: string;
};

/** A companion-repo pull request as returned by the GitHub list-pulls API. */
export type CompanionPull = {
  number: number;
  title: string;
  state: string;
  mergedAt: string | null;
  updatedAt: string;
  headRef: string;
  baseRef: string;
  /** True when the PR is a draft. Draft PRs are still valid companion context. */
  draft?: boolean;
  /** GitHub login of the PR author, when available. */
  author?: string;
};

const DEFAULT_TICKET_SOURCE = "[A-Z]+-\\d+";

/**
 * Prefixes that appear in branch names (e.g. `sprint-17`, `v-14`, `main-1`)
 * and must not be treated as shared Jira/epic keys during heuristic matching.
 */
const NON_TICKET_BRANCH_PREFIXES = new Set([
  "SPRINT",
  "V",
  "VER",
  "VERSION",
  "MAIN",
  "MASTER",
  "DEV",
  "DEVELOP",
  "FEATURE",
  "RELEASE",
  "HOTFIX",
  "BUGFIX",
  "STAGE",
  "STAGING",
  "RC",
  "BUILD",
  "PR",
  "MR",
  "PHASE",
  "STEP",
  "PART",
  "LEVEL",
]);

const GENERIC_LEAF_NAMES = new Set([
  "main",
  "master",
  "develop",
  "dev",
  "feature",
  "fix",
  "bugfix",
  "hotfix",
  "update",
  "changes",
  "migration",
  "migrations",
  "qa",
  "staging",
  "release",
]);

const ROLE_TOKENS = new Set([
  "fe",
  "be",
  "ui",
  "api",
  "frontend",
  "backend",
]);

const TITLE_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "that",
  "this",
  "add",
  "added",
  "adding",
  "fix",
  "fixed",
  "fixing",
  "update",
  "updated",
  "updating",
  "feat",
  "chore",
  "refactor",
  "changes",
  "change",
]);

const HEURISTIC_MIN_SCORE = 45;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Placeholder / sync ticket ids.
 *
 * Filter on the numeric part of `PREFIX-NUMBER`:
 * - all zeros, e.g. `TM-0000`, `FM-000`, `00000` (`/^0+$/`);
 * - four or more leading zeros followed by a single digit, e.g. `FSC-00001`
 *   (`/^0{4,}\d$/`).
 *
 * Zero-padded real tickets with fewer leading zeros are kept, e.g. `CM-0001`
 * (three leading zeros), `FSC-555`, `FM-1759`.
 */
export function isPlaceholderTicketId(ticketId: string): boolean {
  const dash = ticketId.lastIndexOf("-");
  if (dash < 0) {
    return false;
  }
  const digits = ticketId.slice(dash + 1);
  return /^0+$/.test(digits) || /^0{4,}\d$/.test(digits);
}

/**
 * Ticket matcher derived from the configured pattern: case-insensitive, and for
 * the default `PREFIX-NUMBER` shape the separator may also be `/` so slash
 * forms such as `FM/1759` are found. Custom patterns are otherwise respected.
 */
function ticketMatcher(pattern: RegExp): RegExp {
  let source = pattern.source;
  if (source === DEFAULT_TICKET_SOURCE) {
    source = "[A-Z]+[-/]\\d+";
  }
  const flags = new Set(pattern.flags.replace(/[gy]/g, "").split(""));
  flags.add("g");
  flags.add("i");
  return new RegExp(source, [...flags].join(""));
}

/** Uppercase, with a slash separator turned into a dash (`fm/1759` -> `FM-1759`). */
function normalizeTicketId(raw: string): string {
  return raw.toUpperCase().replace(/^([A-Z0-9]+)\/(\d+)$/i, "$1-$2");
}

/**
 * All unique, non-placeholder ticket ids in `text`, normalized to uppercase
 * `PREFIX-NUMBER`, in order of appearance.
 */
export function extractTicketIds(text: string, pattern: RegExp): string[] {
  const re = ticketMatcher(pattern);
  const out: string[] = [];
  for (const match of text.matchAll(re)) {
    const id = normalizeTicketId(match[0]);
    if (!isPlaceholderTicketId(id) && !out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

/** First real ticket id in `text`, or null. */
export function extractTicketId(
  text: string,
  pattern: RegExp,
): string | null {
  return extractTicketIds(text, pattern)[0] ?? null;
}

/**
 * Ticket ids for a PR: the title first, then the head branch only when the
 * title has no real ticket id. Empty when neither has one.
 */
export function resolvePrTicketIds(input: {
  title?: string;
  headRef: string;
  pattern: RegExp;
}): string[] {
  const fromTitle = input.title
    ? extractTicketIds(input.title, input.pattern)
    : [];
  return fromTitle.length > 0
    ? fromTitle
    : extractTicketIds(input.headRef, input.pattern);
}

/** Matches `FM-1759` in a branch written as `FM-1759`, `fm-1759` or `FM/1759`. */
function ticketBranchRegExp(ticketId: string): RegExp {
  const dash = ticketId.lastIndexOf("-");
  const prefix = dash > 0 ? ticketId.slice(0, dash) : "";
  const number = dash > 0 ? ticketId.slice(dash + 1) : "";
  if (prefix && /^\d+$/.test(number)) {
    // no alphanumeric before; no digit after (so ABC-12 does not match ABC-123)
    return new RegExp(
      `(^|[^A-Za-z0-9])${escapeRegExp(prefix)}[-/]${escapeRegExp(number)}(?!\\d)`,
      "i",
    );
  }
  const escaped = escapeRegExp(ticketId);
  return new RegExp(`(^|[^A-Za-z0-9])${escaped}(?!\\d)`, "i");
}

/** True when ticket appears as a path segment boundary (not a prefix of a longer id). */
function branchContainsTicket(branch: string, ticketId: string): boolean {
  return ticketBranchRegExp(ticketId).test(branch);
}

function remoteRefs(branches: string[]): string[] {
  return branches
    .map((b) => b.trim())
    .filter((b) => b.startsWith("origin/") && !b.includes(" -> "));
}

function toRemoteRef(branch: string): string {
  return branch.startsWith("origin/") ? branch : `origin/${branch}`;
}

function ticketBranches(branches: string[], ticketIds: string[]): string[] {
  return remoteRefs(branches)
    .filter((b) => ticketIds.some((t) => branchContainsTicket(b, t)))
    .sort((a, b) => a.localeCompare(b));
}

type PullMatch = { pull: CompanionPull; branch: string };
type ScoredPullMatch = PullMatch & { score: number };

function updatedDesc(a: CompanionPull, b: CompanionPull): number {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number;
}

/**
 * Normalizes a branch name for FE/BE companion comparison by lowercasing,
 * stripping `origin/`, dropping standalone role segments (`/fe/`, `/be/`, ...),
 * and stripping trailing role suffixes (`-fe`, `-be`, `_frontend`, ...).
 */
export function normalizeBranchForCompanion(ref: string): string {
  const stripped = ref.trim().replace(/^origin\//i, "").toLowerCase();
  const segments = stripped
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !ROLE_TOKENS.has(s))
    .map((s) =>
      s.replace(/[-_](?:fe|be|ui|api|frontend|backend)$/i, ""),
    )
    .filter(Boolean);
  return segments.join("/");
}

function branchLeaf(normalizedBranch: string): string {
  const parts = normalizedBranch.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function tokenizeLeaf(leaf: string): Set<string> {
  const expanded = leaf.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  const tokens = expanded
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !ROLE_TOKENS.has(t));
  return new Set(tokens);
}

function tokenizeTitle(title: string): Set<string> {
  const cleaned = title
    .replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, "")
    .replace(/\[[A-Za-z][A-Za-z0-9]+-\d+\]/g, " ")
    .toLowerCase();
  const tokens = cleaned
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !TITLE_STOP_WORDS.has(t));
  return new Set(tokens);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter++;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function extractBranchEpicKeys(headRef: string, pattern: RegExp): string[] {
  return extractTicketIds(headRef, pattern).filter((id) => {
    const dash = id.lastIndexOf("-");
    const prefix = dash > 0 ? id.slice(0, dash) : id;
    return !NON_TICKET_BRANCH_PREFIXES.has(prefix);
  });
}

function scoreHeuristicCandidate(input: {
  primaryHeadRef?: string;
  primaryTitle?: string;
  primaryAuthor?: string;
  primaryBaseRef?: string;
  pull: CompanionPull;
  pattern: RegExp;
}): { score: number; hasContentSignal: boolean } {
  let score = 0;
  let hasContentSignal = false;

  if (input.primaryHeadRef) {
    const normPrimary = normalizeBranchForCompanion(input.primaryHeadRef);
    const normCandidate = normalizeBranchForCompanion(input.pull.headRef);
    if (normPrimary && normPrimary === normCandidate) {
      score += 60;
      hasContentSignal = true;
    } else {
      const leafA = branchLeaf(normPrimary);
      const leafB = branchLeaf(normCandidate);
      if (
        leafA &&
        leafA === leafB &&
        leafA.length >= 6 &&
        !GENERIC_LEAF_NAMES.has(leafA)
      ) {
        score += 35;
        hasContentSignal = true;
      } else {
        const tokA = tokenizeLeaf(leafA);
        const tokB = tokenizeLeaf(leafB);
        if (tokA.size >= 2 && tokB.size >= 2) {
          const sim = jaccard(tokA, tokB);
          if (sim >= 0.5) {
            score += Math.round(sim * 25);
            hasContentSignal = true;
          }
        }
      }
    }

    const primaryBranchKeys = extractBranchEpicKeys(
      input.primaryHeadRef,
      input.pattern,
    );
    if (primaryBranchKeys.length > 0) {
      const candidateBranchKeys = new Set(
        extractBranchEpicKeys(input.pull.headRef, input.pattern),
      );
      if (primaryBranchKeys.some((k) => candidateBranchKeys.has(k))) {
        score += 15;
      }
    }
  }

  if (input.primaryTitle && input.pull.title) {
    const titleA = tokenizeTitle(input.primaryTitle);
    const titleB = tokenizeTitle(input.pull.title);
    if (titleA.size >= 2 && titleB.size >= 2) {
      const sim = jaccard(titleA, titleB);
      if (sim >= 0.75) {
        score += 35;
        hasContentSignal = true;
      } else if (sim >= 0.5) {
        score += 25;
        hasContentSignal = true;
      } else if (sim >= 0.35) {
        score += 15;
        hasContentSignal = true;
      }
    }
  }

  if (
    input.primaryAuthor &&
    input.pull.author &&
    input.primaryAuthor.toLowerCase() === input.pull.author.toLowerCase()
  ) {
    score += 15;
  }

  if (input.primaryBaseRef && input.pull.baseRef === input.primaryBaseRef) {
    score += 5;
  }

  return { score, hasContentSignal };
}

/**
 * Companion PRs (other than `excludeNumber`) whose title or head ref carries
 * one of the ticket ids, split into open and merged. Closed-unmerged PRs are
 * ignored, as are PRs whose candidate branch is missing from `origin`.
 * Open PRs (including drafts) use `head.ref`; merged PRs use `base.ref`
 * (merged head branches are usually deleted).
 */
function matchCompanionPulls(input: {
  pulls: CompanionPull[];
  branches: string[];
  ticketIds: string[];
  pattern: RegExp;
  excludeNumber?: number;
}): { open: PullMatch[]; merged: PullMatch[] } {
  const refs = new Set(remoteRefs(input.branches));
  const open: PullMatch[] = [];
  const merged: PullMatch[] = [];
  for (const pull of input.pulls) {
    if (pull.number === input.excludeNumber) {
      continue;
    }
    const ids = [
      ...extractTicketIds(pull.title, input.pattern),
      ...extractTicketIds(pull.headRef, input.pattern),
    ];
    if (!ids.some((id) => input.ticketIds.includes(id))) {
      continue;
    }
    if (pull.mergedAt !== null) {
      const branch = toRemoteRef(pull.baseRef);
      if (refs.has(branch)) {
        merged.push({ pull, branch });
      }
    } else if (pull.state === "open") {
      const branch = toRemoteRef(pull.headRef);
      if (refs.has(branch)) {
        open.push({ pull, branch });
      }
    }
  }
  return { open, merged };
}

/**
 * Fallback heuristic companion PR matching for FE/BE pairs with different Jira
 * ticket keys (e.g. separate FE/BE stories under the same epic). Requires both
 * a content signal (branch or title similarity) and a minimum score so sharing
 * only an epic key or author never pairs unrelated PRs.
 */
function matchHeuristicCompanionPulls(input: {
  pulls: CompanionPull[];
  branches: string[];
  primaryHeadRef?: string;
  primaryTitle?: string;
  primaryAuthor?: string;
  primaryBaseRef?: string;
  pattern: RegExp;
  excludeNumber?: number;
}): { open: ScoredPullMatch[]; merged: ScoredPullMatch[] } {
  if (!input.primaryHeadRef && !input.primaryTitle) {
    return { open: [], merged: [] };
  }
  const refs = new Set(remoteRefs(input.branches));
  const open: ScoredPullMatch[] = [];
  const merged: ScoredPullMatch[] = [];

  for (const pull of input.pulls) {
    if (pull.number === input.excludeNumber) {
      continue;
    }
    let branch: string | null = null;
    let bucket: ScoredPullMatch[] | null = null;
    if (pull.mergedAt !== null) {
      const candidate = toRemoteRef(pull.baseRef);
      if (refs.has(candidate)) {
        branch = candidate;
        bucket = merged;
      }
    } else if (pull.state === "open") {
      const candidate = toRemoteRef(pull.headRef);
      if (refs.has(candidate)) {
        branch = candidate;
        bucket = open;
      }
    }
    if (!branch || !bucket) {
      continue;
    }

    const { score, hasContentSignal } = scoreHeuristicCandidate({
      primaryHeadRef: input.primaryHeadRef,
      primaryTitle: input.primaryTitle,
      primaryAuthor: input.primaryAuthor,
      primaryBaseRef: input.primaryBaseRef,
      pull,
      pattern: input.pattern,
    });
    if (hasContentSignal && score >= HEURISTIC_MIN_SCORE) {
      bucket.push({ pull, branch, score });
    }
  }
  return { open, merged };
}

/** Same base branch as the primary PR first, then non-draft, then most recently updated. */
function pickPull(matches: PullMatch[], primaryBaseRef?: string): {
  chosen: PullMatch;
  ambiguous: boolean;
} {
  const sorted = [...matches].sort((a, b) => {
    if (primaryBaseRef) {
      const aSame = a.pull.baseRef === primaryBaseRef ? 0 : 1;
      const bSame = b.pull.baseRef === primaryBaseRef ? 0 : 1;
      if (aSame !== bSame) {
        return aSame - bSame;
      }
    }
    const aDraft = a.pull.draft ? 1 : 0;
    const bDraft = b.pull.draft ? 1 : 0;
    if (aDraft !== bDraft) {
      return aDraft - bDraft;
    }
    return updatedDesc(a.pull, b.pull);
  });
  return { chosen: sorted[0]!, ambiguous: matches.length > 1 };
}

/** Highest heuristic score first, then same base branch, non-draft, most recently updated. */
function pickScoredPull(matches: ScoredPullMatch[], primaryBaseRef?: string): {
  chosen: ScoredPullMatch;
  ambiguous: boolean;
} {
  const sorted = [...matches].sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (primaryBaseRef) {
      const aSame = a.pull.baseRef === primaryBaseRef ? 0 : 1;
      const bSame = b.pull.baseRef === primaryBaseRef ? 0 : 1;
      if (aSame !== bSame) {
        return aSame - bSame;
      }
    }
    const aDraft = a.pull.draft ? 1 : 0;
    const bDraft = b.pull.draft ? 1 : 0;
    if (aDraft !== bDraft) {
      return aDraft - bDraft;
    }
    return updatedDesc(a.pull, b.pull);
  });
  const topScore = sorted[0]!.score;
  const tiedAtTop = sorted.filter((m) => m.score === topScore).length > 1;
  return { chosen: sorted[0]!, ambiguous: tiedAtTop };
}

export type ResolveCompanionInput = {
  branches: string[];
  /** Real ticket ids of the primary PR (first is primary); empty/null when none. */
  ticketIds?: string[];
  ticketId?: string | null;
  /** Companion PRs from GitHub; omitted when unavailable. */
  pulls?: CompanionPull[];
  ticketPattern?: RegExp;
  /** Primary PR's head branch, used for heuristic companion matching. */
  primaryHeadRef?: string;
  /** Primary PR's title, used for heuristic companion matching. */
  primaryTitle?: string;
  /** Primary PR's author login, used for heuristic companion matching. */
  primaryAuthor?: string;
  /** Primary PR's target branch, e.g. `feature/fleet/version/0.14.0`. */
  primaryBaseRef?: string;
  /** Companion repo's configured default base branch. */
  defaultBaseBranch?: string;
  /** `COMPANION_FALLBACK_BRANCH`. */
  fallbackBranch: string;
  /** Primary PR number, skipped when the companion repo is the primary repo. */
  excludePullNumber?: number;
};

function ticketIdsOf(input: {
  ticketIds?: string[];
  ticketId?: string | null;
}): string[] {
  if (input.ticketIds) {
    return input.ticketIds;
  }
  return input.ticketId ? [input.ticketId] : [];
}

/**
 * Companion branch for one repo, in priority order:
 * 1. exact ticket-id match: open companion PR head branch (including drafts);
 *    existing `origin/*` branch carrying the ticket id; merged companion PR
 *    base branch;
 * 2. heuristic companion PR match across different Jira keys (normalized branch
 *    name, title similarity, shared branch epic key, same author): open PRs
 *    first, then merged PRs;
 * 3. the primary PR's base branch, if the companion repo has it;
 * 4. the companion repo's default base branch, else `fallbackBranch`.
 * Never throws for a missing ticket.
 */
export function resolveCompanionBranch(
  input: ResolveCompanionInput,
): CompanionResolution {
  const ticketIds = ticketIdsOf(input);
  const refs = new Set(remoteRefs(input.branches));
  const pattern = input.ticketPattern ?? new RegExp(DEFAULT_TICKET_SOURCE);

  if (ticketIds.length > 0) {
    const { open, merged } = input.pulls
      ? matchCompanionPulls({
          pulls: input.pulls,
          branches: input.branches,
          ticketIds,
          pattern,
          excludeNumber: input.excludePullNumber,
        })
      : { open: [], merged: [] };

    if (open.length > 0) {
      const { chosen, ambiguous } = pickPull(open, input.primaryBaseRef);
      return {
        branch: chosen.branch,
        usedFallback: false,
        reason: ambiguous ? "companion_pr_ambiguous" : "companion_pr_open",
      };
    }

    const matches = ticketBranches(input.branches, ticketIds);
    if (matches.length > 0) {
      return {
        branch: matches[0]!,
        usedFallback: false,
        reason:
          matches.length > 1 ? "ticket_match_ambiguous_first" : "ticket_match",
      };
    }

    if (merged.length > 0) {
      const { chosen, ambiguous } = pickPull(merged, input.primaryBaseRef);
      return {
        branch: chosen.branch,
        usedFallback: false,
        reason: ambiguous
          ? "companion_pr_ambiguous"
          : "companion_pr_merged_base",
      };
    }
  }

  if (input.pulls && input.pulls.length > 0) {
    const { open, merged } = matchHeuristicCompanionPulls({
      pulls: input.pulls,
      branches: input.branches,
      primaryHeadRef: input.primaryHeadRef,
      primaryTitle: input.primaryTitle,
      primaryAuthor: input.primaryAuthor,
      primaryBaseRef: input.primaryBaseRef,
      pattern,
      excludeNumber: input.excludePullNumber,
    });

    if (open.length > 0) {
      const { chosen, ambiguous } = pickScoredPull(open, input.primaryBaseRef);
      return {
        branch: chosen.branch,
        usedFallback: false,
        reason: ambiguous
          ? "companion_pr_heuristic_ambiguous"
          : "companion_pr_heuristic_open",
      };
    }

    if (merged.length > 0) {
      const { chosen, ambiguous } = pickScoredPull(merged, input.primaryBaseRef);
      return {
        branch: chosen.branch,
        usedFallback: false,
        reason: ambiguous
          ? "companion_pr_heuristic_ambiguous"
          : "companion_pr_heuristic_merged_base",
      };
    }
  }

  if (input.primaryBaseRef) {
    const sameBase = toRemoteRef(input.primaryBaseRef);
    if (refs.has(sameBase)) {
      return { branch: sameBase, usedFallback: true, reason: "same_base_branch" };
    }
  }

  const noMatchReason = ticketIds.length === 0 ? "no_ticket" : "no_ticket_branch";
  if (input.defaultBaseBranch) {
    const defaultRef = toRemoteRef(input.defaultBaseBranch);
    if (refs.has(defaultRef)) {
      return { branch: defaultRef, usedFallback: true, reason: noMatchReason };
    }
  }
  return {
    branch: toRemoteRef(input.fallbackBranch),
    usedFallback: true,
    reason: noMatchReason,
  };
}

/**
 * Every candidate with a ticket-specific or heuristically matched companion
 * branch; when none has one, the first candidate's fallback resolution.
 */
export function selectCompanions<T>(
  input: Omit<ResolveCompanionInput, "branches" | "defaultBaseBranch" | "pulls" | "excludePullNumber"> & {
    candidates: Array<{
      repo: T;
      branches: string[];
      pulls?: CompanionPull[];
      defaultBaseBranch?: string;
      excludePullNumber?: number;
    }>;
  },
): Array<{ repo: T } & CompanionResolution> {
  const { candidates, ...rest } = input;
  const resolved = candidates.map(
    ({ repo, branches, pulls, defaultBaseBranch, excludePullNumber }) => ({
      repo,
      ...resolveCompanionBranch({
        ...rest,
        branches,
        pulls,
        defaultBaseBranch,
        excludePullNumber,
      }),
    }),
  );
  const matched = resolved.filter((r) => !r.usedFallback);
  return matched.length > 0 ? matched : resolved.slice(0, 1);
}
