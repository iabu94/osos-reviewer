import type { ReviewReport } from "@osos-reviewer/shared";

export type FileKind =
  | "controller"
  | "endpoint"
  | "dto"
  | "service"
  | "repository"
  | "validator"
  | "component"
  | "migration"
  | "test"
  | "config"
  | "other";

export type FileStatus = "modified" | "added" | "deleted" | "renamed" | "binary";

export interface FileDiff {
  path: string;
  diff: string;
  chars: number;
  kind: FileKind;
  status: FileStatus;
  truncated?: boolean;
}

export interface TriageResult {
  reviewable: FileDiff[];
  excluded: Array<{ path: string; reason: string }>;
}

export interface LinkedFile {
  repo: string;
  path: string;
}

export interface Cluster {
  id: string;
  name: string;
  files: FileDiff[];
  linkedFiles: LinkedFile[];
}


/** Thrown by a cluster reviewer when the Claude call timed out; retried once (split in halves) when the deadline allows. */
export class ClusterTimeoutError extends Error {
  constructor(message = "Cluster review timed out") {
    super(message);
    this.name = "ClusterTimeoutError";
  }
}

export interface ClusterOutcome {
  cluster: Cluster;
  status: "reviewed" | "failed" | "skipped";
  report?: ReviewReport;
  error?: string;
}

export interface CoverageInfo {
  totalClusters: number;
  reviewedClusters: number;
  unreviewedFiles: string[];
  excluded: Array<{ path: string; reason: string }>;
  truncatedFiles: string[];
}
