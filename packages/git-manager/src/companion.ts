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
};

const DEFAULT_TICKET_SOURCE = "[A-Z]+-\\d+";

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

function updatedDesc(a: CompanionPull, b: CompanionPull): number {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number;
}

/**
 * Companion PRs (other than `excludeNumber`) whose title or head ref carries
 * one of the ticket ids, split into open and merged. Closed-unmerged PRs are
 * ignored, as are PRs whose candidate branch is missing from `origin`.
 * Open PRs use `head.ref`; merged PRs use `base.ref` (merged head branches
 * are usually deleted).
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

/** Same base branch as the primary PR first, then most recently updated. */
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
    return updatedDesc(a.pull, b.pull);
  });
  return { chosen: sorted[0]!, ambiguous: matches.length > 1 };
}

export type ResolveCompanionInput = {
  branches: string[];
  /** Real ticket ids of the primary PR (first is primary); empty/null when none. */
  ticketIds?: string[];
  ticketId?: string | null;
  /** Companion PRs from GitHub; omitted when unavailable. */
  pulls?: CompanionPull[];
  ticketPattern?: RegExp;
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
 * 1. open companion PR head branch; existing `origin/*` branch carrying the
 *    ticket id; merged companion PR base branch;
 * 2. the primary PR's base branch, if the companion repo has it;
 * 3. the companion repo's default base branch, else `fallbackBranch`.
 * Never throws for a missing ticket.
 */
export function resolveCompanionBranch(
  input: ResolveCompanionInput,
): CompanionResolution {
  const ticketIds = ticketIdsOf(input);
  const refs = new Set(remoteRefs(input.branches));

  if (ticketIds.length > 0) {
    const pattern = input.ticketPattern ?? new RegExp(DEFAULT_TICKET_SOURCE);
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
 * Every candidate with a ticket-specific branch (companion PR or ticket
 * branch); when none has one, the first candidate's fallback resolution.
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
