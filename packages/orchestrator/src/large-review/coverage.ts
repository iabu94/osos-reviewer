import type { ClusterOutcome, CoverageInfo } from "./types.js";

const MAX_NAMES = 10;

export function computeCoverage(opts: {
  outcomes: ClusterOutcome[];
  excluded: Array<{ path: string; reason: string }>;
}): CoverageInfo {
  const unreviewedFiles: string[] = [];
  const truncatedFiles: string[] = [];
  let reviewedClusters = 0;
  for (const o of opts.outcomes) {
    if (o.status === "reviewed") reviewedClusters++;
    else unreviewedFiles.push(...o.cluster.files.map((f) => f.path));
    for (const f of o.cluster.files) if (f.truncated) truncatedFiles.push(f.path);
  }
  return {
    totalClusters: opts.outcomes.length,
    reviewedClusters,
    unreviewedFiles,
    excluded: opts.excluded,
    truncatedFiles,
  };
}

function nameList(names: string[]): string {
  const shown = names.slice(0, MAX_NAMES).join(", ");
  return names.length > MAX_NAMES ? `${shown} and ${names.length - MAX_NAMES} more` : shown;
}

export function formatCoverage(c: CoverageInfo): string {
  const lines: string[] = [];
  if (c.unreviewedFiles.length > 0) {
    lines.push(
      `- Reviewed ${c.reviewedClusters} of ${c.totalClusters} clusters; not reviewed (failed or out of time): ${nameList(c.unreviewedFiles)}.`,
    );
  }
  if (c.excluded.length > 0) {
    const byReason = new Map<string, string[]>();
    for (const e of c.excluded) byReason.set(e.reason, [...(byReason.get(e.reason) ?? []), e.path]);
    for (const [reason, paths] of byReason) {
      lines.push(`- Excluded (${reason}): ${nameList(paths)}.`);
    }
  }
  if (c.truncatedFiles.length > 0) {
    lines.push(`- Diff truncated for review: ${nameList(c.truncatedFiles)}.`);
  }
  return lines.length === 0 ? "" : ["Coverage:", ...lines].join("\n");
}
