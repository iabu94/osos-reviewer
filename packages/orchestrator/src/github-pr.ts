import type { CompanionPull, OpenPull } from "@osos-reviewer/git-manager";
import type { PrBranches } from "./review.js";
import { parsePrUrl } from "./review.js";

export type GithubPullDetails = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  headSha: string;
  headRef: string;
  baseRef: string;
  filePaths: string[];
  /**
   * Unified diff patch per file path, when GitHub returns one (omitted for
   * binary or very large files). Used to keep inline comments on diff lines.
   */
  filePatches?: Record<string, string>;
  /** PR description (may reference Jira tickets); empty when absent. */
  body: string;
  /** GitHub login of the PR author, when available. */
  author?: string;
};

export function githubHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
  };
}

export type GithubApiOpts = { token: string; fetchImpl?: typeof fetch };

/** Every item of a paged GitHub list, following `Link: rel="next"`. Throws on a non-2xx page. */
export async function fetchAllPages<T>(url: string, opts: GithubApiOpts): Promise<T[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const items: T[] = [];
  let next: string | undefined = url;
  while (next) {
    const res: Response = await fetchImpl(next, { headers: githubHeaders(opts.token) });
    if (!res.ok) {
      throw new Error(`GitHub list request failed with status ${res.status}: ${next}`);
    }
    items.push(...((await res.json()) as T[]));
    next = res.headers
      .get("link")
      ?.split(",")
      .find((part) => part.includes('rel="next"'))
      ?.match(/<([^>]+)>/)?.[1];
  }
  return items;
}

/** `GET /repos/{owner}/{repo}/pulls/{n}` as JSON. Throws on a non-2xx response. */
async function fetchPullJson(
  prUrl: string,
  opts: GithubApiOpts,
): Promise<{ head?: { sha?: string }; base?: { ref?: string } }> {
  const { owner, repo, number } = parsePrUrl(prUrl);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${number}`,
    { headers: githubHeaders(opts.token) },
  );
  if (!res.ok) {
    throw new Error(`GitHub pull request lookup failed with status ${res.status}`);
  }
  return (await res.json()) as { head?: { sha?: string }; base?: { ref?: string } };
}

/** Current head commit of a pull request. */
export async function fetchPrHeadSha(prUrl: string, opts: GithubApiOpts): Promise<string> {
  const sha = (await fetchPullJson(prUrl, opts)).head?.sha;
  if (!sha) {
    throw new Error("GitHub pull request lookup returned no head SHA");
  }
  return sha;
}

/** Login of the account that owns the token (`GET /user`), or undefined when it cannot be read. */
export async function fetchTokenLogin(opts: GithubApiOpts): Promise<string | undefined> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl("https://api.github.com/user", {
      headers: githubHeaders(opts.token),
    });
    if (!res.ok) {
      return undefined;
    }
    const json = (await res.json()) as { login?: string };
    return typeof json.login === "string" ? json.login : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchGithubPullDetails(
  prUrl: string,
  opts: { token: string; fetchImpl?: typeof fetch },
): Promise<GithubPullDetails> {
  const { owner, repo, number } = parsePrUrl(prUrl);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const pullRes = await fetchImpl(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${number}`,
    { headers: githubHeaders(opts.token) },
  );
  if (!pullRes.ok) {
    throw new Error(
      `GitHub pull request lookup failed with status ${pullRes.status}`,
    );
  }
  const pullJson = (await pullRes.json()) as {
    title?: string;
    body?: string | null;
    user?: { login?: string | null } | null;
    head: { ref: string; sha: string };
    base: { ref: string };
  };

  const filePaths: string[] = [];
  const filePatches: Record<string, string> = {};
  let filesUrl: string | null =
    `https://api.github.com/repos/${owner}/${repo}/pulls/${number}/files?per_page=100`;
  while (filesUrl) {
    const filesRes: Response = await fetchImpl(filesUrl, {
      headers: githubHeaders(opts.token),
    });
    if (!filesRes.ok) {
      throw new Error(
        `GitHub pull request files lookup failed with status ${filesRes.status}`,
      );
    }
    const filesJson = (await filesRes.json()) as Array<{ filename: string; patch?: string }>;
    for (const f of filesJson) {
      filePaths.push(f.filename);
      if (typeof f.patch === "string") {
        filePatches[f.filename] = f.patch;
      }
    }
    const link = filesRes.headers.get("link") ?? filesRes.headers.get("Link");
    filesUrl = null;
    if (link) {
      const next = link
        .split(",")
        .map((part) => part.trim())
        .find((part) => part.includes('rel="next"'));
      if (next) {
        const match = next.match(/<([^>]+)>/);
        filesUrl = match?.[1] ?? null;
      }
    }
  }

  return {
    owner,
    repo,
    number,
    title: typeof pullJson.title === "string" ? pullJson.title : "",
    headSha: pullJson.head.sha,
    headRef: pullJson.head.ref,
    baseRef: pullJson.base.ref,
    filePaths,
    filePatches,
    body: typeof pullJson.body === "string" ? pullJson.body : "",
    author: typeof pullJson.user?.login === "string" ? pullJson.user.login : undefined,
  };
}

/**
 * Current base branch of a pull request (`GET /repos/{owner}/{repo}/pulls/{n}` only,
 * no file listing). Used to notice a base-branch change during a review.
 */
export async function fetchPrBaseBranch(
  prUrl: string,
  opts: { token: string; fetchImpl?: typeof fetch },
): Promise<string> {
  const ref = (await fetchPullJson(prUrl, opts)).base?.ref;
  if (typeof ref !== "string" || !ref) {
    throw new Error("GitHub pull request lookup returned no base branch");
  }
  return ref;
}

/**
 * Changed file paths of a pull request, page by page (100 per page). Stops early and
 * returns the paths seen so far as soon as `stopWhen` matches a path, so a caller that
 * only needs to know whether any file is outside a folder usually needs one request.
 */
export async function listPullFilePaths(
  githubRepo: string,
  number: number,
  opts: {
    token: string;
    fetchImpl?: typeof fetch;
    stopWhen?: (path: string) => boolean;
    maxPages?: number;
  },
): Promise<string[]> {
  const [owner, repo] = githubRepo.split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid githubRepo "${githubRepo}"; expected owner/repo`);
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxPages = opts.maxPages ?? 30;
  const paths: string[] = [];
  let url: string | null =
    `https://api.github.com/repos/${owner}/${repo}/pulls/${number}/files?per_page=100`;
  for (let page = 0; url && page < maxPages; page++) {
    const res: Response = await fetchImpl(url, { headers: githubHeaders(opts.token) });
    if (!res.ok) {
      throw new Error(`GitHub pull request files lookup failed with status ${res.status}`);
    }
    const json = (await res.json()) as Array<{ filename?: string }>;
    for (const f of json) {
      if (typeof f.filename !== "string") continue;
      paths.push(f.filename);
      if (opts.stopWhen?.(f.filename)) {
        return paths;
      }
    }
    const link = res.headers.get("link") ?? res.headers.get("Link");
    const next = link
      ?.split(",")
      .map((part) => part.trim())
      .find((part) => part.includes('rel="next"'));
    url = next?.match(/<([^>]+)>/)?.[1] ?? null;
    if (url && page + 1 >= maxPages) {
      throw new Error(`GitHub pull request has more than ${maxPages * 100} files`);
    }
  }
  return paths;
}

export async function resolvePrBranchesViaGithub(
  prUrl: string,
  opts: { token: string; fetchImpl?: typeof fetch },
): Promise<PrBranches> {
  const details = await fetchGithubPullDetails(prUrl, opts);
  return {
    primaryBranch: details.headRef,
    targetBranch: details.baseRef,
    headRef: details.headRef,
    title: details.title,
    body: details.body,
    author: details.author,
  };
}

export const COMPANION_PULLS_CACHE_TTL_MS = 60_000;

type PullCacheEntry = { fetchedAt: number; pulls: CompanionPull[] };
const companionPullsCache = new Map<string, PullCacheEntry>();

/** Clears the in-memory companion PR list cache (tests). */
export function clearCompanionPullsCache(): void {
  companionPullsCache.clear();
}

/**
 * Recent pull requests of `githubRepo` (`owner/repo`), newest updated first,
 * via `GET /repos/{owner}/{repo}/pulls?state=all&sort=updated&direction=desc`.
 * Results are cached in memory per repo for `ttlMs` (default 60s). Throws on
 * HTTP or network failure; callers fall back to git-branch resolution.
 */
export async function listCompanionPulls(
  githubRepo: string,
  opts: {
    token?: string;
    fetchImpl?: typeof fetch;
    ttlMs?: number;
    now?: () => number;
  } = {},
): Promise<CompanionPull[]> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? COMPANION_PULLS_CACHE_TTL_MS;
  const key = githubRepo.toLowerCase();
  const cached = companionPullsCache.get(key);
  if (cached && now() - cached.fetchedAt < ttlMs) {
    return cached.pulls;
  }

  const [owner, repo] = githubRepo.split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid githubRepo "${githubRepo}"; expected owner/repo`);
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(
    `https://api.github.com/repos/${owner}/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`,
    {
      headers: opts.token
        ? githubHeaders(opts.token)
        : { Accept: "application/vnd.github+json" },
    },
  );
  if (!res.ok) {
    throw new Error(
      `GitHub companion pull request list failed with status ${res.status}`,
    );
  }
  const json = (await res.json()) as Array<{
    number: number;
    title?: string | null;
    state?: string;
    draft?: boolean;
    user?: { login?: string | null } | null;
    merged_at?: string | null;
    updated_at?: string;
    head?: { ref?: string };
    base?: { ref?: string };
  }>;
  const pulls: CompanionPull[] = json
    .filter((p) => p.head?.ref && p.base?.ref)
    .map((p) => ({
      number: p.number,
      title: typeof p.title === "string" ? p.title : "",
      state: p.state ?? "",
      ...(p.draft === true ? { draft: true } : {}),
      ...(typeof p.user?.login === "string" ? { author: p.user.login } : {}),
      mergedAt: p.merged_at ?? null,
      updatedAt: p.updated_at ?? "",
      headRef: p.head!.ref!,
      baseRef: p.base!.ref!,
    }));
  companionPullsCache.set(key, { fetchedAt: now(), pulls });
  return pulls;
}

/**
 * Open pull requests of `githubRepo` (`owner/repo`) whose base is `baseBranch`,
 * via `GET /repos/{owner}/{repo}/pulls?state=open&base=<baseBranch>` (paginated).
 * Draft PRs are included. Throws on HTTP or network failure; callers treat a
 * failure as "no stacked parent".
 */
export async function listOpenPullsForBase(
  githubRepo: string,
  baseBranch: string,
  opts: { token?: string; fetchImpl?: typeof fetch; maxPages?: number } = {},
): Promise<OpenPull[]> {
  const [owner, repo] = githubRepo.split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid githubRepo "${githubRepo}"; expected owner/repo`);
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxPages = opts.maxPages ?? 10;
  const pulls: OpenPull[] = [];
  let url: string | null =
    `https://api.github.com/repos/${owner}/${repo}/pulls?state=open&base=${encodeURIComponent(baseBranch)}&per_page=100`;
  for (let page = 0; url && page < maxPages; page++) {
    const res: Response = await fetchImpl(url, {
      headers: opts.token
        ? githubHeaders(opts.token)
        : { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) {
      throw new Error(
        `GitHub open pull request list failed with status ${res.status}`,
      );
    }
    const json = (await res.json()) as Array<{
      number: number;
      draft?: boolean;
      updated_at?: string;
      head?: { ref?: string; sha?: string };
      base?: { ref?: string };
    }>;
    for (const p of json) {
      if (!p.head?.ref || !p.head?.sha || !p.base?.ref) continue;
      pulls.push({
        number: p.number,
        draft: p.draft === true,
        headRef: p.head.ref,
        headSha: p.head.sha,
        baseRef: p.base.ref,
        updatedAt: p.updated_at ?? "",
      });
    }
    const link = res.headers.get("link") ?? res.headers.get("Link");
    url = null;
    const next = link
      ?.split(",")
      .map((part) => part.trim())
      .find((part) => part.includes('rel="next"'));
    if (next) {
      url = next.match(/<([^>]+)>/)?.[1] ?? null;
    }
  }
  return pulls;
}
