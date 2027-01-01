import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { ConfigError } from "./errors.js";
import {
  FINDING_SEVERITY_ORDER,
  type AppConfig,
  type FindingSeverity,
  type JiraContextConfig,
  type RepoConfig,
  type ToolboxContextConfig,
} from "./types.js";

const DEFAULT_TICKET_PATTERN = "[A-Z]+-\\d+";
const DEFAULT_FALLBACK = "origin/develop";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CLAUDE = "claude";
const DEFAULT_ADDRESSED_REVIEW_MODEL = "sonnet";
const DEFAULT_KNOWLEDGE_BASE_PATH = "knowledge-base";
const DEFAULT_EMBEDDING_PROVIDER = "openai_compatible";
const DEFAULT_EMBEDDING_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
const DEFAULT_TEAMS_WEBHOOK_PORT = 3080;
const DEFAULT_MAX_CONCURRENT_REVIEWS = 2;
const DEFAULT_REVIEW_RETRY_MAX = 2;
const DEFAULT_MIN_ACTIONABLE_SEVERITY: FindingSeverity = "medium";
const DEFAULT_JIRA_TIMEOUT_MS = 8_000;
const DEFAULT_JIRA_MAX_CHARS = 8_000;
const DEFAULT_JIRA_MAX_TICKETS = 4;

/**
 * Optional Jira story context. Enabled by default when JIRA_BASE_URL,
 * JIRA_EMAIL and JIRA_API_TOKEN are all set; JIRA_CONTEXT_ENABLED=false disables
 * it, and JIRA_CONTEXT_ENABLED=true with incomplete credentials leaves it
 * disabled (reviews fail open without Jira context). Never throws, so a bad
 * Jira setting cannot stop the service.
 */
function jiraContextConfig(env: NodeJS.ProcessEnv): JiraContextConfig {
  const baseUrl = env.JIRA_BASE_URL?.trim() ?? "";
  const email = env.JIRA_EMAIL?.trim() ?? "";
  const apiToken = env.JIRA_API_TOKEN?.trim() ?? "";
  const flag = env.JIRA_CONTEXT_ENABLED?.trim().toLowerCase();
  const hasCredentials = Boolean(baseUrl && email && apiToken);
  const validUrl = /^https?:\/\/\S+$/i.test(baseUrl);
  let enabled = hasCredentials && validUrl;
  let disabledReason: JiraContextConfig["disabledReason"];
  if (flag === "false" || flag === "0") {
    enabled = false;
    disabledReason = "disabled";
  } else if (!hasCredentials) {
    disabledReason =
      baseUrl || email || apiToken || flag === "true" || flag === "1"
        ? "missing_credentials"
        : "not_configured";
  } else if (!validUrl) {
    disabledReason = "invalid_base_url";
  }
  const intOr = (key: string, fallback: number): number => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };
  const rawProjectKeys = env.JIRA_PROJECT_KEYS?.trim();
  const projectKeys = rawProjectKeys
    ? [
        ...new Set(
          rawProjectKeys
            .split(",")
            .map((k) => k.trim().toUpperCase())
            .filter(Boolean),
        ),
      ]
    : undefined;
  return {
    enabled,
    requested: flag === "true" || flag === "1",
    ...(disabledReason ? { disabledReason } : {}),
    baseUrl: baseUrl.replace(/\/+$/, ""),
    email,
    apiToken,
    timeoutMs: intOr("JIRA_TIMEOUT_MS", DEFAULT_JIRA_TIMEOUT_MS),
    maxChars: intOr("JIRA_MAX_CHARS", DEFAULT_JIRA_MAX_CHARS),
    maxTickets: DEFAULT_JIRA_MAX_TICKETS,
    ...(projectKeys && projectKeys.length > 0 ? { projectKeys } : {}),
  };
}

const DEFAULT_TOOLBOX_GITHUB_REPO = "pbsgears/ososerp-toolbox";

/**
 * Read-only ososerp-toolbox reference context. Enabled by default; disabled with
 * TOOLBOX_CONTEXT_ENABLED=false. TOOLBOX_LOCAL_PATH defaults to
 * <parent of the first configured repo>/ososerp-toolbox. Never throws.
 */
function toolboxContextConfig(
  env: NodeJS.ProcessEnv,
  repos: RepoConfig[],
): ToolboxContextConfig {
  const flag = env.TOOLBOX_CONTEXT_ENABLED?.trim().toLowerCase();
  const enabled = !(flag === "false" || flag === "0");
  const explicit = env.TOOLBOX_LOCAL_PATH?.trim();
  const firstRepo = repos[0]?.localPath;
  const localPath =
    explicit ||
    (firstRepo ? join(dirname(resolve(firstRepo)), "ososerp-toolbox") : "ososerp-toolbox");
  const intOr = (key: string, fallback: number): number => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };
  const fallbackBranch = env.TOOLBOX_FALLBACK_BRANCH?.trim();
  return {
    enabled,
    localPath,
    githubRepo: env.TOOLBOX_GITHUB_REPO?.trim() || DEFAULT_TOOLBOX_GITHUB_REPO,
    ...(fallbackBranch ? { fallbackBranch } : {}),
    maxOpenPrs: intOr("TOOLBOX_MAX_OPEN_PRS", 3),
    fetchTimeoutMs: intOr("TOOLBOX_FETCH_TIMEOUT_MS", 60_000),
  };
}

function minActionableSeverity(env: NodeJS.ProcessEnv): FindingSeverity {
  const raw = env.GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY?.trim().toLowerCase();
  if (!raw) {
    return DEFAULT_MIN_ACTIONABLE_SEVERITY;
  }
  if (!(FINDING_SEVERITY_ORDER as readonly string[]).includes(raw)) {
    throw new ConfigError(
      `GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY must be one of ${FINDING_SEVERITY_ORDER.join(", ")}`,
    );
  }
  return raw as FindingSeverity;
}

function positiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${key} must be a positive integer`);
  }
  return value;
}

function requireTeamsEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  label: string,
): string {
  const value = env[key];
  if (!value) {
    throw new ConfigError(`${label} is required when REQUIRE_TEAMS is true`);
  }
  return value;
}

const repoSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["backend", "frontend"]),
  localPath: z.string().min(1),
  remoteUrl: z.string().optional(),
  defaultBaseBranch: z.string().min(1),
  githubRepo: z.string().optional(),
});

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new ConfigError("DATABASE_URL is required");
  }

  const worktreeRoot = env.WORKTREE_ROOT;
  if (!worktreeRoot) {
    throw new ConfigError("WORKTREE_ROOT is required");
  }

  if (!env.REPOS_JSON) {
    throw new ConfigError("REPOS_JSON is required");
  }

  let reposRaw: unknown;
  try {
    reposRaw = JSON.parse(env.REPOS_JSON);
  } catch {
    throw new ConfigError("REPOS_JSON must be valid JSON");
  }

  const parsed = z.array(repoSchema).safeParse(reposRaw);
  if (!parsed.success) {
    throw new ConfigError(`REPOS_JSON invalid: ${parsed.error.message}`);
  }

  const repos: RepoConfig[] = parsed.data;
  const patternSource = env.TICKET_PATTERN ?? DEFAULT_TICKET_PATTERN;
  const embeddingProvider =
    env.EMBEDDING_PROVIDER ?? DEFAULT_EMBEDDING_PROVIDER;

  if (
    embeddingProvider !== "openai_compatible" &&
    embeddingProvider !== "fake"
  ) {
    throw new ConfigError(
      "EMBEDDING_PROVIDER must be openai_compatible or fake",
    );
  }

  if (embeddingProvider === "openai_compatible" && !env.EMBEDDING_API_KEY) {
    throw new ConfigError(
      "EMBEDDING_API_KEY is required when EMBEDDING_PROVIDER is openai_compatible",
    );
  }

  const requireTeams = env.REQUIRE_TEAMS === "true";
  const teamsWebhookSecret = requireTeams
    ? requireTeamsEnv(env, "TEAMS_WEBHOOK_SECRET", "TEAMS_WEBHOOK_SECRET")
    : (env.TEAMS_WEBHOOK_SECRET ?? "");
  const teamsReplyFlowUrl = env.TEAMS_REPLY_FLOW_URL ?? "";
  const teamsBotAppId = env.TEAMS_BOT_APP_ID ?? "";
  const teamsBotPassword = env.TEAMS_BOT_PASSWORD ?? "";
  if (requireTeams) {
    const hasFlow = teamsReplyFlowUrl.length > 0;
    const hasBot = teamsBotAppId.length > 0 && teamsBotPassword.length > 0;
    if (!hasFlow && !hasBot) {
      throw new ConfigError(
        "When REQUIRE_TEAMS is true, set TEAMS_REPLY_FLOW_URL or both TEAMS_BOT_APP_ID and TEAMS_BOT_PASSWORD",
      );
    }
  }

  const teamsPort = env.TEAMS_WEBHOOK_PORT
    ? Number(env.TEAMS_WEBHOOK_PORT)
  : DEFAULT_TEAMS_WEBHOOK_PORT;
  const maxConcurrentReviews = env.MAX_CONCURRENT_REVIEWS
    ? Number(env.MAX_CONCURRENT_REVIEWS)
    : DEFAULT_MAX_CONCURRENT_REVIEWS;
  const reviewRetryMax = env.REVIEW_RETRY_MAX
    ? Number(env.REVIEW_RETRY_MAX)
    : DEFAULT_REVIEW_RETRY_MAX;

  return {
    databaseUrl,
    worktreeRoot,
    claudeCliPath: env.CLAUDE_CLI_PATH ?? DEFAULT_CLAUDE,
    addressedReviewModel:
      env.ADDRESSED_REVIEW_MODEL?.trim() || DEFAULT_ADDRESSED_REVIEW_MODEL,
    knowledgeBasePath:
      env.KNOWLEDGE_BASE_PATH ?? DEFAULT_KNOWLEDGE_BASE_PATH,
    embedding: {
      provider: embeddingProvider,
      baseUrl: env.EMBEDDING_BASE_URL ?? DEFAULT_EMBEDDING_BASE_URL,
      apiKey: env.EMBEDDING_API_KEY,
      model: env.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL,
      dimensions: 768,
    },
    ticketPattern: new RegExp(patternSource),
    repos,
    companionFallbackBranch:
      env.COMPANION_FALLBACK_BRANCH ?? DEFAULT_FALLBACK,
    reviewTimeoutMs: env.REVIEW_TIMEOUT_MS
      ? Number(env.REVIEW_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS,
    teams: {
      webhookSecret: teamsWebhookSecret,
      replyFlowUrl: teamsReplyFlowUrl,
      botAppId: teamsBotAppId,
      botPassword: teamsBotPassword,
      port: teamsPort,
    },
    githubToken: env.GITHUB_TOKEN || undefined,
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET || undefined,
    githubReviewDelivery:
      Boolean(env.GITHUB_TOKEN) && env.GITHUB_REVIEW_DELIVERY !== "false",
    githubReviewMinActionableSeverity: minActionableSeverity(env),
    stackedPrScoping: env.STACKED_PR_SCOPING !== "false",
    skipBranchSyncPrs: env.SKIP_BRANCH_SYNC_PRS !== "false",
    skipBrainDocsPrs: env.SKIP_BRAIN_DOCS_PRS !== "false",
    jiraContext: jiraContextConfig(env),
    toolboxContext: toolboxContextConfig(env, repos),
    maxConcurrentReviews,
    reviewRetryMax,
    largeReview: {
      singlePassMaxChars: positiveInt(env, "SINGLE_PASS_MAX_CHARS", 30_000),
      singlePassMaxFiles: positiveInt(env, "SINGLE_PASS_MAX_FILES", 25),
      clusterMaxChars: positiveInt(env, "CLUSTER_MAX_CHARS", 40_000),
      clusterConcurrency: positiveInt(env, "CLUSTER_CONCURRENCY", 2),
      totalTimeoutMs: positiveInt(env, "REVIEW_TOTAL_TIMEOUT_MS", 900_000),
      maxClusters: positiveInt(env, "LARGE_REVIEW_MAX_CLUSTERS", 20),
    },
  };
}
