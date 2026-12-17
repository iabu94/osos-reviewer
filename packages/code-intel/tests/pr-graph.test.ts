import {
  createPool,
  ensureDatabase,
  migrate,
  resolveTestDatabaseUrl,
} from "@osos-reviewer/db";
import { afterAll, beforeAll, beforeEach, expect, it, describe } from "vitest";

import { loadPrFileGraph, replaceFileSymbols, type ParsedSymbol } from "../src/index.js";

const databaseUrl = resolveTestDatabaseUrl();
const describeWithDatabase = databaseUrl ? describe : describe.skip;

function sym(
  name: string,
  symbolType: ParsedSymbol["symbolType"],
  filePath: string,
  metadata?: Record<string, unknown>,
): ParsedSymbol {
  return {
    symbolType,
    symbolName: name,
    filePath,
    lineStart: 1,
    lineEnd: 2,
    signature: `sig ${name}`,
    metadata,
  };
}

describeWithDatabase("loadPrFileGraph", () => {
  let pool: ReturnType<typeof createPool>;

  const put = (
    repo: string,
    filePath: string,
    symbols: ParsedSymbol[],
    opts: { scope?: "pr" | "baseline"; reviewId?: string | null; rels?: boolean } = {},
  ) => {
    const scope = opts.scope ?? "pr";
    return replaceFileSymbols({
      pool,
      repo,
      indexScope: scope,
      reviewId: scope === "pr" ? (opts.reviewId ?? "r1") : null,
      commitSha: "abc",
      branchTag: null,
      filePath,
      contentHash: "h",
      symbols,
      relationships: opts.rels
        ? [
            {
              sourceName: "Svc.Get",
              sourceType: "service_method",
              targetName: "Repo.Find",
              relationshipType: "calls",
              filePath,
              lineStart: 1,
            },
          ]
        : [],
    });
  };

  beforeAll(async () => {
    await ensureDatabase(databaseUrl!);
    pool = createPool(databaseUrl!);
    await migrate(pool);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE code_relationships, code_symbols RESTART IDENTITY CASCADE");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("loads symbols, call edges and FE/BE route links", async () => {
    await put(
      "backend",
      "src/Orders.cs",
      [
        sym("GET api/orders", "endpoint", "src/Orders.cs", {
          httpMethod: "GET",
          route: "api/orders",
        }),
        sym("Svc.Get", "service_method", "src/Orders.cs"),
        sym("Repo.Find", "service_method", "src/Orders.cs"),
      ],
      { rels: true },
    );
    await put("frontend", "src/api.ts", [
      sym("GET /api/orders/", "http_call", "src/api.ts", {
        httpMethod: "GET",
        path: "/api/orders/",
      }),
    ]);

    const graph = await loadPrFileGraph({
      pool,
      reviewId: "r1",
      repoIds: ["backend", "frontend"],
    });
    expect(graph.symbols).toHaveLength(4);
    const byName = new Map(graph.symbols.map((s) => [s.symbolName, s]));
    expect(byName.get("GET /api/orders/")).toMatchObject({
      repo: "frontend",
      filePath: "src/api.ts",
      symbolType: "http_call",
    });
    expect(graph.edges).toEqual([
      {
        sourceSymbolId: byName.get("Svc.Get")!.id,
        targetSymbolId: byName.get("Repo.Find")!.id,
      },
    ]);
    expect(graph.routeLinks).toEqual([
      {
        endpointSymbolId: byName.get("GET api/orders")!.id,
        httpCallSymbolId: byName.get("GET /api/orders/")!.id,
      },
    ]);
  });

  it("ignores other reviews and baseline rows", async () => {
    await put("backend", "src/A.cs", [sym("A", "controller", "src/A.cs")], { reviewId: "other" });
    await put("backend", "src/B.cs", [sym("B", "controller", "src/B.cs")], { scope: "baseline" });
    await put("backend", "src/C.cs", [sym("C", "controller", "src/C.cs")]);
    const graph = await loadPrFileGraph({ pool, reviewId: "r1", repoIds: ["backend"] });
    expect(graph.symbols.map((s) => s.symbolName)).toEqual(["C"]);
  });

  it("returns an empty graph for an empty index", async () => {
    const graph = await loadPrFileGraph({ pool, reviewId: "r1", repoIds: ["backend"] });
    expect(graph).toEqual({ symbols: [], edges: [], routeLinks: [] });
  });
});
