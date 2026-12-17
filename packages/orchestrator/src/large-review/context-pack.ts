import {
  findSimilarSymbols,
  traceFeBeIntegration,
  traceSymbolImpact,
  type PrGraphSymbol,
} from "@osos-reviewer/code-intel";
import { retrieveCodingStandards, type EmbeddingProvider } from "@osos-reviewer/knowledge";
import type {
  CodingStandardRule,
  DocumentCategory,
  DocumentTechnology,
  SymbolType,
} from "@osos-reviewer/shared";
import type { Pool } from "pg";

import type { Cluster, FileKind } from "./types.js";

export interface ContextPack {
  integration: string;
  impact: string;
  reusability: string;
  standards: string;
}

export interface ContextPackDeps {
  /** Shared across clusters of one review; keyed by the query tuple. */
  standardsCache?: Map<string, CodingStandardRule[]>;
  pool: Pool;
  embedder: EmbeddingProvider;
  reviewId: string;
  backendRepoIds: string[];
  frontendRepoIds: string[];
  traceIntegration?: typeof traceFeBeIntegration;
  traceImpact?: typeof traceSymbolImpact;
  findSimilar?: typeof findSimilarSymbols;
  retrieveStandards?: typeof retrieveCodingStandards;
}

type StandardsQuery = {
  query: string;
  category: Extract<DocumentCategory, "coding-standards" | "architecture" | "security">;
  technology: Extract<DocumentTechnology, "dotnet" | "angular" | "database" | "general">;
};

const DEFAULT_BUDGET = 12000;
const NONE = "none found";
const MAX_SEEDS = 8;
const IMPACT_SEED_TYPES: ReadonlySet<SymbolType> = new Set([
  "endpoint",
  "dto",
  "service_method",
  "interface",
  "angular_service",
  "controller",
]);

const HEADINGS: Array<[keyof ContextPack, string]> = [
  ["integration", "## FE/BE integration"],
  ["impact", "## Impact"],
  ["reusability", "## Reusability"],
  ["standards", "## Coding standards"],
];

export function standardsQueriesFor(kinds: FileKind[]): StandardsQuery[] {
  const set = new Set(kinds);
  const out: StandardsQuery[] = [];
  if (set.has("controller") || set.has("endpoint")) {
    out.push({
      query: "API route and endpoint naming conventions for controllers",
      category: "coding-standards",
      technology: "dotnet",
    });
  }
  if (set.has("dto") || set.has("service") || set.has("repository") || set.has("validator")) {
    out.push({
      query: "service, DTO, repository and validation conventions",
      category: "coding-standards",
      technology: "dotnet",
    });
  }
  if (set.has("component")) {
    out.push({
      query: "Angular component, service and template conventions",
      category: "coding-standards",
      technology: "angular",
    });
  }
  if (set.has("migration")) {
    out.push({
      query: "database migration and schema conventions",
      category: "coding-standards",
      technology: "database",
    });
  }
  if (out.length === 0) {
    out.push({
      query: "general coding standards and code quality rules",
      category: "coding-standards",
      technology: "general",
    });
  }
  return out;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, Math.max(0, max));
  return `${text.slice(0, max - 1)}…`;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Joins rows, dropping rows from the end until the section fits; never empty. */
function fitRows(rawRows: string[], max: number): string {
  // Untrusted text: collapse all whitespace so a row cannot forge headings or extra lines.
  const rows = rawRows.map(oneLine);
  if (rows.length === 0) return NONE;
  const kept: string[] = [];
  let len = 0;
  for (const row of rows) {
    const add = row.length + (kept.length > 0 ? 1 : 0);
    if (len + add > max) break;
    kept.push(row);
    len += add;
  }
  if (kept.length === 0) return truncate(rows[0]!, max);
  return kept.join("\n");
}

async function guarded(fn: () => Promise<string[]>, max: number): Promise<string> {
  try {
    return fitRows(await fn(), max);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return truncate(oneLine(`unavailable: ${msg}`), max);
  }
}

const evLine = (e: { symbolName: string; symbolType: string; filePath: string; lineStart: number | null; signature: string }) =>
  `${e.symbolType} ${e.symbolName} (${e.filePath}${e.lineStart !== null ? `:${e.lineStart}` : ""}) ${e.signature}`;

export async function buildContextPack(
  cluster: Cluster,
  symbols: PrGraphSymbol[],
  deps: ContextPackDeps,
  budgetChars: number = DEFAULT_BUDGET,
): Promise<ContextPack> {
  const traceIntegration = deps.traceIntegration ?? traceFeBeIntegration;
  const traceImpact = deps.traceImpact ?? traceSymbolImpact;
  const findSimilar = deps.findSimilar ?? findSimilarSymbols;
  const retrieveStandards = deps.retrieveStandards ?? retrieveCodingStandards;

  const overhead = HEADINGS.reduce((n, [, h]) => n + h.length + 3, 0);
  const sectionMax = Math.max(1, Math.floor((budgetChars - overhead) / 4));

  const clusterPaths = new Set(cluster.files.map((f) => f.path));
  const relevantPaths = new Set([...clusterPaths, ...cluster.linkedFiles.map((l) => l.path)]);
  const addedPaths = new Set(cluster.files.filter((f) => f.status === "added").map((f) => f.path));
  const inCluster = symbols.filter((s) => clusterPaths.has(s.filePath));

  const integration = guarded(async () => {
    const all = await traceIntegration({
      pool: deps.pool,
      backendRepoIds: deps.backendRepoIds,
      frontendRepoIds: deps.frontendRepoIds,
      reviewId: deps.reviewId,
      indexScope: "pr",
      limit: 200,
      includeUnmatchedBackend: true,
    });
    return all
      .filter(
        (m) =>
          (m.frontend && relevantPaths.has(m.frontend.filePath)) ||
          (m.backend && relevantPaths.has(m.backend.filePath)),
      )
      .map((m) => `- [${m.kind}] ${m.summary}`);
  }, sectionMax);

  const impact = guarded(async () => {
    const seeds = inCluster.filter((s) => IMPACT_SEED_TYPES.has(s.symbolType)).slice(0, MAX_SEEDS);
    const rows: string[] = [];
    for (const seed of seeds) {
      const res = await traceImpact({
        pool: deps.pool,
        symbolName: seed.symbolName,
        repoIds: [...deps.backendRepoIds, ...deps.frontendRepoIds],
        reviewId: deps.reviewId,
        maxDepth: 2,
        limit: 20,
      });
      for (const r of res) {
        if (r.via === "seed") continue;
        rows.push(`- ${seed.symbolName} <- ${r.via} d${r.depth}: ${evLine(r)}`);
      }
    }
    return rows;
  }, sectionMax);

  const reusability = guarded(async () => {
    const seeds = inCluster.filter((s) => addedPaths.has(s.filePath)).slice(0, MAX_SEEDS);
    const rows: string[] = [];
    for (const seed of seeds) {
      const res = await findSimilar({
        pool: deps.pool,
        embedder: deps.embedder,
        query: seed.symbolName,
        repoIds: [...deps.backendRepoIds, ...deps.frontendRepoIds],
        reviewId: deps.reviewId,
        limit: 3,
      });
      for (const r of res) {
        if (addedPaths.has(r.filePath)) continue;
        rows.push(`- ${seed.symbolName} ~ ${evLine(r)} score=${r.score.toFixed(2)}: ${r.explanation}`);
      }
    }
    return rows;
  }, sectionMax);

  const standards = guarded(async () => {
    const cache = deps.standardsCache;
    const rows: string[] = [];
    const seen = new Set<string>();
    for (const q of standardsQueriesFor(cluster.files.map((f) => f.kind))) {
      const key = JSON.stringify([q.query, q.category, q.technology]);
      let rules = cache?.get(key);
      if (rules === undefined) {
        rules = await retrieveStandards({
          pool: deps.pool,
          embedder: deps.embedder,
          query: q.query,
          category: q.category,
          technology: q.technology,
          limit: 3,
        });
        cache?.set(key, rules);
      }
      for (const r of rules) {
        const row = `- ${r.ruleText} (${r.documentTitle} / ${r.section})`;
        if (seen.has(row)) continue;
        seen.add(row);
        rows.push(row);
      }
    }
    return rows;
  }, sectionMax);

  const [i, m, r, s] = await Promise.all([integration, impact, reusability, standards]);
  return { integration: i, impact: m, reusability: r, standards: s };
}

export function renderContextPack(pack: ContextPack): string {
  return HEADINGS.map(([key, heading]) => `${heading}\n${pack[key]}`).join("\n\n");
}
