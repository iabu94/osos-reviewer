import { describe, expect, it } from "vitest";
import type { AddressedOutcome } from "../../src/addressed/check.js";
import {
  AddressedDeliveryError,
  deliverAddressedOutcome,
  renderAddressedBody,
} from "../../src/addressed/deliver.js";
import { clearLabelsForRecheck } from "../../src/addressed/labels.js";
import type { OpenItem } from "../../src/addressed/verdicts.js";
import { GithubDeliveryError } from "../../src/github-review.js";

const PR_URL = "https://github.com/acme/be/pull/1";
const API = "https://api.github.com/repos/acme/be";
const REVIEWS = `${API}/pulls/1/reviews`;
const LABELS = `${API}/issues/1/labels`;
const MARKER = "<!-- review-orchestrator:addressed=r1 -->";
const SHA = "abc123";

type Call = { method: string; url: string; body?: any };

const label = {
  add: (name: string) => `add ${name}`,
  remove: (name: string) => `remove ${name}`,
};

/** Label calls in order, as "add <name>" / "remove <name>". */
function labelCalls(calls: Call[]): string[] {
  return calls
    .filter((c) => c.url.startsWith(LABELS))
    .map((c) =>
      c.method === "POST"
        ? label.add(c.body.labels.join(","))
        : label.remove(decodeURIComponent(c.url.slice(LABELS.length + 1))),
    );
}

function reviewPosts(calls: Call[]): any[] {
  return calls.filter((c) => c.method === "POST" && c.url === REVIEWS).map((c) => c.body);
}

/** Fake GitHub that records calls. `respond` overrides the default success responses. */
function fakeGithub(respond: (call: Call) => Response | undefined = () => undefined) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(url),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    };
    calls.push(call);
    const custom = respond(call);
    if (custom) return custom;
    return new Response(call.method === "GET" ? "[]" : "{}", { status: 200 });
  }) as typeof fetch;
  return { calls, opts: { token: "t", fetchImpl } };
}

function status(code: number, body = ""): Response {
  return new Response(body, { status: code });
}

function item(extra: Partial<OpenItem["comment"]> = {}, reason = "No reply yet."): OpenItem {
  return {
    reason,
    comment: {
      ref: "C1",
      key: "conversation:1",
      kind: "conversation",
      author: "bob",
      body: "Please fix",
      url: "https://github.com/acme/be/pull/1#issuecomment-1",
      replies: [],
      ...extra,
    },
  };
}

const approved: AddressedOutcome = { kind: "approved", headSha: SHA, checked: 5 };
const open: AddressedOutcome = { kind: "open", headSha: SHA, checked: 5, open: [item()] };
const unchecked: AddressedOutcome = {
  kind: "unchecked",
  code: "claude_timeout",
  reason: "The check timed out.",
  retryable: true,
};

const APPROVED_LABELS = [
  label.add("agent-review:approved"),
  label.remove("orp-review:pending"),
  label.remove("gb-review:pending"),
];
const OPEN_LABELS = [
  label.add("orp-review:pending"),
  label.remove("agent-review:approved"),
  label.remove("orp-review:completed"),
  label.remove("agent-review:addressed"),
];

function deliver(outcome: AddressedOutcome, opts: { token: string; fetchImpl: typeof fetch }) {
  return deliverAddressedOutcome({ prUrl: PR_URL, reviewId: "r1", outcome }, opts);
}

async function failure(promise: Promise<void>): Promise<AddressedDeliveryError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AddressedDeliveryError);
  expect(err).toBeInstanceOf(GithubDeliveryError);
  return err as AddressedDeliveryError;
}

describe("clearLabelsForRecheck", () => {
  const all = [
    label.remove("orp-review:pending"),
    label.remove("gb-review:pending"),
    label.remove("agent-review:approved"),
  ];

  it("clears labels for a re-check", async () => {
    const { calls, opts } = fakeGithub(() => status(404));
    await clearLabelsForRecheck(PR_URL, opts);
    expect(labelCalls(calls)).toEqual(all);
  });

  it("attempts every label before throwing", async () => {
    const { calls, opts } = fakeGithub((c) =>
      c.url.endsWith("orp-review%3Apending") ? status(500) : undefined,
    );
    await expect(clearLabelsForRecheck(PR_URL, opts)).rejects.toThrow(
      "remove label orp-review:pending failed with status 500",
    );
    expect(labelCalls(calls)).toEqual(all);
  });
});

describe("deliverAddressedOutcome", () => {
  it("approves the checked commit and sets the approved labels", async () => {
    const { calls, opts } = fakeGithub();
    await deliver(approved, opts);
    expect(reviewPosts(calls)).toEqual([
      { event: "APPROVE", commit_id: SHA, body: renderAddressedBody("r1", approved) },
    ]);
    expect(labelCalls(calls)).toEqual(APPROVED_LABELS);
  });

  it("requests changes when comments are open", async () => {
    const { calls, opts } = fakeGithub();
    await deliver(open, opts);
    expect(reviewPosts(calls)).toEqual([
      { event: "REQUEST_CHANGES", commit_id: SHA, body: renderAddressedBody("r1", open) },
    ]);
    expect(labelCalls(calls)).toEqual(OPEN_LABELS);
  });

  it("comments without a commit when unchecked", async () => {
    const { calls, opts } = fakeGithub();
    await deliver(unchecked, opts);
    expect(reviewPosts(calls)).toEqual([
      { event: "COMMENT", body: renderAddressedBody("r1", unchecked) },
    ]);
    expect(labelCalls(calls)).toEqual(OPEN_LABELS);
  });

  it.each([
    ["approve", approved, "APPROVE", APPROVED_LABELS],
    ["request changes on", open, "REQUEST_CHANGES", OPEN_LABELS],
  ] as const)("falls back to COMMENT when it cannot %s its own PR", async (verb, outcome, event, labels) => {
    const { calls, opts } = fakeGithub((c) =>
      c.url === REVIEWS && c.body && c.body.event !== "COMMENT"
        ? status(422, JSON.stringify({ errors: [`Can not ${verb} your own pull request`] }))
        : undefined,
    );
    await deliver(outcome, opts);
    const body = renderAddressedBody("r1", outcome);
    expect(reviewPosts(calls)).toEqual([
      { event, commit_id: SHA, body },
      { event: "COMMENT", commit_id: SHA, body },
    ]);
    expect(labelCalls(calls)).toEqual(labels);
  });

  it("throws on another 422 without touching labels", async () => {
    const { calls, opts } = fakeGithub((c) =>
      c.method === "POST" && c.url === REVIEWS ? status(422, "commit not found") : undefined,
    );
    const err = await failure(deliver(approved, opts));
    expect(err.reviewPosted).toBe(false);
    expect(err.message).toBe("github_delivery_failed: create review failed with status 422");
    expect(reviewPosts(calls)).toHaveLength(1);
    expect(labelCalls(calls)).toEqual([]);
  });

  it("reports a failed review listing as not posted", async () => {
    const { calls, opts } = fakeGithub((c) => (c.method === "GET" ? status(502) : undefined));
    const err = await failure(deliver(approved, opts));
    expect(err.reviewPosted).toBe(false);
    expect(reviewPosts(calls)).toEqual([]);
    expect(labelCalls(calls)).toEqual([]);
  });

  it("reports a rejected fetch as not posted", async () => {
    const { calls, opts } = fakeGithub((c) => {
      if (c.method === "POST") throw new TypeError("fetch failed");
      return undefined;
    });
    const err = await failure(deliver(approved, opts));
    expect(err.reviewPosted).toBe(false);
    expect(err.message).toBe("github_delivery_failed: fetch failed");
    expect(labelCalls(calls)).toEqual([]);
  });

  it("does not post again after a label failure", async () => {
    let posted: string | undefined;
    let labelsFail = true;
    const { calls, opts } = fakeGithub((c) => {
      if (c.url.startsWith(LABELS)) return labelsFail ? status(500) : undefined;
      if (c.method === "POST") {
        posted = c.body.body;
        return undefined;
      }
      if (c.url === `${REVIEWS}?per_page=100`) {
        return new Response("[]", {
          headers: { link: `<${REVIEWS}?page=2>; rel="next"` },
        });
      }
      return new Response(JSON.stringify(posted ? [{ body: posted }] : []));
    });

    expect((await failure(deliver(approved, opts))).reviewPosted).toBe(true);
    labelsFail = false;
    calls.length = 0;
    await deliver(approved, opts);

    expect(calls.map((c) => c.url)).toContain(`${REVIEWS}?page=2`);
    expect(reviewPosts(calls)).toEqual([]);
    expect(labelCalls(calls)).toEqual(APPROVED_LABELS);
  });

  it("counts an earlier post as posted when labels fail again", async () => {
    const { opts } = fakeGithub((c) => {
      if (c.url.startsWith(LABELS)) throw new TypeError("fetch failed");
      return new Response(JSON.stringify([{ body: `${MARKER}\n\n[OR] earlier` }]));
    });
    expect((await failure(deliver(approved, opts))).reviewPosted).toBe(true);
  });

  /** A GitHub that already has this review's result for `earlier`, with CRLF line endings. */
  function withEarlierPost(earlier: AddressedOutcome) {
    const body = renderAddressedBody("r1", earlier).replaceAll("\n", "\r\n");
    return fakeGithub((c) =>
      c.method === "GET" ? new Response(JSON.stringify([{ body }])) : undefined,
    );
  }

  it.each([
    ["approved", approved],
    ["open", { ...open, open: [item({}, "Could not check whether the comments were addressed.")] }],
  ])("does nothing when unchecked follows a posted %s result", async (_, earlier) => {
    const { calls, opts } = withEarlierPost(earlier);
    await deliver(unchecked, opts);
    expect(reviewPosts(calls)).toEqual([]);
    expect(labelCalls(calls)).toEqual([]);
  });

  it("sets the labels when unchecked follows its own post", async () => {
    const { calls, opts } = withEarlierPost(unchecked);
    await deliver(unchecked, opts);
    expect(reviewPosts(calls)).toEqual([]);
    expect(labelCalls(calls)).toEqual(OPEN_LABELS);
  });

  describe("withdrawing earlier approvals", () => {
    const earlier = "<!-- review-orchestrator:addressed=r0 -->\n\n[OR] All 2 comments are addressed.";
    const review = (id: number, extra: Record<string, unknown> = {}) => ({
      id,
      state: "APPROVED",
      body: earlier,
      user: { login: "or-bot", type: "User" },
      ...extra,
    });
    const dismissal = (id: number) => ({
      method: "PUT",
      url: `${REVIEWS}/${id}/dismissals`,
      body: {
        message: "Withdrawn: the latest re-check could not be completed.",
        event: "DISMISS",
      },
    });
    const dismissals = (calls: Call[]) => calls.filter((c) => c.method === "PUT");
    const userCalls = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/user"));

    /** A PR with `reviews`, keeping what is posted. `login` is the token's, if it can be read. */
    function withReviews(
      reviews: unknown[],
      opts: { login?: string; dismiss?: (id: number) => Response | undefined } = {},
    ) {
      const all = [...reviews];
      return fakeGithub((c) => {
        if (c.url === "https://api.github.com/user") {
          return opts.login ? new Response(JSON.stringify({ login: opts.login })) : status(403);
        }
        if (c.method === "PUT") {
          return opts.dismiss?.(Number(c.url.split("/").at(-2)));
        }
        if (c.url === REVIEWS) {
          all.push({ id: 99, state: "COMMENTED", body: c.body.body });
        }
        return c.method === "GET" ? new Response(JSON.stringify(all)) : undefined;
      });
    }

    it("dismisses every own approval after posting and setting the labels", async () => {
      const { calls, opts } = withReviews([review(1), review(2)], { login: "OR-Bot" });
      await deliver(unchecked, opts);
      expect(reviewPosts(calls)).toHaveLength(1);
      expect(labelCalls(calls)).toEqual(OPEN_LABELS);
      expect(calls.slice(-2)).toEqual([dismissal(1), dismissal(2)]);
      expect(dismissals(calls)).toHaveLength(2);
      expect(calls.filter((c) => c.url.startsWith(`${REVIEWS}?`))).toHaveLength(1);
      expect(userCalls(calls)).toHaveLength(1);
    });

    it.each([
      ["another person's approval", { user: { login: "mallory", type: "User" } }, 1],
      ["another bot's approval", { user: { login: "other[bot]", type: "Bot" } }, 1],
      ["an approval whose author was deleted", { user: null }, 1],
      ["our approval without the marker", { body: "LGTM" }, 0],
      ["our approval quoting the marker", { body: `> ${earlier}` }, 0],
      ["our approval without a body", { body: null }, 0],
      ["an approval already dismissed", { state: "DISMISSED" }, 0],
    ])("leaves %s alone", async (_name, extra, lookups) => {
      const { calls, opts } = withReviews([review(1, extra)], { login: "or-bot" });
      await deliver(unchecked, opts);
      expect(dismissals(calls)).toEqual([]);
      expect(userCalls(calls)).toHaveLength(lookups);
    });

    it("dismisses only a bot's approval when the login is unknown", async () => {
      const { calls, opts } = withReviews([
        review(1, { user: { login: "or[bot]", type: "Bot" } }),
        review(2),
        review(3, { user: null }),
      ]);
      await deliver(unchecked, opts);
      expect(dismissals(calls)).toEqual([dismissal(1)]);
    });

    it("tries every dismissal, then throws, and retries without posting again", async () => {
      let refused = true;
      const { calls, opts } = withReviews([review(1), review(2)], {
        login: "or-bot",
        dismiss: (id) => (refused && id === 1 ? status(403) : undefined),
      });
      const err = await failure(deliver(unchecked, opts));
      expect(err.reviewPosted).toBe(true);
      expect(err.message).toBe("github_delivery_failed: dismiss review failed with status 403");
      expect(labelCalls(calls)).toEqual(OPEN_LABELS);
      expect(dismissals(calls)).toEqual([dismissal(1), dismissal(2)]);

      refused = false;
      calls.length = 0;
      await deliver(unchecked, opts);
      expect(reviewPosts(calls)).toEqual([]);
      expect(dismissals(calls)).toContainEqual(dismissal(1));
    });

    it.each([
      ["approved", approved],
      ["open", open],
    ])("dismisses nothing when the outcome is %s", async (_name, outcome) => {
      const { calls, opts } = withReviews([review(1)], { login: "or-bot" });
      await deliver(outcome, opts);
      expect(dismissals(calls)).toEqual([]);
    });

    it("dismisses nothing when this review's own verdict is already posted", async () => {
      const own = review(2, { body: renderAddressedBody("r1", approved) });
      const { calls, opts } = withReviews([review(1), own], { login: "or-bot" });
      await deliver(unchecked, opts);
      expect(dismissals(calls)).toEqual([]);
      expect(labelCalls(calls)).toEqual([]);
    });
  });

  it("ignores the marker of another review and quoted markers", async () => {
    const { calls, opts } = fakeGithub((c) =>
      c.method === "GET"
        ? new Response(
            JSON.stringify([
              { body: "<!-- review-orchestrator:addressed=r10 -->\n\n[OR] other" },
              { body: `> ${MARKER}` },
              { body: null },
            ]),
          )
        : undefined,
    );
    await deliver(approved, opts);
    expect(reviewPosts(calls)).toHaveLength(1);
  });

  it("posts the review before any label call", async () => {
    const { calls, opts } = fakeGithub();
    await deliver(approved, opts);
    const post = calls.findIndex((c) => c.method === "POST" && c.url === REVIEWS);
    const firstLabel = calls.findIndex((c) => c.url.startsWith(LABELS));
    expect(post).toBeGreaterThanOrEqual(0);
    expect(firstLabel).toBeGreaterThan(post);
  });
});

describe("renderAddressedBody", () => {
  function body(outcome: AddressedOutcome): string {
    const rendered = renderAddressedBody("r1", outcome);
    expect(rendered.startsWith(`${MARKER}\n\n`)).toBe(true);
    return rendered.slice(MARKER.length + 2);
  }

  function openOutcome(items: OpenItem[], checked = items.length): AddressedOutcome {
    return { kind: "open", headSha: SHA, checked, open: items };
  }

  it("says all comments are addressed", () => {
    expect(body(approved)).toBe("[OR] All 5 comments are addressed.");
    expect(body({ ...approved, checked: 1 })).toBe("[OR] The 1 comment is addressed.");
  });

  it("lists the open comments", () => {
    const items = [
      item(
        { author: "alice", path: "src/a.ts", line: 12, url: "https://github.com/x#1" },
        "Null check is still missing.",
      ),
      item({ url: "https://github.com/x#2" }),
    ];
    expect(body(openOutcome(items, 5))).toBe(
      [
        "[OR] 2 of 5 comments still need attention:",
        "",
        "- [src/a.ts:12](https://github.com/x#1) (alice): Null check is still missing.",
        "- [Comment](https://github.com/x#2) (bob): No reply yet.",
        "",
        "Fix or reply to these, then add the `agent-review:addressed` label again.",
      ].join("\n"),
    );
  });

  it("uses the singular verb for one open comment", () => {
    expect(body(openOutcome([item()]))).toContain("[OR] 1 of 1 comment still needs attention:");
    expect(body(openOutcome([item()], 5))).toContain("[OR] 1 of 5 comments still needs attention:");
  });

  it("says why it could not check", () => {
    expect(body(unchecked)).toBe(
      [
        "[OR] Could not check whether the comments were addressed. The check timed out.",
        "",
        "Add the `agent-review:addressed` label again to retry.",
      ].join("\n"),
    );
  });

  it("keeps a reason on one line and cuts it at 300 characters", () => {
    expect(body(openOutcome([item({}, "one\r\ntwo\n\nthree\u2028four")]))).toContain(
      "(bob): one two three four\n",
    );
    expect(body(openOutcome([item({}, "x".repeat(300))]))).toContain(`: ${"x".repeat(300)}\n`);
    expect(body(openOutcome([item({}, "x".repeat(301))]))).toContain(`: ${"x".repeat(300)}…\n`);
  });

  it("does not let untrusted text notify anyone, open HTML or break the link", () => {
    const rendered = body(
      openOutcome([
        item(
          { author: "@eve", path: "app/[id]/@team\nx.tsx", line: 3, url: "https://github.com/x#1" },
          "ask @team <details>",
        ),
      ]),
    );
    expect(rendered).toContain(
      "- [app/\\[id\\]/@\u200Bteam x.tsx:3](https://github.com/x#1) (@\u200Beve): ask @\u200Bteam <\u200Bdetails>\n",
    );
  });

  it("lists at most 100 open comments", () => {
    const items = (n: number) => Array.from({ length: n }, () => item());
    const rendered = body(openOutcome(items(103)));
    expect(rendered.match(/^- \[Comment\]/gm)).toHaveLength(100);
    expect(rendered).toContain("\n- and 3 more\n\n");
    expect(body(openOutcome(items(100)))).not.toContain("more");
  });
});
