import { describe, expect, it } from "vitest";
import {
  ADDRESSED_MARKER_PREFIX,
  commentKeys,
  fetchPrComments,
} from "../../src/addressed/comments.js";
import { fetchPrHeadSha } from "../../src/github-pr.js";

const PR_URL = "https://github.com/acme/be/pull/1";
const API = "https://api.github.com/repos/acme/be";

function json(body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status: 200, headers });
}

/** Fake GitHub: one page per source, or `pages` keyed by exact URL. */
function fakeGithub(sources: {
  inline?: unknown[];
  reviews?: unknown[];
  conversation?: unknown[];
  pages?: Record<string, () => Response>;
}): typeof fetch {
  const routes: Record<string, () => Response> = {
    [`${API}/pulls/1/comments?per_page=100`]: () => json(sources.inline ?? []),
    [`${API}/pulls/1/reviews?per_page=100`]: () => json(sources.reviews ?? []),
    [`${API}/issues/1/comments?per_page=100`]: () => json(sources.conversation ?? []),
    ...sources.pages,
  };
  return (async (url: string | URL | Request) => {
    const route = routes[String(url)];
    if (!route) throw new Error(`unexpected ${String(url)}`);
    return route();
  }) as typeof fetch;
}

function item(id: number, body: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    body,
    user: { login: "alice" },
    html_url: `https://github.com/acme/be/pull/1#c${id}`,
    ...extra,
  };
}

function collect(sources: Parameters<typeof fakeGithub>[0]) {
  return fetchPrComments(PR_URL, { token: "t", fetchImpl: fakeGithub(sources) });
}

describe("fetchPrComments", () => {
  it("groups inline replies under their root comment", async () => {
    const comments = await collect({
      inline: [
        item(1, "root", { path: "src/A.cs", line: 4 }),
        item(2, "reply", { in_reply_to_id: 1, user: { login: "bob" } }),
      ],
    });
    expect(comments).toEqual([
      {
        ref: "C1",
        key: "inline:1",
        kind: "inline",
        author: "alice",
        body: "root",
        url: "https://github.com/acme/be/pull/1#c1",
        path: "src/A.cs",
        line: 4,
        replies: [{ key: "inline:2", author: "bob", body: "reply" }],
      },
    ]);
    expect(commentKeys(comments)).toEqual(new Set(["inline:1", "inline:2"]));
  });

  it("keeps a reply whose root was deleted", async () => {
    const comments = await collect({
      inline: [item(2, "orphan", { in_reply_to_id: 1 })],
    });
    expect(comments.map((c) => [c.key, c.body, c.replies])).toEqual([
      ["inline:2", "orphan", []],
    ]);
  });

  it("keeps every reply to the same deleted root", async () => {
    const comments = await collect({
      inline: [
        item(2, "first", { in_reply_to_id: 1 }),
        item(3, "second", { in_reply_to_id: 1 }),
      ],
    });
    expect(commentKeys(comments)).toEqual(new Set(["inline:2", "inline:3"]));
  });

  it("keeps a reply to a reply in the root thread", async () => {
    const comments = await collect({
      inline: [
        item(1, "root"),
        item(2, "reply", { in_reply_to_id: 1 }),
        item(3, "nested", { in_reply_to_id: 2 }),
      ],
    });
    expect(comments).toHaveLength(1);
    expect(commentKeys(comments)).toEqual(new Set(["inline:1", "inline:2", "inline:3"]));
  });

  it("uses original_line for outdated comments", async () => {
    const [comment] = await collect({
      inline: [item(1, "old", { path: "src/A.cs", line: null, original_line: 9 })],
    });
    expect(comment!.line).toBe(9);
  });

  it("includes human and bot comments from all three sources", async () => {
    const comments = await collect({
      inline: [item(1, "inline", { user: { login: "gb-bot[bot]" } })],
      reviews: [item(2, "review", { state: "CHANGES_REQUESTED" })],
      conversation: [item(3, "conversation", { user: null })],
    });
    expect(comments.map((c) => [c.ref, c.key, c.kind, c.author])).toEqual([
      ["C1", "inline:1", "inline", "gb-bot[bot]"],
      ["C2", "review:2", "review", "alice"],
      ["C3", "conversation:3", "conversation", "ghost"],
    ]);
  });

  it("skips empty review bodies and PENDING reviews", async () => {
    const comments = await collect({
      reviews: [
        item(1, "  \n", { state: "APPROVED" }),
        item(2, "", { body: null, state: "COMMENTED" }),
        item(3, "draft", { state: "PENDING" }),
        item(4, "kept", { state: "COMMENTED" }),
      ],
    });
    expect(comments.map((c) => [c.ref, c.key])).toEqual([["C1", "review:4"]]);
  });

  it("skips our re-review results and failure notices", async () => {
    const comments = await collect({
      reviews: [
        item(1, `${ADDRESSED_MARKER_PREFIX}r1 -->\n\n[OR] all addressed`, {
          state: "APPROVED",
        }),
        item(2, "## [OR] Code review failed\nboom", { state: "COMMENTED" }),
      ],
      conversation: [item(3, `\n  ${ADDRESSED_MARKER_PREFIX}r2 -->`)],
    });
    expect(comments).toEqual([]);
  });

  it("keeps a comment that quotes our result", async () => {
    const body = `> ${ADDRESSED_MARKER_PREFIX}x -->\nnot fixed`;
    const comments = await collect({ conversation: [item(1, body)] });
    expect(comments.map((c) => c.body)).toEqual([body]);
  });

  it("reads every page", async () => {
    const first = `${API}/issues/1/comments?per_page=100`;
    const second = `${first}&page=2`;
    const batch = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => item(from + i, `c${from + i}`));
    const comments = await collect({
      pages: {
        [first]: () => json(batch(1, 100), { link: `<${second}>; rel="next"` }),
        [second]: () => json(batch(101, 50), { link: `<${first}>; rel="prev"` }),
      },
    });
    expect(comments).toHaveLength(150);
    expect(comments.at(-1)).toMatchObject({ ref: "C150", key: "conversation:150" });
  });

  it("throws when a page fails", async () => {
    const first = `${API}/issues/1/comments?per_page=100`;
    const second = `${first}&page=2`;
    await expect(
      collect({
        pages: {
          [first]: () => json([item(1, "a")], { link: `<${second}>; rel="next"` }),
          [second]: () => new Response("boom", { status: 500 }),
        },
      }),
    ).rejects.toThrow(/500/);
  });
});

describe("fetchPrHeadSha", () => {
  it("returns the current head SHA", async () => {
    const fetchImpl = fakeGithub({
      pages: { [`${API}/pulls/1`]: () => json({ head: { sha: "abc123" } }) },
    });
    await expect(fetchPrHeadSha(PR_URL, { token: "t", fetchImpl })).resolves.toBe("abc123");
  });

  it("throws on API failure", async () => {
    const fetchImpl = fakeGithub({
      pages: { [`${API}/pulls/1`]: () => new Response("nope", { status: 404 }) },
    });
    await expect(fetchPrHeadSha(PR_URL, { token: "t", fetchImpl })).rejects.toThrow(/404/);
  });
});
