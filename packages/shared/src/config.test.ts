import { describe, it, expect } from "vitest";
import { loadConfig } from "./config.js";
import { ConfigError } from "./errors.js";

const baseEnv = {
  DATABASE_URL: "postgres://review:review@localhost:5432/review",
  WORKTREE_ROOT: "/tmp/review-worktrees",
  CLAUDE_CLI_PATH: "claude",
  EMBEDDING_PROVIDER: "fake",
  REPOS_JSON: JSON.stringify([
    {
      id: "be",
      role: "backend",
      localPath: "/repos/be",
      defaultBaseBranch: "develop",
    },
    {
      id: "fe",
      role: "frontend",
      localPath: "/repos/fe",
      defaultBaseBranch: "develop",
    },
  ]),
} as const;

describe("loadConfig", () => {
  it("defaults the addressed re-review model to sonnet", () => {
    expect(loadConfig({ ...baseEnv }).addressedReviewModel).toBe("sonnet");
    expect(
      loadConfig({ ...baseEnv, ADDRESSED_REVIEW_MODEL: "  " })
        .addressedReviewModel,
    ).toBe("sonnet");
  });

  it("reads ADDRESSED_REVIEW_MODEL", () => {
    expect(
      loadConfig({ ...baseEnv, ADDRESSED_REVIEW_MODEL: "claude-sonnet-5-6" })
        .addressedReviewModel,
    ).toBe("claude-sonnet-5-6");
  });

  it("parses REPOS_JSON and default ticket pattern", () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgres://review:review@localhost:5432/review",
      WORKTREE_ROOT: "/tmp/review-worktrees",
      CLAUDE_CLI_PATH: "claude",
      EMBEDDING_PROVIDER: "fake",
      REPOS_JSON: JSON.stringify([
        {
          id: "be",
          role: "backend",
          localPath: "/repos/be",
          defaultBaseBranch: "develop",
        },
        {
          id: "fe",
          role: "frontend",
          localPath: "/repos/fe",
          defaultBaseBranch: "develop",
        },
      ]),
    });
    expect(cfg.ticketPattern.source).toBe("[A-Z]+-\\d+");
    expect(cfg.repos).toHaveLength(2);
    expect(cfg.companionFallbackBranch).toBe("origin/develop");
    expect(cfg.knowledgeBasePath).toBe("knowledge-base");
    expect(cfg.embedding.baseUrl).toBe("https://api.openai.com/v1");
    expect(cfg.embedding.model).toBe("text-embedding-3-small");
  });

  it("throws ConfigError when REPOS_JSON is missing", () => {
    expect(() =>
      loadConfig({ DATABASE_URL: "postgres://x", WORKTREE_ROOT: "/tmp" }),
    ).toThrow(/REPOS_JSON/);
  });

  it("loads knowledge base and embedding config", () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgres://review:review@localhost:5433/review",
      WORKTREE_ROOT: "/tmp/review-worktrees",
      CLAUDE_CLI_PATH: "claude",
      REPOS_JSON: JSON.stringify([
        {
          id: "be",
          role: "backend",
          localPath: "/repos/be",
          defaultBaseBranch: "develop",
        },
        {
          id: "fe",
          role: "frontend",
          localPath: "/repos/fe",
          defaultBaseBranch: "develop",
        },
      ]),
      KNOWLEDGE_BASE_PATH: "/kb",
      EMBEDDING_PROVIDER: "fake",
      EMBEDDING_MODEL: "text-embedding-3-small",
    });

    expect(cfg.knowledgeBasePath).toBe("/kb");
    expect(cfg.embedding.provider).toBe("fake");
    expect(cfg.embedding.dimensions).toBe(768);
  });

  it("requires EMBEDDING_API_KEY when provider is openai_compatible", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: "postgres://review:review@localhost:5433/review",
        WORKTREE_ROOT: "/tmp/review-worktrees",
        CLAUDE_CLI_PATH: "claude",
        REPOS_JSON: JSON.stringify([
          {
            id: "be",
            role: "backend",
            localPath: "/repos/be",
            defaultBaseBranch: "develop",
          },
          {
            id: "fe",
            role: "frontend",
            localPath: "/repos/fe",
            defaultBaseBranch: "develop",
          },
        ]),
        EMBEDDING_PROVIDER: "openai_compatible",
      }),
    ).toThrow(/EMBEDDING_API_KEY/);
  });

  it("loads Teams and concurrency settings when REQUIRE_TEAMS=true", () => {
    const cfg = loadConfig({
      ...baseEnv,
      REQUIRE_TEAMS: "true",
      TEAMS_WEBHOOK_SECRET: "sec",
      TEAMS_BOT_APP_ID: "app",
      TEAMS_BOT_PASSWORD: "pwd",
      TEAMS_WEBHOOK_PORT: "3099",
      MAX_CONCURRENT_REVIEWS: "1",
      REVIEW_RETRY_MAX: "3",
      GITHUB_TOKEN: "gh",
    });
    expect(cfg.teams.port).toBe(3099);
    expect(cfg.teams.webhookSecret).toBe("sec");
    expect(cfg.teams.replyFlowUrl).toBe("");
    expect(cfg.maxConcurrentReviews).toBe(1);
    expect(cfg.reviewRetryMax).toBe(3);
    expect(cfg.githubToken).toBe("gh");
  });

  it("loads Power Automate reply flow when REQUIRE_TEAMS=true", () => {
    const cfg = loadConfig({
      ...baseEnv,
      REQUIRE_TEAMS: "true",
      TEAMS_WEBHOOK_SECRET: "sec",
      TEAMS_REPLY_FLOW_URL: "https://prod-00.logic.azure.com/workflows/abc",
    });
    expect(cfg.teams.replyFlowUrl).toContain("logic.azure.com");
    expect(cfg.teams.botAppId).toBe("");
    expect(cfg.teams.botPassword).toBe("");
  });

  it("throws ConfigError when REQUIRE_TEAMS=true and secret missing", () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        REQUIRE_TEAMS: "true",
        TEAMS_BOT_APP_ID: "a",
        TEAMS_BOT_PASSWORD: "b",
      }),
    ).toThrow(/TEAMS_WEBHOOK_SECRET/);
  });

  it("throws ConfigError when REQUIRE_TEAMS=true and neither flow nor bot set", () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        REQUIRE_TEAMS: "true",
        TEAMS_WEBHOOK_SECRET: "sec",
      }),
    ).toThrow(/TEAMS_REPLY_FLOW_URL|TEAMS_BOT_APP_ID/);
  });

  it("allows empty Teams settings when REQUIRE_TEAMS is unset", () => {
    const cfg = loadConfig({ ...baseEnv });
    expect(cfg.teams.port).toBe(3080);
    expect(cfg.teams.webhookSecret).toBe("");
    expect(cfg.teams.replyFlowUrl).toBe("");
    expect(cfg.maxConcurrentReviews).toBe(2);
    expect(cfg.reviewRetryMax).toBe(2);
    expect(cfg.githubToken).toBeUndefined();
  });

  it("defaults largeReview settings", () => {
    expect(loadConfig({ ...baseEnv }).largeReview).toEqual({
      singlePassMaxChars: 30000,
      singlePassMaxFiles: 25,
      clusterMaxChars: 40000,
      clusterConcurrency: 2,
      totalTimeoutMs: 900000,
      maxClusters: 20,
    });
  });

  it("reads largeReview settings from env", () => {
    expect(
      loadConfig({
        ...baseEnv,
        SINGLE_PASS_MAX_CHARS: "1000",
        SINGLE_PASS_MAX_FILES: "5",
        CLUSTER_MAX_CHARS: "2000",
        CLUSTER_CONCURRENCY: "3",
        REVIEW_TOTAL_TIMEOUT_MS: "60000",
        LARGE_REVIEW_MAX_CLUSTERS: "12",
      }).largeReview,
    ).toEqual({
      singlePassMaxChars: 1000,
      singlePassMaxFiles: 5,
      clusterMaxChars: 2000,
      clusterConcurrency: 3,
      totalTimeoutMs: 60000,
      maxClusters: 12,
    });
  });

  it.each(["abc", "0", "-5", "1.5"])(
    "throws ConfigError for invalid largeReview value %s",
    (bad) => {
      expect(() =>
        loadConfig({ ...baseEnv, CLUSTER_CONCURRENCY: bad }),
      ).toThrow(ConfigError);
    },
  );

  it("githubReviewDelivery defaults from GITHUB_TOKEN and GITHUB_REVIEW_DELIVERY", () => {
    expect(loadConfig({ ...baseEnv, GITHUB_TOKEN: "gh" }).githubReviewDelivery).toBe(
      true,
    );
    expect(
      loadConfig({
        ...baseEnv,
        GITHUB_TOKEN: "gh",
        GITHUB_REVIEW_DELIVERY: "false",
      }).githubReviewDelivery,
    ).toBe(false);
    expect(
      loadConfig({
        ...baseEnv,
        GITHUB_REVIEW_DELIVERY: "true",
      }).githubReviewDelivery,
    ).toBe(false);
  });

  it("GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY defaults to medium", () => {
    expect(loadConfig({ ...baseEnv }).githubReviewMinActionableSeverity).toBe("medium");
    expect(
      loadConfig({ ...baseEnv, GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY: "" })
        .githubReviewMinActionableSeverity,
    ).toBe("medium");
  });

  it("GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY accepts every severity, case-insensitively", () => {
    for (const sev of ["info", "low", "medium", "high", "critical"] as const) {
      expect(
        loadConfig({ ...baseEnv, GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY: sev })
          .githubReviewMinActionableSeverity,
      ).toBe(sev);
    }
    expect(
      loadConfig({ ...baseEnv, GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY: " LOW " })
        .githubReviewMinActionableSeverity,
    ).toBe("low");
  });

  it("GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY rejects invalid values", () => {
    expect(() =>
      loadConfig({ ...baseEnv, GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY: "urgent" }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...baseEnv, GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY: "2" }),
    ).toThrow(/GITHUB_REVIEW_MIN_ACTIONABLE_SEVERITY must be one of/);
  });

  it("loads GITHUB_WEBHOOK_SECRET when set", () => {
    expect(loadConfig({ ...baseEnv }).githubWebhookSecret).toBeUndefined();
    expect(
      loadConfig({ ...baseEnv, GITHUB_WEBHOOK_SECRET: "hook-secret" })
        .githubWebhookSecret,
    ).toBe("hook-secret");
  });
});

describe("stackedPrScoping", () => {
  const baseEnv = {
    DATABASE_URL: "postgres://x",
    WORKTREE_ROOT: "/tmp/wt",
    EMBEDDING_PROVIDER: "fake",
    REPOS_JSON: JSON.stringify([
      { id: "be", role: "backend", localPath: "/repos/be", defaultBaseBranch: "develop" },
    ]),
  };
  it("defaults to enabled and is disabled by STACKED_PR_SCOPING=false", () => {
    expect(loadConfig({ ...baseEnv }).stackedPrScoping).toBe(true);
    expect(loadConfig({ ...baseEnv, STACKED_PR_SCOPING: "false" }).stackedPrScoping).toBe(false);
  });
});

describe("jiraContext", () => {
  const creds = {
    JIRA_BASE_URL: "https://example.atlassian.net/",
    JIRA_EMAIL: "bot@example.com",
    JIRA_API_TOKEN: "tok",
  };
  it("is disabled when Jira env vars are unset", () => {
    const j = loadConfig({ ...baseEnv }).jiraContext!;
    expect(j.enabled).toBe(false);
    expect(j.disabledReason).toBe("not_configured");
  });
  it("is enabled by default when credentials are set, with defaults", () => {
    const j = loadConfig({ ...baseEnv, ...creds }).jiraContext!;
    expect(j.enabled).toBe(true);
    expect(j.baseUrl).toBe("https://example.atlassian.net");
    expect(j.timeoutMs).toBe(8000);
    expect(j.maxChars).toBe(8000);
    expect(j.maxTickets).toBe(4);
  });
  it("is disabled by JIRA_CONTEXT_ENABLED=false", () => {
    const j = loadConfig({ ...baseEnv, ...creds, JIRA_CONTEXT_ENABLED: "false" }).jiraContext!;
    expect(j.enabled).toBe(false);
    expect(j.disabledReason).toBe("disabled");
  });
  it("stays disabled without throwing when credentials are incomplete or invalid", () => {
    const partial = loadConfig({ ...baseEnv, JIRA_BASE_URL: creds.JIRA_BASE_URL, JIRA_CONTEXT_ENABLED: "true" }).jiraContext!;
    expect(partial.enabled).toBe(false);
    expect(partial.disabledReason).toBe("missing_credentials");
    expect(partial.requested).toBe(true);
    const bad = loadConfig({ ...baseEnv, ...creds, JIRA_BASE_URL: "not a url" }).jiraContext!;
    expect(bad.enabled).toBe(false);
    expect(bad.disabledReason).toBe("invalid_base_url");
    const badNums = loadConfig({ ...baseEnv, ...creds, JIRA_TIMEOUT_MS: "abc", JIRA_MAX_CHARS: "-1" }).jiraContext!;
    expect(badNums.timeoutMs).toBe(8000);
    expect(badNums.maxChars).toBe(8000);
  });
  it("honors JIRA_TIMEOUT_MS, JIRA_MAX_CHARS, and JIRA_PROJECT_KEYS", () => {
    const j = loadConfig({
      ...baseEnv,
      ...creds,
      JIRA_TIMEOUT_MS: "3000",
      JIRA_MAX_CHARS: "2000",
      JIRA_PROJECT_KEYS: " fsc, CM , ootb, FSC ",
    }).jiraContext!;
    expect(j.timeoutMs).toBe(3000);
    expect(j.maxChars).toBe(2000);
    expect(j.projectKeys).toEqual(["FSC", "CM", "OOTB"]);
  });

  it("defaults skipBranchSyncPrs to true and honors SKIP_BRANCH_SYNC_PRS=false", () => {
    expect(loadConfig(baseEnv).skipBranchSyncPrs).toBe(true);
    expect(loadConfig({ ...baseEnv, SKIP_BRANCH_SYNC_PRS: "false" }).skipBranchSyncPrs).toBe(false);
  });

  it("defaults skipBrainDocsPrs to true and honors SKIP_BRAIN_DOCS_PRS=false", () => {
    expect(loadConfig(baseEnv).skipBrainDocsPrs).toBe(true);
    expect(loadConfig({ ...baseEnv, SKIP_BRAIN_DOCS_PRS: "true" }).skipBrainDocsPrs).toBe(true);
    expect(loadConfig({ ...baseEnv, SKIP_BRAIN_DOCS_PRS: "false" }).skipBrainDocsPrs).toBe(false);
  });
});
