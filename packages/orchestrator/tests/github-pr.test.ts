import { describe, expect, it } from "vitest";
import {
  clearCompanionPullsCache,
  fetchGithubPullDetails,
  listCompanionPulls,
  resolvePrBranchesViaGithub,
} from "../src/github-pr.js";

describe("fetchGithubPullDetails", () => {
  it("fetchGithubPullDetails returns headSha and file paths", async () => {
    const fetchImpl = async (url: string) => {
      if (String(url).endsWith("/pulls/1")) {
        return new Response(
          JSON.stringify({
            title: "feat: demo",
            head: { ref: "feat", sha: "abc123" },
            base: { ref: "main" },
          }),
          { status: 200 },
        );
      }
      if (String(url).includes("/pulls/1/files")) {
        return new Response(
          JSON.stringify([
            { filename: "src/A.cs" },
            { filename: "src/B.cs" },
          ]),
          { status: 200 },
        );
      }
      throw new Error(`unexpected ${url}`);
    };
    const d = await fetchGithubPullDetails(
      "https://github.com/acme/be/pull/1",
      { token: "t", fetchImpl },
    );
    expect(d.headSha).toBe("abc123");
    expect(d.title).toBe("feat: demo");
    expect(d.filePaths).toEqual(["src/A.cs", "src/B.cs"]);
  });
});

describe("resolvePrBranchesViaGithub", () => {
  it("resolvePrBranchesViaGithub maps head and base refs", async () => {
    const fetchImpl = async (url: string) => {
      if (String(url).includes("/files")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          head: { ref: "feature/ABC-1", sha: "deadbeef" },
          base: { ref: "develop" },
        }),
        { status: 200 },
      );
    };
    const b = await resolvePrBranchesViaGithub(
      "https://github.com/acme/be/pull/9",
      { token: "t", fetchImpl },
    );
    expect(b).toEqual({
      primaryBranch: "feature/ABC-1",
      targetBranch: "develop",
      headRef: "feature/ABC-1",
      title: "",
    });
  });

  it("throws with status on API failure", async () => {
    const fetchImpl = async () => new Response("nope", { status: 404 });
    await expect(
      resolvePrBranchesViaGithub("https://github.com/acme/be/pull/9", {
        token: "t",
        fetchImpl,
      }),
    ).rejects.toThrow(/404/);
  });
});
describe("listCompanionPulls", () => {
  const pullsJson = [
    {
      number: 7,
      title: "[FM-1759] holidays",
      state: "open",
      merged_at: null,
      updated_at: "2026-12-20T00:00:00Z",
      head: { ref: "feature/fm-1759" },
      base: { ref: "develop" },
    },
  ];

  it("lists recent PRs of all states with the expected query", async () => {
    clearCompanionPullsCache();
    const urls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      urls.push(String(url));
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        "Bearer t",
      );
      return new Response(JSON.stringify(pullsJson), { status: 200 });
    }) as typeof fetch;
    const pulls = await listCompanionPulls("acme/frontend", {
      token: "t",
      fetchImpl,
    });
    expect(urls).toEqual([
      "https://api.github.com/repos/acme/frontend/pulls?state=all&sort=updated&direction=desc&per_page=100",
    ]);
    expect(pulls).toEqual([
      {
        number: 7,
        title: "[FM-1759] holidays",
        state: "open",
        mergedAt: null,
        updatedAt: "2026-12-20T00:00:00Z",
        headRef: "feature/fm-1759",
        baseRef: "develop",
      },
    ]);
  });

  it("caches per repo for the TTL and refetches after it expires", async () => {
    clearCompanionPullsCache();
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify(pullsJson), { status: 200 });
    }) as typeof fetch;
    let clock = 1_000_000;
    const opts = { token: "t", fetchImpl, now: () => clock };
    await listCompanionPulls("acme/cache", opts);
    clock += 30_000;
    await listCompanionPulls("ACME/cache", opts);
    expect(calls).toBe(1);
    await listCompanionPulls("acme/other", opts);
    expect(calls).toBe(2);
    clock += 31_000;
    await listCompanionPulls("acme/cache", opts);
    expect(calls).toBe(3);
  });

  it("throws on API failure and does not cache the failure", async () => {
    clearCompanionPullsCache();
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return calls === 1
        ? new Response("nope", { status: 403 })
        : new Response(JSON.stringify(pullsJson), { status: 200 });
    }) as typeof fetch;
    await expect(
      listCompanionPulls("acme/fail", { token: "t", fetchImpl }),
    ).rejects.toThrow(/403/);
    await expect(
      listCompanionPulls("acme/fail", { token: "t", fetchImpl }),
    ).resolves.toHaveLength(1);
    expect(calls).toBe(2);
  });
});
