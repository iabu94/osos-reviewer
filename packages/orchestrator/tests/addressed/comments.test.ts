import { describe, expect, it } from "vitest";
import {
  ADDRESSED_MARKER_PREFIX,
  fetchPrComments,
  type PrComment,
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

/** Keys of all comments and replies. */
function keys(comments: readonly PrComment[]): string[] {
  return comments.flatMap((c) => [c.key, ...c.replies.map((r) => r.key)]);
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
        outdated: false,
        replies: [{ key: "inline:2", author: "bob", body: "reply" }],
      },
    ]);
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
    expect(keys(comments)).toEqual(["inline:2", "inline:3"]);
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
    expect(keys(comments)).toEqual(["inline:1", "inline:2", "inline:3"]);
  });

  it.each([
    ["an outdated comment", { line: null, original_line: 9 }, { line: 9, outdated: true }],
    ["an outdated comment without line", { original_line: 9 }, { line: 9, outdated: true }],
    ["a current comment", { line: 4, original_line: 9 }, { line: 4, outdated: false }],
    ["a file-level comment", { line: null, original_line: null }, { line: undefined, outdated: false }],
  ])("sets line and outdated for %s", async (_name, position, expected) => {
    const [comment] = await collect({ inline: [item(1, "x", { path: "src/A.cs", ...position })] });
    expect({ line: comment!.line, outdated: comment!.outdated }).toEqual(expected);
  });

  it("keeps the last 1500 characters of the diff hunk", async () => {
    const end = `${"x".repeat(1489)}\n+commented`; // 1500 characters
    const comments = await collect({
      inline: [
        item(1, "long", { diff_hunk: `@@ -1 +1 @@\n${"y".repeat(50)}${end}` }),
        item(2, "short", { diff_hunk: "@@ -1 +1 @@\n+a" }),
      ],
    });
    expect(comments.map((c) => c.diffHunk)).toEqual([end, "@@ -1 +1 @@\n+a"]);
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

  const ownResult = `${ADDRESSED_MARKER_PREFIX}r1 -->\n\n[OR] all addressed`;
  const ownFailure = "## [OR] Code review failed\nboom";
  const bot = { login: "or-bot" };
  const ownPosts = (user: { login: string } | null) => ({
    inline: [item(1, ownFailure, { user })],
    reviews: [
      item(2, ownResult, { state: "APPROVED", user }),
      item(3, ownFailure, { state: "COMMENTED", user }),
    ],
    conversation: [item(4, `\n  ${ownResult}`, { user })],
  });
  const allKeys = ["inline:1", "review:2", "review:3", "conversation:4"];

  /** Runs the collection with `/user` answered by `answer`, counting its calls. */
  async function collectWithUser(
    sources: Parameters<typeof fakeGithub>[0],
    answer: () => Response = () => json({ login: "OR-Bot" }),
  ) {
    let userCalls = 0;
    const comments = await collect({
      ...sources,
      pages: {
        "https://api.github.com/user": () => {
          userCalls += 1;
          return answer();
        },
      },
    });
    return { comments, userCalls };
  }

  it("skips our re-review results and failure notices", async () => {
    const { comments, userCalls } = await collectWithUser(ownPosts(bot));
    expect(comments).toEqual([]);
    expect(userCalls).toBe(1);
  });

  it("keeps the same bodies from another author", async () => {
    const { comments } = await collectWithUser(ownPosts({ login: "mallory" }));
    expect(keys(comments)).toEqual(allKeys);
  });

  it("keeps a matching body whose author was deleted", async () => {
    const { comments } = await collectWithUser(ownPosts(null));
    expect(keys(comments)).toEqual(allKeys);
  });

  const noLogin: Array<[string, () => Response]> = [
    ["returns an error status", () => new Response("no", { status: 403 })],
    ["returns no login", () => json({})],
    ["returns invalid JSON", () => new Response("<html>", { status: 200 })],
    [
      "cannot be reached",
      () => {
        throw new Error("network down");
      },
    ],
  ];

  it.each(noLogin)(
    "returns nothing when only our posts are there and the login lookup %s",
    async (_name, answer) => {
      const own = ownPosts(bot);
      const { comments, userCalls } = await collectWithUser(
        {
          ...own,
          reviews: [
            ...own.reviews,
            item(5, "", { state: "APPROVED" }),
            item(6, "draft", { state: "PENDING" }),
          ],
        },
        answer,
      );
      expect(comments).toEqual([]);
      expect(userCalls).toBe(1);
    },
  );

  it.each(noLogin)(
    "keeps everything when there is another comment and the login lookup %s",
    async (_name, answer) => {
      const own = ownPosts(bot);
      const { comments } = await collectWithUser(
        { ...own, conversation: [...own.conversation, item(5, "please fix")] },
        answer,
      );
      expect(keys(comments)).toEqual([...allKeys, "conversation:5"]);
    },
  );

  it("keeps everything when the only other comment is a reply and the login is unknown", async () => {
    const { comments } = await collectWithUser(
      {
        inline: [item(1, ownFailure, { user: bot }), item(2, "still broken", { in_reply_to_id: 1 })],
      },
      () => json({}),
    );
    expect(keys(comments)).toEqual(["inline:1", "inline:2"]);
  });

  it("does not look up the login when no body matches a prefix", async () => {
    const { userCalls } = await collectWithUser({
      conversation: [item(1, "please fix", { user: bot })],
    });
    expect(userCalls).toBe(0);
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
