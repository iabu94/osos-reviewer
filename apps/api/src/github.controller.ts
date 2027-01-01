import {
  Controller,
  Header,
  HttpCode,
  Inject,
  Optional,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import type { RawBodyRequest } from "@nestjs/common";
import type { Request, Response } from "express";
import {
  handleGithubWebhook,
  type GithubWebhookWorker,
  type ReviewLogger,
} from "@osos-reviewer/orchestrator";
import {
  GITHUB_WEBHOOK_REPOS,
  GITHUB_WEBHOOK_SECRET,
  GITHUB_WEBHOOK_SKIP_BRANCH_SYNC,
  GITHUB_WEBHOOK_SKIP_BRAIN_DOCS,
  GITHUB_WEBHOOK_LIST_PULL_FILES,
  GITHUB_WEBHOOK_DELIVERY_ENABLED,
  TEAMS_WEBHOOK_LOGGER,
  TEAMS_WEBHOOK_WORKER,
} from "./review-tokens.js";

@Controller()
export class GithubController {
  constructor(
    @Inject(GITHUB_WEBHOOK_SECRET) private readonly secret: string,
    @Inject(GITHUB_WEBHOOK_REPOS)
    private readonly repos: Array<{ githubRepo?: string }>,
    @Inject(TEAMS_WEBHOOK_WORKER)
    private readonly worker: GithubWebhookWorker,
    @Inject(TEAMS_WEBHOOK_LOGGER)
    private readonly logger: ReviewLogger,
    @Optional()
    @Inject(GITHUB_WEBHOOK_SKIP_BRANCH_SYNC)
    private readonly skipBranchSyncPrs = true,
    @Optional()
    @Inject(GITHUB_WEBHOOK_SKIP_BRAIN_DOCS)
    private readonly skipBrainDocsPrs = true,
    @Optional()
    @Inject(GITHUB_WEBHOOK_LIST_PULL_FILES)
    private readonly listPullFilePaths?: ((githubRepo: string, number: number) => Promise<string[]>) | null,
    @Optional()
    @Inject(GITHUB_WEBHOOK_DELIVERY_ENABLED)
    private readonly reviewDeliveryEnabled = true,
  ) {}

  @Post("github-hook")
  @HttpCode(200)
  @Header("content-type", "application/json; charset=utf-8")
  async githubHook(
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: false }) res: Response,
  ): Promise<void> {
    let result;
    try {
      result = await handleGithubWebhook(
        {
          headers: {
            signature: header(req, "x-hub-signature-256"),
            event: header(req, "x-github-event"),
            delivery: header(req, "x-github-delivery"),
          },
          rawBody: req.rawBody ?? Buffer.alloc(0),
        },
        {
          secret: this.secret,
          repos: this.repos,
          worker: this.worker,
          logger: this.logger,
          skipBranchSyncPrs: this.skipBranchSyncPrs,
          skipBrainDocsPrs: this.skipBrainDocsPrs,
          reviewDeliveryEnabled: this.reviewDeliveryEnabled,
          ...(this.listPullFilePaths ? { listPullFilePaths: this.listPullFilePaths } : {}),
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("github webhook controller error", { err: message });
      result = { status: 500, body: { error: "internal_error" } };
    }
    res.status(result.status).json(result.body);
  }
}

function header(req: Request, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return raw;
}
