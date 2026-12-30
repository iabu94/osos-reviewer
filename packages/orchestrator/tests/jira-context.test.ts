import { describe, expect, it, vi } from "vitest";
import type { JiraContextConfig } from "@osos-reviewer/shared";
import {
  adfToText,
  extractJiraKeys,
  fetchJiraIssue,
  formatJiraContext,
  loadJiraContextForPr,
  sanitizeJiraError,
  extractAcceptanceCriteria,
  compactAcceptanceCriteria,
  type JiraIssueContext,
} from "../src/jira-context.js";

const cfg: JiraContextConfig = {
  enabled: true,
  requested: false,
  baseUrl: "https://example.atlassian.net/",
  email: "bot@example.com",
  apiToken: "secret-token-123",
  timeoutMs: 5000,
  maxChars: 8000,
  maxTickets: 4,
};

const text = (t: string) => ({ type: "text", text: t });
const para = (...c: unknown[]) => ({ type: "paragraph", content: c });

function issueJson(key: string, over: Record<string, unknown> = {}) {
  return {
    key,
    fields: {
      summary: `Summary of ${key}`,
      issuetype: { name: "Story" },
      status: { name: "In Progress" },
      description: {
        type: "doc",
        content: [para(text("Store full unrounded values; round only on display."))],
      },
      comment: {
        total: 2,
        comments: [
          {
            author: { displayName: "BA User" },
            created: "2026-12-20T10:00:00.000+0530",
            body: { type: "doc", content: [para(text("Line No column is intentionally removed."))] },
          },
          {
            author: { displayName: "Dev" },
            created: "2026-12-19T10:00:00.000+0530",
            body: { type: "doc", content: [para(text("Earlier note."))] },
          },
        ],
      },
      ...over,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("extractJiraKeys", () => {
  it("extracts keys from title, branch and body in priority order, deduplicated",
    () => {
      expect(
        extractJiraKeys({
          title: "[FSC-4238] VAT changes",
          headRef: "feature/fsc-4238-vat",
          body: "Related to OBPP-17371 and CM-10049. See FSC-4238.",
        }),
      ).toEqual(["FSC-4238", "OBPP-17371", "CM-10049"]);
    });

  it("normalizes lowercase keys and supports digits in the project key", () => {
    expect(extractJiraKeys({ headRef: "bugfix/abc1-42" })).toEqual(["ABC1-42"]);
  });

  it("filters technical look-alikes and placeholder ids", () => {
    expect(
      extractJiraKeys({
        title: "Fix UTF-8 and SHA-256 handling, ISO-8601 dates, RFC-2119 wording",
        body: "Refs XX-0000 and FSC-00001 and TLS-1. Real: FSC-4219",
      }),
    ).toEqual(["FSC-4219"]);
  });

  it("does not match keys embedded in longer identifiers", () => {
    expect(extractJiraKeys({ body: "xFSC-4238 and FSC-4238abc" })).toEqual([]);
  });

  it("bounds the number of tickets", () => {
    const body = "AA-1 BB-2 CC-3 DD-4 EE-5 FF-6";
    expect(extractJiraKeys({ body })).toEqual(["AA-1", "BB-2", "CC-3", "DD-4"]);
    expect(extractJiraKeys({ body }, 2)).toEqual(["AA-1", "BB-2"]);
  });

  it("returns empty when nothing is referenced", () => {
    expect(extractJiraKeys({ title: "chore: cleanup", headRef: "chore/cleanup" })).toEqual([]);
  });

  it("ignores branch/template non-ticket tokens like SPRINT-17 and MAIN-1 without consuming the 4-ticket cap", () => {
    const keys = extractJiraKeys({
      title: "feat(CRM): Seed CRM audit fields [CM-10055]",
      headRef: "develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/sales-order-line-items",
      body: [
        "Used [barrels](https://basarat.gitbook.io/typescript/main-1/barrel) for directives.",
        "See https://gearsjira.atlassian.net/browse/OOTB-19087 and TM-14617 and OBPP-18058.",
      ].join("\n"),
    });
    expect(keys).toEqual(["CM-10055", "FSC-2394", "OOTB-19087", "TM-14617"]);
  });

  it("filters by optional Jira project key allowlist before applying maxTickets", () => {
    const keys = extractJiraKeys(
      {
        title: "[NOISE-1] [NOISE-2] [NOISE-3] [NOISE-4] [FSC-4438]",
        headRef: "develop/sprint-17/CM-10055",
        body: "Also OOTB-19087, TM-14617, OBPP-18058, OTHER-99",
      },
      4,
      ["fsc", "CM", "OOTB", "TM", "OBPP"],
    );
    expect(keys).toEqual(["FSC-4438", "CM-10055", "OOTB-19087", "TM-14617"]);
  });
});

describe("adfToText", () => {
  it("converts paragraphs, headings, marks-bearing text and hard breaks", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [text("Acceptance")] },
        para(text("Line one"), { type: "hardBreak" }, { type: "text", text: "bold", marks: [{ type: "strong" }] }),
      ],
    };
    expect(adfToText(doc)).toBe("Acceptance\n\nLine one\nbold");
  });

  it("renders bullet and ordered lists, including nested lists", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [para(text("first"))] },
            {
              type: "listItem",
              content: [
                para(text("second")),
                { type: "orderedList", content: [{ type: "listItem", content: [para(text("nested"))] }] },
              ],
            },
          ],
        },
      ],
    };
    expect(adfToText(doc)).toBe("- first\n- second\n  1. nested");
  });

  it("renders tables, mentions, emoji, status, inline cards and code blocks", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [para(text("Field"))] },
                { type: "tableHeader", content: [para(text("Rule"))] },
              ],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [para(text("Amount"))] },
                { type: "tableCell", content: [para(text("unrounded"))] },
              ],
            },
          ],
        },
        para(
          { type: "mention", attrs: { id: "1", text: "@BA" } },
          text(" "),
          { type: "status", attrs: { text: "Approved", color: "green" } },
          text(" "),
          { type: "emoji", attrs: { shortName: ":check_mark:", text: "✅" } },
          text(" "),
          { type: "inlineCard", attrs: { url: "https://example.atlassian.net/browse/FSC-1" } },
        ),
        { type: "codeBlock", content: [text("const x = 1;")] },
      ],
    };
    expect(adfToText(doc)).toBe(
      "| Field | Rule |\n| Amount | unrounded |\n\n@BA [Approved] ✅ https://example.atlassian.net/browse/FSC-1\n\nconst x = 1;",
    );
  });

  it("handles plain strings, null and malformed input", () => {
    expect(adfToText("plain description")).toBe("plain description");
    expect(adfToText(null)).toBe("");
    expect(adfToText(undefined)).toBe("");
    expect(adfToText({ type: "doc" })).toBe("");
    expect(adfToText({ type: "weird", content: [para(text("kept"))] })).toBe("kept");
  });
});

describe("fetchJiraIssue", () => {
  it("calls REST API v3 with Basic auth and parses fields and comments", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(issueJson("FSC-4238")));
    const issue = await fetchJiraIssue("FSC-4238", cfg, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://example.atlassian.net/rest/api/3/issue/FSC-4238?expand=names",
    );
    const headers = init.headers as Record<string, string>;
    expect(headers.Accept).toBe("application/json");
    expect(headers.Authorization).toBe(
      "Basic " + Buffer.from("bot@example.com:secret-token-123").toString("base64"),
    );
    expect(issue).toMatchObject({
      key: "FSC-4238",
      summary: "Summary of FSC-4238",
      issueType: "Story",
      status: "In Progress",
      description: "Store full unrounded values; round only on display.",
      totalComments: 2,
    });
    // Sorted chronologically.
    expect(issue.comments.map((c) => c.author)).toEqual(["Dev", "BA User"]);
    expect(issue.comments[1]!.text).toBe("Line No column is intentionally removed.");
  });

  it("keeps only the most recent comments", async () => {
    const comments = Array.from({ length: 8 }, (_, i) => ({
      author: { displayName: `u${i}` },
      created: `2026-12-${String(10 + i).padStart(2, "0")}T00:00:00.000+0000`,
      body: { type: "doc", content: [para(text(`c${i}`))] },
    }));
    const fetchImpl = vi.fn(async () =>
      jsonResponse(issueJson("FSC-1", { comment: { total: 8, comments } })),
    );
    const issue = await fetchJiraIssue("FSC-1", cfg, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(issue.comments.map((c) => c.text)).toEqual(["c3", "c4", "c5", "c6", "c7"]);
  });

  for (const status of [401, 403, 404, 500, 503]) {
    it(`throws a sanitized error on HTTP ${status}`, async () => {
      const fetchImpl = vi.fn(async () => jsonResponse({ errorMessages: ["nope"] }, status));
      await expect(
        fetchJiraIssue("FSC-1", cfg, { fetchImpl: fetchImpl as unknown as typeof fetch }),
      ).rejects.toThrow(`Jira issue FSC-1 lookup failed with status ${status}`);
    });
  }

  it("throws on network failure without leaking credentials", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED secret-token-123");
    });
    await expect(
      fetchJiraIssue("FSC-1", cfg, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/ECONNREFUSED \[redacted\]/);
  });

  it("times out slow requests", async () => {
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    );
    await expect(
      fetchJiraIssue("FSC-1", cfg, { fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 20 }),
    ).rejects.toThrow("Jira issue FSC-1 lookup timed out after 20ms");
  });
});

describe("sanitizeJiraError", () => {
  it("redacts the token and basic auth value", () => {
    const basic = Buffer.from("bot@example.com:secret-token-123").toString("base64");
    const out = sanitizeJiraError(`bad secret-token-123 Basic ${basic}`, cfg);
    expect(out).not.toContain("secret-token-123");
    expect(out).not.toContain(basic);
  });
});

describe("formatJiraContext", () => {
  const issue = (key: string, desc: string): JiraIssueContext => ({
    key,
    summary: "S",
    issueType: "Story",
    status: "Done",
    description: desc,
    comments: [],
    totalComments: 0,
  });

  it("renders issues with markers", () => {
    const out = formatJiraContext([issue("FSC-1", "desc")], 8000);
    expect(out).toContain("--- BEGIN JIRA STORY CONTEXT");
    expect(out).toContain("## FSC-1: S (Story, Done)");
    expect(out).toContain("desc");
    expect(out.endsWith("--- END JIRA STORY CONTEXT ---")).toBe(true);
  });

  it("truncates to maxChars", () => {
    const out = formatJiraContext([issue("FSC-1", "x".repeat(5000))], 500);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(out).toContain("[...truncated]");
  });

  it("notes omitted older comments", () => {
    const i = issue("FSC-1", "d");
    i.comments = [{ author: "BA", created: "2026-12-20", text: "keep" }];
    i.totalComments = 4;
    expect(formatJiraContext([i], 8000)).toContain("Comments (latest 1 of 4):");
  });

  it("returns empty for no issues", () => {
    expect(formatJiraContext([], 8000)).toBe("");
  });
});

describe("loadJiraContextForPr", () => {
  const logger = () => ({ warn: vi.fn(), info: vi.fn() });

  it("returns undefined without calling Jira when unconfigured", async () => {
    const fetchImpl = vi.fn();
    const log = logger();
    const out = await loadJiraContextForPr({
      config: undefined,
      title: "FSC-4238",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      logger: log,
    });
    expect(out).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns undefined when disabled", async () => {
    const fetchImpl = vi.fn();
    const out = await loadJiraContextForPr({
      config: { ...cfg, enabled: false, disabledReason: "disabled" },
      title: "FSC-4238",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("warns when explicitly enabled but credentials are incomplete", async () => {
    const log = logger();
    await loadJiraContextForPr({
      config: { ...cfg, enabled: false, requested: true, disabledReason: "missing_credentials" },
      title: "FSC-4238",
      logger: log,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("loads context for referenced keys", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const key = url.match(/issue\/([A-Z0-9-]+)\?/)![1]!;
      return jsonResponse(issueJson(key));
    });
    const out = await loadJiraContextForPr({
      config: cfg,
      title: "[FSC-4238] VAT",
      body: "Also OBPP-17371",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(out).toContain("## FSC-4238");
    expect(out).toContain("## OBPP-17371");
    expect(out).toContain("Line No column is intentionally removed.");
  });

  it("does not call Jira when the PR references no keys", async () => {
    const fetchImpl = vi.fn();
    const out = await loadJiraContextForPr({
      config: cfg,
      title: "chore",
      headRef: "chore/cleanup",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails open with partial results and logs sanitized warnings", async () => {
    const log = logger();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("OBPP-1")) return jsonResponse({}, 403);
      if (url.includes("CM-2")) throw new Error("boom secret-token-123");
      return jsonResponse(issueJson("FSC-4238"));
    });
    const out = await loadJiraContextForPr({
      config: cfg,
      title: "FSC-4238 OBPP-1 CM-2",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      logger: log,
    });
    expect(out).toContain("## FSC-4238");
    expect(out).not.toContain("## OBPP-1");
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("secret-token-123");
  });

  it("returns undefined when every request fails", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, 404));
    const out = await loadJiraContextForPr({
      config: cfg,
      title: "FSC-4238",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toBeUndefined();
  });

  it("bounds the context to maxChars", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        issueJson("FSC-4238", {
          description: { type: "doc", content: [para(text("y".repeat(10000)))] },
        }),
      ),
    );
    const out = await loadJiraContextForPr({
      config: { ...cfg, maxChars: 600 },
      title: "FSC-4238",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out!.length).toBeLessThanOrEqual(600);
    expect(out).toContain("[...truncated]");
  });
});

describe("acceptance criteria", () => {
  const acDoc = {
    type: "doc",
    content: [
      para(text("Acceptance Criteria")),
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableHeader", content: [para(text("#"))] },
              { type: "tableHeader", content: [para(text("Then"))] },
            ],
          },
          {
            type: "tableRow",
            content: [
              { type: "tableCell", content: [para(text("AC-9"))] },
              { type: "tableCell", content: [para(text("The list filters to plans that match the search text"))] },
            ],
          },
        ],
      },
    ],
  };

  it("extracts fields whose display name is an acceptance-criteria field", () => {
    const out = extractAcceptanceCriteria(
      { customfield_10598: acDoc, customfield_1: "ignored", description: "d" },
      { customfield_10598: "Acceptance Criteria", customfield_1: "Product", description: "Description" },
    );
    expect(out).toContain("AC-9");
    expect(out).toContain("match the search text");
    expect(out).not.toContain("ignored");
  });

  it("returns empty when names are missing or no criteria field exists", () => {
    expect(extractAcceptanceCriteria({ customfield_10598: acDoc }, undefined)).toBe("");
    expect(extractAcceptanceCriteria({ description: "d" }, { description: "Description" })).toBe("");
    expect(extractAcceptanceCriteria({ customfield_10598: null }, { customfield_10598: "Acceptance Criteria" })).toBe("");
  });

  it("fetchJiraIssue reads acceptance criteria via expand=names", async () => {
    const body = issueJson("HRMS-1") as { fields: Record<string, unknown> };
    body.fields.customfield_10598 = acDoc;
    (body as Record<string, unknown>).names = { customfield_10598: "Acceptance Criteria" };
    const fetchImpl = vi.fn(async () => jsonResponse(body));
    const issue = await fetchJiraIssue("HRMS-1", cfg, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(issue.acceptanceCriteria).toContain("AC-9");
  });

  it("compacts table padding, separator rows and the title line", () => {
    const out = compactAcceptanceCriteria(
      "Acceptance Criteria\n\n| # | Given | Then |\n|---|---|---|\n| AC-9 | open | search filters |",
    );
    expect(out).toBe("|#|Given|Then|\n\n|AC-9|open|search filters|");
  });

  const mk = (key: string, desc: string, ac?: string): JiraIssueContext => ({
    key,
    summary: "S",
    issueType: "Story",
    status: "Open",
    description: desc,
    comments: [],
    totalComments: 0,
    acceptanceCriteria: ac,
  });

  it("renders acceptance criteria before the description", () => {
    const out = formatJiraContext([mk("HRMS-1", "the description", "AC-1: must search")], 8000);
    expect(out.indexOf("Acceptance criteria:")).toBeGreaterThan(-1);
    expect(out.indexOf("AC-1: must search")).toBeLessThan(out.indexOf("the description"));
  });

  it("keeps every ticket and its acceptance criteria when the budget is tight", () => {
    const issues = [
      mk("HRMS-1", "d1 ".repeat(700), "AC-9: search must filter plans\n" + "AC-x: filler criterion\n".repeat(120)),
      mk("HRMS-2", "d2 ".repeat(300), "AC-1: card is shown\n" + "AC-y: filler criterion\n".repeat(40)),
      mk("HRMS-3", "d3 ".repeat(900), "AC-2: step one opens\n" + "AC-z: filler criterion\n".repeat(150)),
      mk("HRMS-4", "d4 ".repeat(600), "AC-3: review opens\n" + "AC-w: filler criterion\n".repeat(90)),
    ];
    const out = formatJiraContext(issues, 3000);
    expect(out.length).toBeLessThanOrEqual(3000);
    for (const k of ["HRMS-1", "HRMS-2", "HRMS-3", "HRMS-4"]) expect(out).toContain("## " + k + ":");
    for (const ac of ["AC-9: search must filter plans", "AC-1: card is shown", "AC-2: step one opens", "AC-3: review opens"]) {
      expect(out).toContain(ac);
    }
  });

  it("still truncates a single oversized issue to maxChars", () => {
    const out = formatJiraContext([mk("HRMS-1", "x".repeat(9000), "AC-1: first criterion")], 600);
    expect(out.length).toBeLessThanOrEqual(600);
    expect(out).toContain("AC-1: first criterion");
    expect(out).toContain("[...truncated]");
  });
});
