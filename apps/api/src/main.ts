import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import {
  createTeamsRuntime,
  isBrainDocsPath,
  listPullFilePaths,
} from "@osos-reviewer/orchestrator";
import { RuntimeShutdownService } from "./runtime-shutdown.service.js";
import { GithubController } from "./github.controller.js";
import { TeamsController } from "./teams.controller.js";
import {
  TEAMS_RUNTIME_SHUTDOWN,
  TEAMS_WEBHOOK_LOGGER,
  TEAMS_WEBHOOK_SECRET,
  TEAMS_WEBHOOK_WORKER,
  GITHUB_WEBHOOK_SECRET,
  GITHUB_WEBHOOK_REPOS,
  GITHUB_WEBHOOK_SKIP_BRANCH_SYNC,
  GITHUB_WEBHOOK_SKIP_BRAIN_DOCS,
  GITHUB_WEBHOOK_LIST_PULL_FILES,
  GITHUB_WEBHOOK_DELIVERY_ENABLED,
} from "./review-tokens.js";

async function bootstrap(): Promise<void> {
  const runtime = await createTeamsRuntime(process.env);

  @Module({
    controllers: [TeamsController, GithubController],
    providers: [
      {
        provide: TEAMS_WEBHOOK_SECRET,
        useValue: runtime.config.teams.webhookSecret,
      },
      {
        provide: TEAMS_WEBHOOK_WORKER,
        useValue: runtime.worker,
      },
      {
        provide: TEAMS_WEBHOOK_LOGGER,
        useValue: runtime.logger,
      },
      {
        provide: TEAMS_RUNTIME_SHUTDOWN,
        useValue: runtime.shutdown,
      },
      {
        provide: GITHUB_WEBHOOK_SECRET,
        useValue: runtime.config.githubWebhookSecret ?? "",
      },
      {
        provide: GITHUB_WEBHOOK_REPOS,
        useValue: runtime.config.repos,
      },
      {
        provide: GITHUB_WEBHOOK_SKIP_BRANCH_SYNC,
        useValue: runtime.config.skipBranchSyncPrs,
      },
      {
        provide: GITHUB_WEBHOOK_SKIP_BRAIN_DOCS,
        useValue: runtime.config.skipBrainDocsPrs !== false,
      },
      {
        provide: GITHUB_WEBHOOK_LIST_PULL_FILES,
        // Without a token the webhook enqueues and runReview skips docs-only Brain PRs on the diff.
        useValue: runtime.config.githubToken
          ? (githubRepo: string, number: number) =>
              listPullFilePaths(githubRepo, number, {
                token: runtime.config.githubToken!,
                // Stop at the first file outside Brain/: the PR is then reviewed.
                stopWhen: (path) => !isBrainDocsPath(path),
              })
          : null,
      },
      {
        provide: GITHUB_WEBHOOK_DELIVERY_ENABLED,
        useValue: runtime.config.githubReviewDelivery,
      },
      RuntimeShutdownService,
    ],
  })
  class RuntimeModule {}

  const app = await NestFactory.create<NestExpressApplication>(RuntimeModule, {
    rawBody: true,
  });
  // Nest listens for SIGINT/SIGTERM and runs OnModuleDestroy → worker.drain + pool.end
  app.enableShutdownHooks();

  await app.listen(runtime.config.teams.port);
  runtime.logger.info("webhook server listening", {
    port: runtime.config.teams.port,
    host: "nest",
    routes: ["POST /teams-hook", "POST /github-hook", "GET /healthz"],
  });
  if (!runtime.config.githubWebhookSecret) {
    runtime.logger.warn(
      "GITHUB_WEBHOOK_SECRET is not set; POST /github-hook rejects every request with 401",
    );
  }
}

void bootstrap().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
