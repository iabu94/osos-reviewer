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
