/**
 * Detection of docs-only "Brain" PRs: every changed file is under the top-level
 * `Brain/` folder (team notes, stories, and docs). These PRs are skipped before any
 * Claude call, like branch-sync PRs. A PR that also changes any other file is reviewed.
 */

/** Top-level folder whose changes alone do not need a code review. */
export const BRAIN_DOCS_FOLDER = "Brain/";

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/** True when `path` is inside the top-level `Brain/` folder (case-sensitive, like git paths). */
export function isBrainDocsPath(path: string): boolean {
  return normalizePath(path).startsWith(BRAIN_DOCS_FOLDER);
}

/** True when there is at least one changed file and every one is under `Brain/`. */
export function isBrainDocsOnlyPr(paths: readonly string[]): boolean {
  const files = paths.map(normalizePath).filter(Boolean);
  return files.length > 0 && files.every(isBrainDocsPath);
}

/** Summary stored for a skipped docs-only Brain PR. */
export function brainDocsSkipSummary(fileCount: number): string {
  return (
    `OR skipped this review: ${fileCount === 1 ? "the only changed file is" : `all ${fileCount} changed files are`} under the top-level ` +
    `${BRAIN_DOCS_FOLDER} documentation folder (set SKIP_BRAIN_DOCS_PRS=false to review such PRs).`
  );
}
