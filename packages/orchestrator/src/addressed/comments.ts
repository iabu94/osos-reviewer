import { fetchAllPages, fetchTokenLogin, type GithubApiOpts } from "../github-pr.js";
import { withOrPrefix } from "../github-review-markdown.js";
import { parsePrUrl } from "../review.js";

/** First line of every re-review result we post. */
export const ADDRESSED_MARKER_PREFIX = "<!-- review-orchestrator:addressed=";

const MAX_DIFF_HUNK_CHARS = 1500;

/**
 * How our own posts that are not feedback to address begin. Matched at the start
 * of a body only, and only for posts by the token's account.
 */
const OWN_POST_PREFIXES = [
  ADDRESSED_MARKER_PREFIX,
  withOrPrefix("## Code review failed"),
];

export type PrCommentReply = { key: string; author: string; body: string };

export type PrComment = {
  /** "C1", "C2", ... given to Claude. */
  ref: string;
  /** "inline:<id>" | "review:<id>" | "conversation:<id>" */
  key: string;
  kind: "inline" | "review" | "conversation";
  author: string;
  body: string;
  url: string;
  path?: string;
  line?: number;
  /** The commented code has changed since, so `line` is a line of the older version. */
  outdated?: boolean;
  /** The code the comment was written on; the commented line is at its end. */
  diffHunk?: string;
  replies: PrCommentReply[];
};

type GithubComment = {
  id: number;
  body?: string | null;
  user?: { login?: string | null } | null;
  html_url?: string;
};

type GithubInlineComment = GithubComment & {
  in_reply_to_id?: number;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  diff_hunk?: string;
};

type GithubReview = GithubComment & { state?: string };

function looksLikeOwnPost(c: Pick<GithubComment, "body">): boolean {
  const body = (c.body ?? "").trim();
  return OWN_POST_PREFIXES.some((prefix) => body.startsWith(prefix));
}

function toReply(kind: PrComment["kind"], c: GithubComment): PrCommentReply {
  return {
    key: `${kind}:${c.id}`,
    author: c.user?.login ?? "ghost",
    body: c.body ?? "",
  };
}

function toComment(kind: PrComment["kind"], c: GithubComment): Omit<PrComment, "ref"> {
  return { ...toReply(kind, c), kind, url: c.html_url ?? "", replies: [] };
}

/** Inline comments as threads. A reply whose parent is gone starts its own thread. */
function inlineThreads(items: readonly GithubInlineComment[]): Omit<PrComment, "ref">[] {
  const byId = new Map(items.map((c) => [c.id, c]));
  const parentOf = (c: GithubInlineComment) =>
    c.in_reply_to_id === undefined ? undefined : byId.get(c.in_reply_to_id);

  const threads = new Map<number, Omit<PrComment, "ref">>();
  for (const c of items) {
    if (parentOf(c)) continue;
    const line = c.line ?? c.original_line ?? undefined;
    threads.set(c.id, {
      ...toComment("inline", c),
      path: c.path,
      line,
      outdated: c.line == null && c.original_line != null,
      diffHunk: c.diff_hunk?.slice(-MAX_DIFF_HUNK_CHARS),
    });
  }
  for (const c of items) {
    let root = c;
    for (let parent = parentOf(root); parent; parent = parentOf(root)) {
      root = parent;
    }
    if (root !== c) {
      threads.get(root.id)!.replies.push(toReply("inline", c));
    }
  }
  return [...threads.values()];
}

/**
 * Every comment on a pull request, from humans and bots: inline threads, review
 * bodies and conversation comments. Our re-review results and failure notices
 * are left out.
 */
export async function fetchPrComments(
  prUrl: string,
  opts: GithubApiOpts,
): Promise<PrComment[]> {
  const { owner, repo, number } = parsePrUrl(prUrl);
  const api = `https://api.github.com/repos/${owner}/${repo}`;
  const list = <T extends GithubComment>(path: string): Promise<T[]> =>
    fetchAllPages<T>(`${api}/${path}?per_page=100`, opts);

  const [allInline, allReviews, allConversation] = await Promise.all([
    list<GithubInlineComment>(`pulls/${number}/comments`),
    list<GithubReview>(`pulls/${number}/reviews`),
    list<GithubComment>(`issues/${number}/comments`),
  ]);

  // Anyone can type our prefixes, so the author must match too. An unknown login
  // keeps the comment: checking one too many is safe, dropping one is not.
  const matching = [...allInline, ...allReviews, ...allConversation].some(looksLikeOwnPost);
  const login = matching ? (await fetchTokenLogin(opts))?.toLowerCase() : undefined;
  const isOwnPost = (c: GithubComment) =>
    login !== undefined && c.user?.login?.toLowerCase() === login && looksLikeOwnPost(c);

  const inline = allInline.filter((c) => !isOwnPost(c));
  const reviews = allReviews.filter((c) => !isOwnPost(c));
  const conversation = allConversation.filter((c) => !isOwnPost(c));

  const comments = [
    ...inlineThreads(inline),
    ...reviews
      .filter((r) => r.state !== "PENDING" && (r.body ?? "").trim() !== "")
      .map((r) => toComment("review", r)),
    ...conversation.map((c) => toComment("conversation", c)),
  ];
  // Judging only our own posts could approve a PR that nobody commented on.
  if (
    login === undefined &&
    comments.every((c) => [c, ...c.replies].every(looksLikeOwnPost))
  ) {
    return [];
  }
  return comments.map((c, i) => ({ ref: `C${i + 1}`, ...c }));
}
