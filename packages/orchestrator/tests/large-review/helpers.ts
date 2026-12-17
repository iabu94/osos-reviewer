import type { ReviewFinding, ReviewMetadata, ReviewRequest } from "@osos-reviewer/shared";
import type { Cluster } from "../../src/large-review/types.js";

export function mkCluster(id: string, paths: string[] = [`src/${id}.ts`]): Cluster {
  return {
    id,
    name: `cluster-${id}`,
    files: paths.map((p) => ({
      path: p,
      diff: `DIFF-OF-${p}`,
      chars: 10,
      kind: "other" as const,
      status: "modified" as const,
    })),
    linkedFiles: [],
  };
}

export function mkFinding(over: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    category: "other",
    severity: "low",
    confidence: "potential",
    title: "Title",
    description: "d",
    evidence: "e",
    ...over,
  };
}

export const request = { reviewId: "r1", prUrl: "https://x/pr/1" } as unknown as ReviewRequest;
export const metadata = {
  primaryRepoId: "p",
  primaryBranch: "b",
  primaryHeadSha: "sha",
  targetBranch: "main",
  ticketId: "T-1",
  companions: [
    { repoId: "c", branch: "cb", usedFallback: false, reason: "r", worktreePath: "/wt/c", headSha: "s2" },
  ],
} as unknown as ReviewMetadata;
