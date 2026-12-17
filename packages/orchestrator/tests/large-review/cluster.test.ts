import type { PrFileGraph } from "@osos-reviewer/code-intel";
import { describe, expect, it } from "vitest";
import { buildClusters } from "../../src/large-review/cluster.js";
import type { FileDiff } from "../../src/large-review/types.js";

function file(path: string, chars = 100): FileDiff {
  const header = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
  const body = `@@ -1,1 +1,1 @@\n+${"x".repeat(Math.max(0, chars - header.length - 20))}\n`;
  const diff = (header + body).padEnd(chars, "\n");
  return { path, diff, chars: diff.length, kind: "other", status: "modified" };
}

const emptyGraph: PrFileGraph = { symbols: [], edges: [], routeLinks: [] };
const sym = (id: number, repo: string, filePath: string) => ({
  id,
  repo,
  filePath,
  symbolType: "function" as never,
  symbolName: `s${id}`,
});

describe("buildClusters", () => {
  it("joins files by edges and attaches companion files via routeLinks as linkedFiles", () => {
    const files = [file("api/Orders/OrdersEndpoint.cs"), file("api/Billing/OrdersController.cs")];
    const graph: PrFileGraph = {
      symbols: [
        sym(1, "be", "api/Orders/OrdersEndpoint.cs"),
        sym(2, "be", "api/Billing/OrdersController.cs"),
        sym(3, "fe", "src/orders.client.ts"),
      ],
      edges: [
        { sourceSymbolId: 1, targetSymbolId: 2 },
        { sourceSymbolId: 1, targetSymbolId: 2 },
      ],
      routeLinks: [{ endpointSymbolId: 1, httpCallSymbolId: 3 }],
    };
    const clusters = buildClusters({ files, graph, primaryRepoId: "be", maxChars: 10_000 });
    expect(clusters).toHaveLength(1);
    expect(clusters[0].files.map((f) => f.path).sort()).toEqual(files.map((f) => f.path).sort());
    expect(clusters[0].linkedFiles).toEqual([{ repo: "fe", path: "src/orders.client.ts" }]);
  });

  it("groups graphless files by top-level feature directory", () => {
    const files = [
      file("src/auth/a.ts", 3000),
      file("src/auth/b.ts", 3000),
      file("src/auth/deep/c.ts", 3000),
      file("src/pay/d.ts", 3000),
      file("src/pay/e.ts", 3000),
    ];
    const clusters = buildClusters({ files, graph: emptyGraph, primaryRepoId: "be", maxChars: 20_000 });
    const sets = clusters.map((c) => c.files.map((f) => f.path).sort());
    expect(sets).toContainEqual(["src/auth/a.ts", "src/auth/b.ts", "src/auth/deep/c.ts"]);
    expect(sets).toContainEqual(["src/pay/d.ts", "src/pay/e.ts"]);
    expect(clusters).toHaveLength(2);
  });

  it("splits clusters over maxChars by directory, then size", () => {
    const files = [
      file("src/big/x/a.ts", 600),
      file("src/big/x/b.ts", 600),
      file("src/big/y/c.ts", 600),
      file("src/big/y/d.ts", 600),
      file("src/big/z/e.ts", 600),
    ];
    const clusters = buildClusters({ files, graph: emptyGraph, primaryRepoId: "be", maxChars: 1300 });
    for (const c of clusters) {
      expect(c.files.reduce((s, f) => s + f.chars, 0)).toBeLessThanOrEqual(1300);
    }
    expect(clusters.length).toBeGreaterThan(1);
    expect(clusters.flatMap((c) => c.files.map((f) => f.path)).sort()).toEqual(
      files.map((f) => f.path).sort(),
    );
  });

  it("bin-packs tiny unrelated singletons into misc clusters", () => {
    const tiny = Array.from({ length: 11 }, (_, i) =>
      file(`t${String(i).padStart(2, "0")}/x/f.ts`, 99),
    );
    const files = [...tiny, file("e5/x/big1.ts", 600), file("f6/x/big2.ts", 600)];
    const clusters = buildClusters({ files, graph: emptyGraph, primaryRepoId: "be", maxChars: 1000 });
    const misc = clusters.filter((c) => c.name.startsWith("misc-"));
    expect(misc.map((c) => c.name)).toEqual(["misc-1", "misc-2"]);
    expect(misc[0].files).toHaveLength(10);
    expect(misc[1].files.map((f) => f.path)).toEqual(["t10/x/f.ts"]);
    for (const m of misc) expect(m.files.reduce((s, f) => s + f.chars, 0)).toBeLessThanOrEqual(1000);
    expect(clusters.filter((c) => !c.name.startsWith("misc-"))).toHaveLength(2);
  });

  it("makes an over-sized single file its own truncated cluster", () => {
    const big = file("src/a/huge.ts", 5000);
    const withHunks: FileDiff = {
      ...big,
      diff: `${big.diff.split("\n@@")[0]}\n@@ -1 +1 @@\n${"+line\n".repeat(1000)}`,
    };
    withHunks.chars = withHunks.diff.length;
    const clusters = buildClusters({
      files: [withHunks, file("src/a/small.ts", 300)],
      graph: emptyGraph,
      primaryRepoId: "be",
      maxChars: 1000,
    });
    const huge = clusters.find((c) => c.files.some((f) => f.path === "src/a/huge.ts"))!;
    expect(huge.files).toHaveLength(1);
    expect(huge.files[0].truncated).toBe(true);
    expect(huge.files[0].diff.length).toBeLessThanOrEqual(1000);
    expect(huge.files[0].chars).toBe(huge.files[0].diff.length);
  });

  it("covers every input file exactly once with an empty graph", () => {
    const files = Array.from({ length: 30 }, (_, i) =>
      file(`mod${i % 7}/sub${i % 3}/f${i}.ts`, 100 + i * 37),
    );
    const clusters = buildClusters({ files, graph: emptyGraph, primaryRepoId: "be", maxChars: 1500 });
    const paths = clusters.flatMap((c) => c.files.map((f) => f.path));
    expect(paths.sort()).toEqual(files.map((f) => f.path).sort());
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("is deterministic with c1, c2, ... ids regardless of input order", () => {
    const files = Array.from({ length: 12 }, (_, i) => file(`m${i % 4}/s/f${i}.ts`, 400));
    const a = buildClusters({ files, graph: emptyGraph, primaryRepoId: "be", maxChars: 1000 });
    const b = buildClusters({
      files: [...files].reverse(),
      graph: emptyGraph,
      primaryRepoId: "be",
      maxChars: 1000,
    });
    expect(b).toEqual(a);
    expect(a.map((c) => c.id)).toEqual(a.map((_, i) => `c${i + 1}`));
  });
});

describe("buildClusters ordering and naming", () => {
  it("orders non-misc clusters by best file-kind priority, then path; misc last", () => {
    const withKind = (path: string, kind: FileDiff["kind"]): FileDiff => ({ ...file(path, 600), kind });
    const files = [
      withKind("a1/x/t.ts", "test"),
      withKind("b2/x/s.ts", "service"),
      withKind("c3/x/e.ts", "endpoint"),
      file("d4/x/tiny.ts", 50),
    ];
    const clusters = buildClusters({ files, graph: emptyGraph, primaryRepoId: "be", maxChars: 1000 });
    expect(clusters.map((c) => c.files[0].path)).toEqual([
      "c3/x/e.ts",
      "b2/x/s.ts",
      "a1/x/t.ts",
      "d4/x/tiny.ts",
    ]);
    expect(clusters.map((c) => c.id)).toEqual(["c1", "c2", "c3", "c4"]);
  });

  it("suffixes split parts of one group with (part k)", () => {
    const files = [
      file("src/big/x/a.ts", 600),
      file("src/big/x/b.ts", 600),
      file("src/big/y/c.ts", 600),
      file("src/big/y/d.ts", 600),
    ];
    const clusters = buildClusters({ files, graph: emptyGraph, primaryRepoId: "be", maxChars: 1300 });
    expect(clusters.map((c) => c.name)).toEqual(["src/big (part 1)", "src/big (part 2)"]);
  });
});
