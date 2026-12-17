import type { SymbolType } from "@osos-reviewer/shared";
import type { Pool } from "pg";

import { endpointKey, httpCallKey } from "./contract-key.js";

export interface PrGraphSymbol {
  id: number;
  repo: string;
  filePath: string;
  symbolType: SymbolType;
  symbolName: string;
}

export interface PrFileGraph {
  symbols: PrGraphSymbol[];
  edges: Array<{ sourceSymbolId: number; targetSymbolId: number }>;
  routeLinks: Array<{ endpointSymbolId: number; httpCallSymbolId: number }>;
}

interface SymbolRow {
  id: string;
  repo: string;
  file_path: string;
  symbol_type: SymbolType;
  symbol_name: string;
  metadata: Record<string, unknown> | null;
}

interface EdgeRow {
  source_symbol_id: string;
  target_symbol_id: string | null;
}

/**
 * Loads the PR-scope symbol graph for one review: symbols, resolved
 * relationship edges between them, and FE/BE links pairing `endpoint` symbols
 * with `http_call` symbols that share an HTTP contract key.
 */
export async function loadPrFileGraph(opts: {
  pool: Pool;
  reviewId: string;
  repoIds: string[];
}): Promise<PrFileGraph> {
  const symbolRows = await opts.pool.query<SymbolRow>(
    `SELECT id, repo, file_path, symbol_type, symbol_name, metadata
     FROM code_symbols
     WHERE index_scope = 'pr' AND review_id = $1 AND repo = ANY($2::text[])
     ORDER BY id`,
    [opts.reviewId, opts.repoIds],
  );
  const symbols: PrGraphSymbol[] = symbolRows.rows.map((r) => ({
    id: Number(r.id),
    repo: r.repo,
    filePath: r.file_path,
    symbolType: r.symbol_type,
    symbolName: r.symbol_name,
  }));
  const ids = new Set(symbols.map((s) => s.id));

  const edgeRows = await opts.pool.query<EdgeRow>(
    `SELECT source_symbol_id, target_symbol_id
     FROM code_relationships
     WHERE index_scope = 'pr' AND review_id = $1 AND repo = ANY($2::text[])
     ORDER BY id`,
    [opts.reviewId, opts.repoIds],
  );
  const edges: PrFileGraph["edges"] = [];
  for (const r of edgeRows.rows) {
    if (r.target_symbol_id === null) continue;
    const sourceSymbolId = Number(r.source_symbol_id);
    const targetSymbolId = Number(r.target_symbol_id);
    if (ids.has(sourceSymbolId) && ids.has(targetSymbolId)) {
      edges.push({ sourceSymbolId, targetSymbolId });
    }
  }

  const endpointsByKey = new Map<string, number[]>();
  const callsByKey = new Map<string, number[]>();
  for (const [i, row] of symbolRows.rows.entries()) {
    const source = { symbolName: row.symbol_name, metadata: row.metadata ?? {} };
    const id = symbols[i].id;
    if (row.symbol_type === "endpoint") {
      const key = endpointKey(source);
      endpointsByKey.set(key, [...(endpointsByKey.get(key) ?? []), id]);
    } else if (row.symbol_type === "http_call") {
      const key = httpCallKey(source);
      callsByKey.set(key, [...(callsByKey.get(key) ?? []), id]);
    }
  }
  const routeLinks: PrFileGraph["routeLinks"] = [];
  for (const [key, endpointIds] of endpointsByKey) {
    for (const httpCallSymbolId of callsByKey.get(key) ?? []) {
      for (const endpointSymbolId of endpointIds) {
        routeLinks.push({ endpointSymbolId, httpCallSymbolId });
      }
    }
  }

  return { symbols, edges, routeLinks };
}
