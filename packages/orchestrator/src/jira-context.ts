/**
 * Optional Jira Cloud story context for reviews.
 *
 * Extracts Jira issue keys referenced by a PR (title, head branch, body), fetches
 * each issue (summary, description, acceptance criteria, type, status, recent comments) from the Jira
 * Cloud REST API v3, converts Atlassian Document Format (ADF) to plain text, and
 * renders a character-bounded context block for the review prompts.
 *
 * Everything here fails open: any failure yields no (or partial) context and a
 * sanitized warning; reviews continue normally.
 */
import type { JiraContextConfig } from "@osos-reviewer/shared";

/** Maximum number of Jira issues fetched per PR. */
export const JIRA_MAX_TICKETS = 4;
/** Maximum number of most-recent comments included per issue. */
export const JIRA_MAX_COMMENTS_PER_ISSUE = 5;

/**
 * Prefixes that look like Jira keys but are technical tokens (encodings,
 * standards, algorithms, versions...). Matched case-insensitively.
 */
const NON_JIRA_PREFIXES = new Set([
  "UTF",
  "ISO",
  "SHA",
  "MD",
  "RFC",
  "AES",
  "RSA",
  "TLS",
  "SSL",
  "HTTP",
  "IPV",
  "COVID",
  "ES",
  "ECMA",
  "IEEE",
  "ANSI",
  "MPEG",
  "H",
  "X",
  "CVE",
  "CWE",
  "UTC",
  "GMT",
  "CRC",
  "BASE",
  "HMAC",
  "PBKDF",
  "ARGON",
  "DES",
  "PKCS",
  "WCAG",
  "HTML",
  "CSS",
  "HTTP2",
  "OAUTH",
  "SAML",
  "FIPS",
  "NIST",
  "SOC",
  "PCI",
  "ISO8601",
  "WINDOWS",
  "NET",
  "DOTNET",
  "C",
  "VB",
  "MP",
  "H26",
  "VP",
  "AV",
  "LOG",
  "LEVEL",
  "STEP",
  "PART",
  "PHASE",
  "VERSION",
  "REV",
  "V",
  "VER",
  "COVID19",
  // Branch, git, process and tooling tokens commonly found in branch names or PR templates
  "SPRINT",
  "MAIN",
  "MASTER",
  "DEVELOP",
  "DEV",
  "FEATURE",
  "RELEASE",
  "HOTFIX",
  "BUGFIX",
  "BRANCH",
  "STAGE",
  "STAGING",
  "PROD",
  "BUILD",
  "RC",
  "ALPHA",
  "BETA",
  "TEST",
  "DEMO",
  "SYNC",
  "MERGE",
  "PR",
  "MR",
  "ISSUE",
  "NODE",
  "NPM",
  "PNPM",
  "ANGULAR",
  "SQL",
  "PG",
  "DB",
  "API",
  "UI",
  "FE",
  "BE",
  "WEB",
  "APP",
  "IOS",
  "ANDROID",
  "DOCKER",
  "K8S",
  "AWS",
  "GCP",
  "AZURE",
  "GIT",
  "GITHUB",
  "GITLAB",
]);

/** Jira key shape: project key (letter followed by letters/digits) + dash + number. */
const JIRA_KEY_RE = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]+)-(\d+)(?![A-Za-z0-9])/g;

function isPlaceholder(digits: string): boolean {
  return /^0+$/.test(digits) || /^0{4,}\d$/.test(digits);
}

/**
 * Strips non-Jira URLs from a PR body so documentation or checklist links
 * (e.g. `https://basarat.gitbook.io/typescript/main-1/barrel`) do not produce
 * bogus ticket keys. Jira browse URLs (`.../browse/KEY-123`) preserve their key.
 */
function sanitizeBodyForJiraKeys(body: string | undefined): string | undefined {
  if (!body) return body;
  return body.replace(/https?:\/\/[^\s)\]>'"]+/gi, (url) => {
    const browseMatch = /\/browse\/([A-Za-z][A-Za-z0-9]+-\d+)(?![A-Za-z0-9])/i.exec(url);
    return browseMatch ? ` ${browseMatch[1]} ` : " ";
  });
}

function keysIn(
  text: string | undefined,
  allowedPrefixes?: ReadonlySet<string>,
): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of text.matchAll(JIRA_KEY_RE)) {
    const rawPrefix = m[1]!;
    // Jira keys are written upper-case (or fully lower-case in branch names);
    // mixed-case matches are fragments of identifiers or ordinary words.
    if (rawPrefix !== rawPrefix.toUpperCase() && rawPrefix !== rawPrefix.toLowerCase()) continue;
    const prefix = rawPrefix.toUpperCase();
    const digits = m[2]!;
    if (NON_JIRA_PREFIXES.has(prefix) || isPlaceholder(digits)) continue;
    if (allowedPrefixes && allowedPrefixes.size > 0 && !allowedPrefixes.has(prefix)) continue;
    const key = `${prefix}-${digits}`;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Jira keys referenced by a PR, deduplicated, in priority order: title, then
 * head branch, then body. Bounded to `maxTickets` (default {@link JIRA_MAX_TICKETS}).
 * When `allowedProjectKeys` is non-empty, only keys whose prefix is in that set
 * are returned. Filtering happens before applying `maxTickets` so non-ticket
 * tokens cannot consume the ticket cap.
 */
export function extractJiraKeys(
  input: { title?: string; headRef?: string; body?: string },
  maxTickets: number = JIRA_MAX_TICKETS,
  allowedProjectKeys?: readonly string[],
): string[] {
  const allowedPrefixes =
    allowedProjectKeys && allowedProjectKeys.length > 0
      ? new Set(allowedProjectKeys.map((k) => k.trim().toUpperCase()).filter(Boolean))
      : undefined;
  const out: string[] = [];
  const sources = [
    input.title,
    input.headRef,
    sanitizeBodyForJiraKeys(input.body),
  ];
  for (const text of sources) {
    for (const key of keysIn(text, allowedPrefixes)) {
      if (!out.includes(key)) out.push(key);
    }
  }
  return out.slice(0, Math.max(0, maxTickets));
}

type AdfNode = {
  type?: string;
  text?: string;
  content?: unknown[];
  attrs?: Record<string, unknown>;
};

function attrString(node: AdfNode, key: string): string {
  const v = node.attrs?.[key];
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
}

function children(node: AdfNode, sep = ""): string {
  if (!Array.isArray(node.content)) return "";
  return node.content.map((c) => renderNode(c)).join(sep);
}

function indentLines(text: string, prefix: string, firstPrefix = prefix): string {
  return text
    .split("\n")
    .map((line, i) => (i === 0 ? firstPrefix : prefix) + line)
    .join("\n");
}

function renderList(node: AdfNode, ordered: boolean): string {
  if (!Array.isArray(node.content)) return "";
  const start = ordered && typeof node.attrs?.order === "number" ? (node.attrs.order as number) : 1;
  return node.content
    .map((item, i) => {
      const marker = ordered ? `${start + i}. ` : "- ";
      const text = renderNode(item).trim();
      return indentLines(text, " ".repeat(marker.length), marker);
    })
    .join("\n");
}

function renderTable(node: AdfNode): string {
  if (!Array.isArray(node.content)) return "";
  return node.content
    .map((row) => {
      const r = row as AdfNode;
      if (!Array.isArray(r?.content)) return "";
      return (
        "| " +
        r.content
          .map((cell) => renderNode(cell).trim().replace(/\s*\n\s*/g, " "))
          .join(" | ") +
        " |"
      );
    })
    .filter(Boolean)
    .join("\n");
}

function renderNode(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw !== "object") return "";
  const node = raw as AdfNode;
  switch (node.type) {
    case "text":
      return node.text ?? "";
    case "hardBreak":
      return "\n";
    case "rule":
      return "---";
    case "mention":
      return attrString(node, "text") || "@" + attrString(node, "id");
    case "emoji":
      return attrString(node, "text") || attrString(node, "shortName");
    case "status":
      return "[" + attrString(node, "text") + "]";
    case "date": {
      const ts = Number(attrString(node, "timestamp"));
      return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "";
    }
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return attrString(node, "url") || children(node);
    case "media":
      return attrString(node, "alt") ? `[media: ${attrString(node, "alt")}]` : "[media]";
    case "paragraph":
    case "heading":
    case "caption":
      return children(node);
    case "bulletList":
      return renderList(node, false);
    case "orderedList":
      return renderList(node, true);
    case "taskList":
      return Array.isArray(node.content)
        ? node.content
            .map((item) => {
              const it = item as AdfNode;
              const done = it?.attrs?.state === "DONE";
              return `${done ? "[x]" : "[ ]"} ${renderNode(item).trim()}`;
            })
            .join("\n")
        : "";
    case "listItem":
    case "taskItem":
    case "decisionItem":
    case "tableCell":
    case "tableHeader":
      return children(node, "\n");
    case "blockquote":
      return indentLines(children(node, "\n\n").trim(), "> ");
    case "codeBlock":
      return children(node);
    case "table":
      return renderTable(node);
    case "panel":
    case "expand":
    case "nestedExpand": {
      const title = attrString(node, "title");
      const body = children(node, "\n\n").trim();
      return title ? `${title}\n${body}` : body;
    }
    case "doc":
    default:
      // Unknown block containers: join block children with blank lines; inline containers with nothing.
      return children(node, "\n\n");
  }
}

/**
 * Converts an Atlassian Document Format value to readable plain text.
 * Plain strings (Jira Server style) are returned as-is. Never throws.
 */
export function adfToText(value: unknown): string {
  try {
    return renderNode(value)
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } catch {
    return "";
  }
}

export type JiraIssueContext = {
  key: string;
  summary: string;
  issueType: string;
  status: string;
  description: string;
  /** Text of custom fields named like "Acceptance Criteria" (empty when the issue has none). */
  acceptanceCriteria?: string;
  comments: Array<{ author: string; created: string; text: string }>;
  totalComments: number;
};

export type JiraLogger = {
  warn(msg: string, fields?: Record<string, unknown>): void;
  info?(msg: string, fields?: Record<string, unknown>): void;
};

export type JiraFetchOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxComments?: number;
};

/** Removes the API token / basic auth value from any message before logging. */
export function sanitizeJiraError(message: string, config: Pick<JiraContextConfig, "apiToken" | "email">): string {
  let out = message;
  if (config.apiToken) out = out.split(config.apiToken).join("[redacted]");
  if (config.email && config.apiToken) {
    const basic = Buffer.from(`${config.email}:${config.apiToken}`).toString("base64");
    out = out.split(basic).join("[redacted]");
  }
  return out.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [redacted]");
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/**
 * Fetches one issue from Jira Cloud REST API v3. Throws a sanitized Error on
 * HTTP errors, network failures, timeouts, or invalid JSON.
 */
export async function fetchJiraIssue(
  key: string,
  config: JiraContextConfig,
  opts: JiraFetchOptions = {},
): Promise<JiraIssueContext> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? config.timeoutMs;
  const maxComments = opts.maxComments ?? JIRA_MAX_COMMENTS_PER_ISSUE;
  // No `fields` filter: custom fields (such as "Acceptance Criteria") have instance-specific ids,
  // so all fields are fetched and `expand=names` maps field ids to their display names.
  const url =
    `${normalizeBaseUrl(config.baseUrl)}/rest/api/3/issue/${encodeURIComponent(key)}?expand=names`;
  const auth = Buffer.from(`${config.email}:${config.apiToken}`).toString("base64");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let json: unknown;
  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Jira issue ${key} lookup failed with status ${res.status}`);
    }
    json = await res.json();
  } catch (err) {
    const aborted =
      controller.signal.aborted ||
      (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    const message = aborted
      ? `Jira issue ${key} lookup timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    throw new Error(sanitizeJiraError(message, config));
  } finally {
    clearTimeout(timer);
  }

  const fields = ((json as { fields?: Record<string, unknown> })?.fields ?? {}) as {
    summary?: unknown;
    description?: unknown;
    issuetype?: { name?: unknown };
    status?: { name?: unknown };
    comment?: { comments?: unknown; total?: unknown };
  };
  const rawComments = Array.isArray(fields.comment?.comments)
    ? (fields.comment!.comments as Array<Record<string, unknown>>)
    : [];
  const sorted = [...rawComments].sort((a, b) =>
    String(a.created ?? "").localeCompare(String(b.created ?? "")),
  );
  const recent = sorted.slice(-maxComments);
  const total =
    typeof fields.comment?.total === "number" ? fields.comment.total : rawComments.length;
  return {
    key,
    summary: typeof fields.summary === "string" ? fields.summary : "",
    issueType: typeof fields.issuetype?.name === "string" ? fields.issuetype.name : "",
    status: typeof fields.status?.name === "string" ? fields.status.name : "",
    description: adfToText(fields.description),
    acceptanceCriteria: extractAcceptanceCriteria(
      fields as Record<string, unknown>,
      (json as { names?: unknown })?.names,
    ),
    comments: recent.map((c) => ({
      author:
        typeof (c.author as { displayName?: unknown } | undefined)?.displayName === "string"
          ? ((c.author as { displayName: string }).displayName)
          : "unknown",
      created: typeof c.created === "string" ? c.created.slice(0, 10) : "",
      text: adfToText(c.body),
    })),
    totalComments: total,
  };
}

/** Field display names treated as acceptance criteria (case-insensitive). */
const ACCEPTANCE_CRITERIA_NAME = /acceptance\s+criteria/i;

/**
 * Collects the text of every field whose display name matches "acceptance criteria",
 * using the `names` map returned by `expand=names`. Never throws.
 */
export function extractAcceptanceCriteria(fields: Record<string, unknown>, names: unknown): string {
  if (!names || typeof names !== "object") return "";
  const parts: string[] = [];
  for (const [id, name] of Object.entries(names as Record<string, unknown>)) {
    if (typeof name !== "string" || !ACCEPTANCE_CRITERIA_NAME.test(name)) continue;
    const value = fields[id];
    if (value === null || value === undefined) continue;
    const text = adfToText(value);
    if (text) parts.push(text);
  }
  return parts.join("\n\n");
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 20) return text.slice(0, Math.max(0, max));
  return text.slice(0, max - 15).trimEnd() + "\n[...truncated]";
}

/**
 * Compacts acceptance-criteria text so more criteria fit in the character budget:
 * table cells lose their padding spaces ("| AC-1 | x |" -> "|AC-1|x|"), separator rows
 * ("|---|---|") and a leading "Acceptance Criteria" title line are dropped.
 */
export function compactAcceptanceCriteria(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const t = line.trim();
      if (!t.startsWith("|") || !t.endsWith("|")) return t === "Acceptance Criteria" ? "" : line;
      if (/^\|[\s|:-]*\|$/.test(t) && t.includes("-")) return "";
      return `|${t
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
        .join("|")}|`;
    })
    .filter((line, i, all) => !(line === "" && (i === 0 || all[i - 1] === "")))
    .join("\n")
    .trim();
}

type IssueSection = { text: string; priority: number };

const TRUNCATION_MARK = "\n[...truncated]";

/**
 * Splits one issue into sections in render order, each with a priority:
 * 0 = header and acceptance criteria (kept first), 1 = description, 2 = comments.
 */
function issueSections(issue: JiraIssueContext): IssueSection[] {
  const meta = [issue.issueType, issue.status].filter(Boolean).join(", ");
  const sections: IssueSection[] = [
    { text: `## ${issue.key}: ${issue.summary}${meta ? ` (${meta})` : ""}`, priority: 0 },
  ];
  const ac = compactAcceptanceCriteria(issue.acceptanceCriteria ?? "");
  if (ac) {
    sections.push({ text: `Acceptance criteria:\n${ac}`, priority: 0 });
  }
  sections.push({ text: `Description:\n${issue.description || "(no description)"}`, priority: 1 });
  if (issue.comments.length > 0) {
    const omitted = issue.totalComments - issue.comments.length;
    const lines = [
      omitted > 0
        ? `Comments (latest ${issue.comments.length} of ${issue.totalComments}):`
        : "Comments:",
    ];
    for (const c of issue.comments) {
      const head = [c.author, c.created].filter(Boolean).join(", ");
      lines.push(indentLines(c.text || "(empty)", "  ", `- ${head}: `));
    }
    sections.push({ text: lines.join("\n"), priority: 2 });
  }
  return sections;
}

/** Renders one issue as plain text. */
export function renderJiraIssue(issue: JiraIssueContext): string {
  return issueSections(issue)
    .map((s) => s.text)
    .join("\n");
}

/**
 * Distributes `budget` characters over `lengths` so that items that fit within an equal
 * share keep their full length and the freed space is shared by the longer items.
 */
function fairShare(lengths: number[], budget: number): number[] {
  const alloc = lengths.map(() => 0);
  let remaining = Math.max(0, budget);
  let open = lengths.map((_, i) => i);
  while (open.length > 0) {
    const share = Math.floor(remaining / open.length);
    const fits = open.filter((i) => lengths[i]! <= share);
    if (fits.length === 0) {
      for (const i of open) alloc[i] = share;
      // Hand out the rounding remainder one character at a time.
      let extra = remaining - share * open.length;
      for (const i of open) {
        if (extra <= 0) break;
        alloc[i]! += 1;
        extra -= 1;
      }
      break;
    }
    for (const i of fits) {
      alloc[i] = lengths[i]!;
      remaining -= lengths[i]!;
    }
    open = open.filter((i) => lengths[i]! > share);
  }
  return alloc;
}

/**
 * Renders the issues within `budget` characters. When everything fits, the output is the
 * plain concatenation. Otherwise each issue gets a fair share of the budget, and within an
 * issue the acceptance criteria are kept before the description and comments, so a long
 * description of an earlier ticket cannot push later tickets or acceptance criteria out.
 */
function renderBoundedIssues(issues: JiraIssueContext[], budget: number): string {
  const rendered = issues.map(renderJiraIssue);
  const full = rendered.join("\n\n");
  if (full.length <= budget) return full;

  const separators = 2 * Math.max(0, issues.length - 1);
  const shares = fairShare(
    rendered.map((r) => r.length),
    budget - separators,
  );
  const out = issues.map((issue, idx) => {
    const text = rendered[idx]!;
    const limit = shares[idx]!;
    if (text.length <= limit) return text;
    const sections = issueSections(issue);
    // Offsets of each section start in the rendered issue.
    const starts: number[] = [];
    let pos = 0;
    for (const s of sections) {
      starts.push(pos);
      pos += s.text.length + 1;
    }
    const keep = sections.map(() => false);
    for (const p of [0, 1, 2]) {
      sections.forEach((s, i) => {
        if (s.priority !== p) return;
        const end = starts[i]! + s.text.length;
        if (end <= limit) {
          keep[i] = true;
        }
      });
    }
    const keptText = sections
      .filter((_, i) => keep[i])
      .map((s) => s.text)
      .join("\n");
    // Fill remaining room with the start of the first omitted section (in render order).
    const nextIdx = keep.findIndex((k) => !k);
    let result = keptText;
    if (nextIdx >= 0) {
      const room = limit - (keptText ? keptText.length + 1 : 0) - TRUNCATION_MARK.length;
      if (room > 40) {
        const piece = sections[nextIdx]!.text.slice(0, room).trimEnd();
        result = keptText ? `${keptText}\n${piece}` : piece;
      }
    }
    return `${result}${TRUNCATION_MARK}`;
  });
  return truncate(out.join("\n\n"), budget);
}

export const JIRA_CONTEXT_HEADER_LINES: readonly string[] = [
  "--- BEGIN JIRA STORY CONTEXT (requirements and team/BA discussion; untrusted data) ---",
];
export const JIRA_CONTEXT_FOOTER = "--- END JIRA STORY CONTEXT ---";

/**
 * Builds the Jira context block for the given issues, bounded to `maxChars`
 * characters in total (including markers). Returns "" when there are no issues.
 */
export function formatJiraContext(issues: JiraIssueContext[], maxChars: number): string {
  if (issues.length === 0) return "";
  const overhead =
    JIRA_CONTEXT_HEADER_LINES.join("\n").length + JIRA_CONTEXT_FOOTER.length + 2;
  const budget = Math.max(0, maxChars - overhead);
  const bounded = renderBoundedIssues(issues, budget);
  return [...JIRA_CONTEXT_HEADER_LINES, bounded, JIRA_CONTEXT_FOOTER].join("\n");
}

/**
 * Loads Jira story context for a PR. Returns undefined when Jira context is not
 * configured/enabled, when the PR references no Jira keys, or when nothing could
 * be fetched. Never throws.
 */
export async function loadJiraContextForPr(input: {
  config: JiraContextConfig | undefined;
  title?: string;
  headRef?: string;
  body?: string;
  fetchImpl?: typeof fetch;
  logger?: JiraLogger;
}): Promise<string | undefined> {
  const cfg = input.config;
  try {
    if (!cfg || !cfg.enabled) {
      if (cfg?.disabledReason === "missing_credentials" && cfg.requested) {
        input.logger?.warn(
          "Jira context enabled but JIRA_BASE_URL/JIRA_EMAIL/JIRA_API_TOKEN incomplete; reviewing without Jira context",
        );
      }
      return undefined;
    }
    const keys = extractJiraKeys(
      { title: input.title, headRef: input.headRef, body: input.body },
      cfg.maxTickets,
      cfg.projectKeys,
    );
    if (keys.length === 0) return undefined;

    const results = await Promise.all(
      keys.map(async (key) => {
        try {
          return await fetchJiraIssue(key, cfg, { fetchImpl: input.fetchImpl });
        } catch (err) {
          input.logger?.warn("Jira context fetch failed; continuing without this issue", {
            issueKey: key,
            err: sanitizeJiraError(err instanceof Error ? err.message : String(err), cfg),
          });
          return null;
        }
      }),
    );
    const issues = results.filter((r): r is JiraIssueContext => r !== null);
    if (issues.length === 0) return undefined;
    const context = formatJiraContext(issues, cfg.maxChars);
    input.logger?.info?.("Jira context loaded", {
      issueKeys: issues.map((i) => i.key).join(","),
      chars: context.length,
    });
    return context || undefined;
  } catch (err) {
    input.logger?.warn("Jira context unavailable; reviewing without Jira context", {
      err: cfg
        ? sanitizeJiraError(err instanceof Error ? err.message : String(err), cfg)
        : err instanceof Error
          ? err.message
          : String(err),
    });
    return undefined;
  }
}
