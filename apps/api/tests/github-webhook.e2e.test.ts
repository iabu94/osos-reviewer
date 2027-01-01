import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { GithubController } from "../src/github.controller.js";
import { TeamsController } from "../src/teams.controller.js";
import {
  GITHUB_WEBHOOK_DELIVERY_ENABLED,
  GITHUB_WEBHOOK_REPOS,
  GITHUB_WEBHOOK_SECRET,
  TEAMS_WEBHOOK_LOGGER,
  TEAMS_WEBHOOK_SECRET,
  TEAMS_WEBHOOK_WORKER,
} from "../src/review-tokens.js";

const SECRET = "gh-secret";
const noopLogger = { info() {}, warn() {}, error() {} };

function sign(body: string, key = SECRET): string {
  return `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
}

function prBody(overrides: Record<string, unknown> = {}, draft = false) {
  return JSON.stringify({
    action: "opened",
    number: 7,
    pull_request: {
      number: 7,
      draft,
      html_url: "https://github.com/pbsgears/ososerp-web/pull/7",
      head: { sha: "cafe1234" },
      labels: [],
    },
    repository: { full_name: "pbsgears/ososerp-web" },
    ...overrides,
  });
}

describe("GitHub webhook Nest e2e", () => {
  let app: INestApplication | undefined;
  const enqueues: unknown[] = [];

  async function start(
    secret: string | undefined = SECRET,
    { deliveryEnabled = true } = {},
  ) {
    enqueues.length = 0;
    const moduleRef = await Test.createTestingModule({
      controllers: [TeamsController, GithubController],
      providers: [
        { provide: TEAMS_WEBHOOK_SECRET, useValue: "teams-sec" },
        {
          provide: TEAMS_WEBHOOK_WORKER,
          useValue: {
            enqueue: async (input: unknown) => {
              enqueues.push(input);
              const dup = enqueues.length > 1;
              return { reviewId: "rid-gh", duplicated: dup };
            },
          },
        },
        { provide: TEAMS_WEBHOOK_LOGGER, useValue: noopLogger },
        { provide: GITHUB_WEBHOOK_DELIVERY_ENABLED, useValue: deliveryEnabled },
        { provide: GITHUB_WEBHOOK_SECRET, useValue: secret ?? "" },
        {
          provide: GITHUB_WEBHOOK_REPOS,
          useValue: [
            { githubRepo: "pbsgears/ososerp" },
            { githubRepo: "pbsgears/ososerp-web" },
          ],
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    await app.listen(0, "127.0.0.1");
    return app.getUrl();
  }

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  function post(
    url: string,
    body: string,
    headers: Record<string, string> = {},
  ) {
    return fetch(`${url}/github-hook`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  }

  it("POST /github-hook returns 202 and enqueues a GitHub-sourced review", async () => {
    const url = await start();
    const body = prBody();
    const res = await post(url, body, {
      "x-hub-signature-256": sign(body),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-1",
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      status: "accepted",
      reviewId: "rid-gh",
      duplicated: false,
    });
    expect(enqueues).toEqual([
      {
        prUrl: "https://github.com/pbsgears/ososerp-web/pull/7",
        idempotencyKey:
          "github:https://github.com/pbsgears/ososerp-web/pull/7@cafe1234",
        teamsConversationRef: null,
        source: "github",
      },
    ]);
  });

  const labeledBody = () =>
    prBody({ action: "labeled", label: { name: "agent-review:addressed" } });

  function postLabeled(url: string) {
    const body = labeledBody();
    return post(url, body, {
      "x-hub-signature-256": sign(body),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-2",
    });
  }

  it("POST /github-hook enqueues a re-review for the addressed label", async () => {
    const url = await start();
    const res = await postLabeled(url);
    expect(res.status).toBe(202);
    expect(enqueues).toEqual([
      {
        prUrl: "https://github.com/pbsgears/ososerp-web/pull/7",
        idempotencyKey:
          "github-addressed:https://github.com/pbsgears/ososerp-web/pull/7:d-2",
        teamsConversationRef: null,
        source: "github",
        kind: "addressed",
      },
    ]);
  });

  it("ignores the addressed label when review delivery is disabled", async () => {
    const url = await start(SECRET, { deliveryEnabled: false });
    const res = await postLabeled(url);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reason: "delivery_disabled" });
    expect(enqueues).toHaveLength(0);
  });

  it("duplicate delivery is reported as duplicated by the worker", async () => {
    const url = await start();
    const body = prBody();
    const headers = {
      "x-hub-signature-256": sign(body),
      "x-github-event": "pull_request",
    };
    expect((await post(url, body, headers)).status).toBe(202);
    const second = await post(url, body, headers);
    expect(second.status).toBe(202);
    expect(await second.json()).toMatchObject({ duplicated: true });
  });

  it("ping returns 200", async () => {
    const url = await start();
    const body = JSON.stringify({ zen: "x", hook_id: 1 });
    const res = await post(url, body, {
      "x-hub-signature-256": sign(body),
      "x-github-event": "ping",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, event: "ping" });
  });

  it("draft PR is ignored with 200", async () => {
    const url = await start();
    const body = prBody({}, true);
    const res = await post(url, body, {
      "x-hub-signature-256": sign(body),
      "x-github-event": "pull_request",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "ignored",
      reason: "draft_pull_request",
    });
    expect(enqueues).toHaveLength(0);
  });

  it("invalid or missing signature returns 401", async () => {
    const url = await start();
    const body = prBody();
    const bad = await post(url, body, {
      "x-hub-signature-256": sign(body, "other"),
      "x-github-event": "pull_request",
    });
    expect(bad.status).toBe(401);
    const missing = await post(url, body, { "x-github-event": "pull_request" });
    expect(missing.status).toBe(401);
    expect(enqueues).toHaveLength(0);
  });

  it("unconfigured secret returns 401 even with a matching empty-key signature", async () => {
    const url = await start("");
    const body = prBody();
    const res = await post(url, body, {
      "x-hub-signature-256": sign(body, ""),
      "x-github-event": "pull_request",
    });
    expect(res.status).toBe(401);
    expect(enqueues).toHaveLength(0);
  });

  it("malformed JSON body does not crash the server", async () => {
    const url = await start();
    const body = "{not json";
    const res = await post(url, body, {
      "x-hub-signature-256": sign(body),
      "x-github-event": "pull_request",
    });
    expect(res.status).toBeLessThan(500);
    expect(enqueues).toHaveLength(0);
    const health = await fetch(`${url}/healthz`);
    expect(health.status).toBe(200);
  });
});
