import { createHmac, timingSafeEqual } from "node:crypto";
import type { RepoConfig } from "@osos-reviewer/shared";
import {
  AGENT_REVIEW_ADDRESSED_LABEL,
  AGENT_REVIEW_APPROVED_LABEL,
} from "./addressed/labels.js";
import {
  ORP_REVIEW_LABELS,
} from "./github-review.js";
import type { ReviewLogger } from "./log.js";
import { detectBranchSyncPr } from "./branch-sync.js";
import { isBrainDocsOnlyPr } from "./brain-docs.js";
import type { ReviewKind } from "./worker.js";

export type GithubWebhookWorker = {
  enqueue(input: {
    prUrl: string;
    idempotencyKey: string;
    teamsConversationRef: null;
    source: "github";
    kind?: ReviewKind;
  }): Promise<{ reviewId: string; duplicated: boolean }>;
};

export type GithubWebhookRequest = {
  headers: {
    signature?: string;
    event?: string;
    delivery?: string;
  };
  rawBody: Buffer;
};

export type GithubWebhookResult = {
  status: number;
  body: unknown;
};

export type HandleGithubWebhookOpts = {
  /** GITHUB_WEBHOOK_SECRET; empty/undefined makes the endpoint fail closed (401). */
  secret: string | undefined;
  repos: Array<Pick<RepoConfig, "githubRepo">>;
  worker: GithubWebhookWorker;
  logger?: Pick<ReviewLogger, "info" | "warn" | "error">;
  /** Skip branch-sync / promotion chore PRs (default true). */
  skipBranchSyncPrs?: boolean;
  /** Skip docs-only PRs whose changed files are all under the top-level `Brain/` folder (default true). */
  skipBrainDocsPrs?: boolean;
  /** GITHUB_REVIEW_DELIVERY; when false the addressed re-review is ignored (default true). */
  reviewDeliveryEnabled?: boolean;
  /**
   * Changed file paths of a PR (`owner/repo`, number), used for the docs-only Brain check.
   * May stop early at the first path outside `Brain/`. When omitted or failing, the PR
   * is enqueued and runReview applies the same check to the diff before any Claude call.
   */
  listPullFilePaths?: (githubRepo: string, number: number) => Promise<string[]>;
};

const SIGNATURE_PREFIX = "sha256=";
const TRIGGER_ACTIONS = new Set(["opened", "ready_for_review"]);
/** A PR carrying any of these gets no full review on opened or ready for review. */
const REVIEWED_LABELS = [
  ...ORP_REVIEW_LABELS,
  AGENT_REVIEW_ADDRESSED_LABEL,
  AGENT_REVIEW_APPROVED_LABEL,
];

function normalizeSecret(secret: string): string {
  const trimmed = secret.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Verifies GitHub's `X-Hub-Signature-256: sha256=<hex>` over the raw body. */
export function verifyGithubSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string | undefined,
): boolean {
  if (!secret || normalizeSecret(secret).length === 0) {
    return false;
  }
  if (!signatureHeader?.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }
  const providedHex = signatureHeader.slice(SIGNATURE_PREFIX.length).trim();
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }
  const expected = createHmac("sha256", normalizeSecret(secret))
    .update(rawBody)
    .digest();
  const provided = Buffer.from(providedHex, "hex");
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

export function githubReviewIdempotencyKey(prUrl: string, headSha: string): string {
  return `github:${prUrl.toLowerCase()}@${headSha}`;
}

/** Keyed on the delivery, so that re-adding the label on the same commit checks again. */
export function addressedReviewIdempotencyKey(prUrl: string, deliveryId: string): string {
  return `github-addressed:${prUrl.toLowerCase()}:${deliveryId}`;
}

function ignored(reason: string, extra: Record<string, unknown> = {}): GithubWebhookResult {
  return { status: 200, body: { status: "ignored", reason, ...extra } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) {
    return [];
  }
  return labels
    .map((l) =>
      typeof l === "string"
        ? l
        : isRecord(l) && typeof l.name === "string"
          ? l.name
          : "",
    )
    .filter(Boolean)
    .map((n) => n.toLowerCase());
}

const noopLogger = { info() {}, warn() {}, error() {} };

export async function handleGithubWebhook(
  req: GithubWebhookRequest,
  opts: HandleGithubWebhookOpts,
): Promise<GithubWebhookResult> {
  const logger = opts.logger ?? noopLogger;
  const delivery = req.headers.delivery;
  try {
    if (!opts.secret || normalizeSecret(opts.secret).length === 0) {
      logger.error("github webhook rejected: GITHUB_WEBHOOK_SECRET is not configured", {
        delivery,
      });
      return { status: 401, body: { error: "unauthorized" } };
    }
    if (!verifyGithubSignature(req.rawBody, req.headers.signature, opts.secret)) {
      logger.warn("github webhook rejected: invalid signature", { delivery });
      return { status: 401, body: { error: "unauthorized" } };
    }

    const event = (req.headers.event ?? "").toLowerCase();
    if (event === "ping") {
      logger.info("github webhook ping", { delivery });
      return { status: 200, body: { ok: true, event: "ping" } };
    }
    if (event !== "pull_request") {
      return ignored("unsupported_event", { event: event || null });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(req.rawBody.toString("utf8"));
    } catch {
      logger.warn("github webhook ignored: body is not JSON", { delivery });
      return ignored("invalid_payload");
    }
    if (!isRecord(payload)) {
      return ignored("invalid_payload");
    }

    const action = typeof payload.action === "string" ? payload.action : "";
    const addressed = action === "labeled";
    if (!addressed && !TRIGGER_ACTIONS.has(action)) {
      return ignored("unsupported_action", { action: action || null });
    }
    // Only the label just added counts; the bot's own label changes arrive here too.
    if (addressed && labelNames([payload.label])[0] !== AGENT_REVIEW_ADDRESSED_LABEL) {
      return ignored("unsupported_label");
    }

    const pr = payload.pull_request;
    const repository = payload.repository;
    if (!isRecord(pr) || !isRecord(repository)) {
      return ignored("invalid_payload");
    }

    if (pr.draft !== false) {
      return ignored("draft_pull_request", { action });
    }
    if (addressed && pr.state === "closed") {
      return ignored("closed_pull_request");
    }

    const fullName =
      typeof repository.full_name === "string" ? repository.full_name : "";
    const number = typeof pr.number === "number" ? pr.number : payload.number;
    if (!fullName || typeof number !== "number") {
      return ignored("invalid_payload");
    }

    const configured = opts.repos.some(
      (r) =>
        typeof r.githubRepo === "string" &&
        r.githubRepo.toLowerCase() === fullName.toLowerCase(),
    );
    if (!configured) {
      logger.info("github webhook ignored: repository not configured", {
        delivery,
        repository: fullName,
      });
      return ignored("unconfigured_repository", { repository: fullName });
    }

    if (addressed) {
      if (opts.reviewDeliveryEnabled === false) {
        return ignored("delivery_disabled");
      }
    } else {
      const labels = labelNames(pr.labels);
      const existing = REVIEWED_LABELS.find((l) => labels.includes(l));
      if (existing) {
        return ignored("already_reviewed", { label: existing });
      }
    }

    const head = isRecord(pr.head) ? pr.head : {};
    const base = isRecord(pr.base) ? pr.base : {};
    const headSha = typeof head.sha === "string" ? head.sha : "";
    if (!headSha) {
      return ignored("invalid_payload");
    }
    const headRef = typeof head.ref === "string" ? head.ref : "";
    const baseRef = typeof base.ref === "string" ? base.ref : "";
    const title = typeof pr.title === "string" ? pr.title : "";

    // The addressed label is an explicit request, so the automatic skips do not apply.
    if (!addressed) {
      if (opts.skipBranchSyncPrs !== false) {
        const syncCheck = detectBranchSyncPr({ headRef, baseRef, title });
        if (syncCheck.isSync) {
          logger.info("github webhook ignored: branch sync/promotion PR", {
            delivery,
            repository: fullName,
            number,
            headRef,
            baseRef,
            title,
            matchReason: syncCheck.reason,
          });
          return ignored("branch_sync_pr", {
            headRef,
            baseRef,
            matchReason: syncCheck.reason,
          });
        }
      }

      if (opts.skipBrainDocsPrs !== false && opts.listPullFilePaths) {
        try {
          const paths = await opts.listPullFilePaths(fullName, number);
          if (isBrainDocsOnlyPr(paths)) {
            logger.info("github webhook ignored: docs-only Brain PR", {
              delivery,
              repository: fullName,
              number,
              files: paths.length,
            });
            return ignored("brain_docs_only_pr", { files: paths.length });
          }
        } catch (err) {
          // Fail open: runReview repeats the check on the diff before any Claude call.
          logger.warn("github webhook: PR file list unavailable for the docs-only Brain check", {
            delivery,
            repository: fullName,
            number,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const prUrl =
      typeof pr.html_url === "string" && pr.html_url
        ? pr.html_url
        : `https://github.com/${fullName}/pull/${number}`;
    const idempotencyKey = addressed
      ? addressedReviewIdempotencyKey(prUrl, delivery || headSha)
      : githubReviewIdempotencyKey(prUrl, headSha);

    const { reviewId, duplicated } = await opts.worker.enqueue({
      prUrl,
      idempotencyKey,
      teamsConversationRef: null,
      source: "github",
      ...(addressed ? { kind: "addressed" as const } : {}),
    });

    logger.info("github webhook accepted", {
      delivery,
      action,
      repository: fullName,
      number,
      reviewId,
      duplicated,
    });

    return {
      status: 202,
      body: {
        status: "accepted",
        reviewId,
        duplicated,
        prUrl,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("github webhook handler error", { delivery, err: message });
    return { status: 500, body: { error: "internal_error" } };
  }
}
