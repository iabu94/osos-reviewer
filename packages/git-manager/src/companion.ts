import { TicketUnresolvedError } from "@osos-reviewer/shared";

export function extractTicketId(
  text: string,
  pattern: RegExp,
): string | null {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  const match = re.exec(text);
  return match ? match[0] : null;
}

/** True when ticket appears as a path segment boundary (not a prefix of a longer id). */
function branchContainsTicket(branch: string, ticketId: string): boolean {
  const escaped = ticketId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // no alphanumeric before; no digit after (so ABC-12 does not match ABC-123)
  const re = new RegExp(`(^|[^A-Za-z0-9])${escaped}(?!\\d)`);
  return re.test(branch);
}

export function resolveCompanionBranch(input: {
  branches: string[];
  ticketId: string | null;
  fallbackBranch: string;
}): { branch: string; usedFallback: boolean; reason: string } {
  if (input.ticketId === null) {
    throw new TicketUnresolvedError();
  }

  const matches = input.branches
    .filter((b) => b.startsWith("origin/") && !b.includes(" -> "))
    .filter((b) => branchContainsTicket(b, input.ticketId!))
    .sort((a, b) => a.localeCompare(b));

  if (matches.length === 0) {
    return {
      branch: input.fallbackBranch,
      usedFallback: true,
      reason: "no_ticket_branch",
    };
  }

  if (matches.length > 1) {
    return {
      branch: matches[0]!,
      usedFallback: false,
      reason: "ticket_match_ambiguous_first",
    };
  }

  return {
    branch: matches[0]!,
    usedFallback: false,
    reason: "ticket_match",
  };
}

/**
 * Every candidate with a branch for the ticket; when none has one, the first
 * candidate on the fallback branch.
 */
export function selectCompanions<T>(input: {
  candidates: Array<{ repo: T; branches: string[] }>;
  ticketId: string;
  fallbackBranch: string;
}): Array<{ repo: T; branch: string; usedFallback: boolean; reason: string }> {
  const resolved = input.candidates.map(({ repo, branches }) => ({
    repo,
    ...resolveCompanionBranch({
      branches,
      ticketId: input.ticketId,
      fallbackBranch: input.fallbackBranch,
    }),
  }));
  const matched = resolved.filter((r) => !r.usedFallback);
  return matched.length > 0 ? matched : resolved.slice(0, 1);
}
