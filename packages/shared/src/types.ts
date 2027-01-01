export type RepoRole = "backend" | "frontend";

export type DocumentCategory =
  | "coding-standards"
  | "architecture"
  | "security";

export type DocumentTechnology =
  | "angular"
  | "dotnet"
  | "database"
  | "general";

export interface EmbeddingConfig {
  provider: "openai_compatible" | "fake";
  baseUrl?: string;
  apiKey?: string;
  model: string;
  dimensions: 768;
}

export interface CodingStandardRule {
  ruleText: string;
  documentPath: string;
  documentTitle: string;
  section: string;
  category: DocumentCategory;
  technology: DocumentTechnology;
  score: number;
}

export interface RepoConfig {
  id: string;
  role: RepoRole;
  localPath: string;
  remoteUrl?: string;
  defaultBaseBranch: string;
  githubRepo?: string;
}

export type ReviewLifecycleStatus =
  | "accepted"
  | "running"
  | "completed"
  | "failed";

export interface TeamsConversationRef {
  serviceUrl: string;
  conversationId: string;
  activityId?: string;
  replyToId?: string;
}

export interface LargeReviewConfig {
  singlePassMaxChars: number;
  singlePassMaxFiles: number;
  clusterMaxChars: number;
  clusterConcurrency: number;
  totalTimeoutMs: number;
  /** Safety cap: clustered reviews with more clusters than this fail before any Claude call. */
  maxClusters: number;
}

export interface JiraContextConfig {
  /** True when Jira context should be fetched for reviews. */
  enabled: boolean;
  /** True when JIRA_CONTEXT_ENABLED was explicitly set to true. */
  requested: boolean;
  disabledReason?: "disabled" | "not_configured" | "missing_credentials" | "invalid_base_url";
  baseUrl: string;
  email: string;
  /** Secret. Never log. */
  apiToken: string;
  timeoutMs: number;
  maxChars: number;
  maxTickets: number;
  /** Optional allowlist of uppercase Jira project keys (e.g. ["FSC", "CM"]). */
  projectKeys?: string[];
}

export interface ToolboxContextConfig {
  /** True when toolbox reference context is prepared for reviews. */
  enabled: boolean;
  /** Local clone of the toolbox repository. */
  localPath: string;
  /** GitHub repository (owner/repo) used to list open toolbox PRs. */
  githubRepo: string;
  /** Toolbox branch used when no version can be derived from the PR branches. */
  fallbackBranch?: string;
  /** Maximum related open toolbox PRs checked out per review. */
  maxOpenPrs: number;
  /** Timeout for toolbox git fetch operations in ms. */
  fetchTimeoutMs: number;
}

export interface AppConfig {
  databaseUrl: string;
  worktreeRoot: string;
  claudeCliPath: string;
  /** Model for the comment re-review on `agent-review:addressed`. */
  addressedReviewModel?: string;
  knowledgeBasePath: string;
  embedding: EmbeddingConfig;
  ticketPattern: RegExp;
  repos: RepoConfig[];
  companionFallbackBranch: string;
  reviewTimeoutMs: number;
  teams: {
    webhookSecret: string;
    /** Power Automate HTTP trigger URL for replies (Teams App path). */
    replyFlowUrl: string;
    botAppId: string;
    botPassword: string;
    port: number;
  };
  githubToken?: string;
  /** Secret for verifying GitHub \`X-Hub-Signature-256\` on POST /github-hook. */
  githubWebhookSecret?: string;
  /** When true, Teams worker posts a COMMENT review to the trigger GitHub PR. */
  githubReviewDelivery: boolean;
  /**
   * Minimum finding severity that counts as actionable for GitHub review delivery
   * (inline comments and orp-review:pending). Default "medium".
   */
  githubReviewMinActionableSeverity?: FindingSeverity;
  /** Scope stacked PRs to commits on top of their closest open parent PR (default true). */
  stackedPrScoping: boolean;
  /** Skip branch-sync / promotion chore PRs in GitHub webhooks (default true). */
  skipBranchSyncPrs: boolean;
  /**
   * Skip docs-only PRs whose changed files are all under the top-level `Brain/` folder,
   * before any Claude call, in GitHub webhooks and in runReview (default true).
   */
  skipBrainDocsPrs?: boolean;
  /** Read-only ososerp-toolbox reference context for reviews. Absent means disabled. */
  toolboxContext?: ToolboxContextConfig;
  /** Optional Jira story context for reviews. Absent means not configured. */
  jiraContext?: JiraContextConfig;
  maxConcurrentReviews: number;
  reviewRetryMax: number;
  largeReview: LargeReviewConfig;
}

export interface ReviewRequest {
  prUrl: string;
  reviewId: string;
  teamsConversationRef?: TeamsConversationRef;
}

export interface CompanionRef {
  repoId: string;
  branch: string;
  usedFallback: boolean;
  reason: string;
  worktreePath: string;
  headSha: string;
}

export interface StackedParentRef {
  parentPrNumber: number;
  parentBranch: string;
  parentHeadSha: string;
  originalBaseBranch: string;
}

export interface ReviewMetadata {
  primaryRepoId: string;
  primaryBranch: string;
  targetBranch: string;
  /** Primary ticket id, or null when none was found in the title or branch. */
  ticketId: string | null;
  companions: CompanionRef[];
  worktrees: string[];
  diffChars: number;
  primaryHeadSha?: string;
  /**
   * Set when the PR is stacked on another open PR and the review diff was
   * scoped to the commits on top of that parent PR.
   */
  stackedParent?: StackedParentRef;
  /**
   * Set when the review was skipped on purpose before any Claude call (a clean skip,
   * not a failure). Nothing is posted to GitHub and no label is applied.
   */
  skipReason?: "brain_docs_only";
  /** Set when the PR base branch changed during the review and it was restarted once against the new base. */
  baseBranchChangedFrom?: string;
  largeReview?: {
    clusters: number;
    reviewedClusters: number;
    excludedFiles: number;
    unreviewedFiles: number;
  };
}

export type FindingCategory =
  | "integration"
  | "reusability"
  | "symbol_impact"
  | "coding_standard"
  | "other";

export type FindingSeverity =
  | "critical"
  | "high"
  | "medium"
  | "low"
  | "info";

/** Severities ordered from least to most severe. */
export const FINDING_SEVERITY_ORDER: readonly FindingSeverity[] = [
  "info",
  "low",
  "medium",
  "high",
  "critical",
];

export type FindingConfidence = "confirmed" | "potential";

export interface ReviewFinding {
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  title: string;
  description: string;
  evidence: string;
  repo?: string;
  filePath?: string;
  lineStart?: number | null;
  lineEnd?: number | null;
  relatedSymbol?: string;
  relatedStandard?: string;
  suggestedAction?: string;
}

export interface ReviewReport {
  summary: string;
  findings: ReviewFinding[];
}

export interface ReviewDiagnostics {
  durationMs?: number;
  durationApiMs?: number;
  numTurns?: number;
  sessionId?: string;
  totalCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export const NO_FINDINGS_SUMMARY =
  "No actionable issues were identified by this review. This does not guarantee the pull request is defect-free.";

export interface ReviewResult {
  reviewId: string;
  status: "completed" | "failed";
  metadata?: ReviewMetadata;
  claudeStdout?: string;
  error?: { code: string; message: string };
  report?: ReviewReport;
  diagnostics?: ReviewDiagnostics;
}

export type SymbolType =
  | "controller"
  | "endpoint"
  | "dto"
  | "service_method"
  | "validation_rule"
  | "entity"
  | "dbcontext_config"
  | "angular_service"
  | "http_call"
  | "interface"
  | "component"
  | "signal";

export type RelationshipType =
  | "calls"
  | "references"
  | "implements"
  | "maps_to"
  | "exposes"
  | "http_calls"
  | "validates"
  | "injects";

export type IndexScope = "baseline" | "pr";

export interface CodeSymbolRecord {
  id: number;
  repo: string;
  revision: string;
  branchTag: string | null;
  indexScope: IndexScope;
  reviewId: string | null;
  symbolType: SymbolType;
  symbolName: string;
  filePath: string;
  lineStart: number | null;
  lineEnd: number | null;
  signature: string;
  summary: string | null;
  metadata: Record<string, unknown>;
  commitSha: string;
  contentHash: string;
}

export type IntegrationMismatchKind =
  | "missing_backend"
  | "missing_frontend"
  | "method_mismatch"
  | "shape_mismatch";

export interface SymbolEvidence {
  repo: string;
  symbolName: string;
  symbolType: SymbolType;
  filePath: string;
  lineStart: number | null;
  lineEnd: number | null;
  signature: string;
}

export interface IntegrationMismatch {
  kind: IntegrationMismatchKind;
  summary: string;
  frontend?: SymbolEvidence;
  backend?: SymbolEvidence;
  detail?: {
    httpMethod?: string;
    path?: string;
    frontendProperties?: string[];
    backendProperties?: string[];
  };
}

export type ImpactedSymbol = SymbolEvidence & {
  via: RelationshipType | "seed";
  depth: number;
};

export type ReusabilityCandidate = SymbolEvidence & {
  score: number;
  explanation: string;
};

export interface CodeRelationshipRecord {
  id: number;
  repo: string;
  indexScope: IndexScope;
  reviewId: string | null;
  commitSha: string;
  sourceSymbolId: number;
  targetSymbolId: number | null;
  targetName: string | null;
  relationshipType: RelationshipType;
  filePath: string | null;
  lineStart: number | null;
}
