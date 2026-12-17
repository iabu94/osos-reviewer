import type { PrFileGraph } from "@osos-reviewer/code-intel";

import { truncateAtHunks } from "./triage.js";
import type { Cluster, FileDiff, FileKind, LinkedFile } from "./types.js";

const MISC_FRACTION = 0.1;

/** Lower index = higher priority when naming a cluster by kind. */
const KIND_PRIORITY: FileKind[] = [
  "endpoint",
  "controller",
  "service",
  "repository",
  "dto",
  "validator",
  "component",
  "migration",
  "config",
  "test",
  "other",
];

class UnionFind {
  private parent = new Map<string, string>();
  add(x: string): void {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }
  find(x: string): string {
    let root = x;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    let cur = x;
    while (cur !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // Smaller string becomes root so results do not depend on call order.
    if (ra < rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/** Feature directory: the first two path segments of the containing directory. */
function featureDir(path: string): string {
  return dirOf(path).split("/").filter(Boolean).slice(0, 2).join("/");
}

function total(files: FileDiff[]): number {
  return files.reduce((s, f) => s + f.chars, 0);
}

/** Sequentially pack path-sorted files into bins of at most maxChars. */
function packBySize(files: FileDiff[], maxChars: number): FileDiff[][] {
  const bins: FileDiff[][] = [];
  let cur: FileDiff[] = [];
  let size = 0;
  for (const f of files) {
    if (cur.length > 0 && size + f.chars > maxChars) {
      bins.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(f);
    size += f.chars;
  }
  if (cur.length > 0) bins.push(cur);
  return bins;
}

/** Split an over-sized group by directory first, then by size within a directory. */
function splitGroup(files: FileDiff[], maxChars: number): FileDiff[][] {
  if (total(files) <= maxChars) return [files];
  const byDir = new Map<string, FileDiff[]>();
  for (const f of files) {
    const d = dirOf(f.path);
    byDir.set(d, [...(byDir.get(d) ?? []), f]);
  }
  if (byDir.size === 1) return packBySize(files, maxChars);
  const bins: FileDiff[][] = [];
  let cur: FileDiff[] = [];
  const flush = () => {
    if (cur.length > 0) bins.push(cur);
    cur = [];
  };
  for (const d of [...byDir.keys()].sort(cmp)) {
    const group = byDir.get(d)!;
    if (total(group) > maxChars) {
      flush();
      bins.push(...packBySize(group, maxChars));
    } else if (total(cur) + total(group) > maxChars) {
      flush();
      cur = [...group];
    } else {
      cur.push(...group);
    }
  }
  flush();
  return bins;
}

function nameFor(files: FileDiff[]): string {
  const counts = new Map<string, number>();
  for (const f of files) {
    const d = featureDir(f.path);
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0];
  if (best) return best[0];
  const kind = [...files]
    .map((f) => f.kind)
    .sort((a, b) => KIND_PRIORITY.indexOf(a) - KIND_PRIORITY.indexOf(b))[0];
  return kind ?? "root";
}

/**
 * Deterministically partitions a large PR's files into review clusters.
 * Strong links (graph edges, FE/BE route links) merge files; remaining files
 * are grouped by feature directory. Companion-repo files never become `files`,
 * only `linkedFiles` of the clusters they connect to.
 */
export function buildClusters(opts: {
  files: FileDiff[];
  graph: PrFileGraph;
  primaryRepoId: string;
  maxChars: number;
}): Cluster[] {
  const { graph, primaryRepoId, maxChars } = opts;

  // Oversized files become their own truncated clusters up front.
  const sorted = [...opts.files].sort((a, b) => cmp(a.path, b.path));
  const standalone: FileDiff[] = [];
  const normal: FileDiff[] = [];
  for (const f of sorted) {
    if (f.chars > maxChars) {
      const t = truncateAtHunks(f.diff, maxChars);
      standalone.push({ ...f, diff: t.diff, chars: t.diff.length, truncated: true });
    } else {
      normal.push(f);
    }
  }

  const inputPaths = new Set(normal.map((f) => f.path));
  const symbolById = new Map(graph.symbols.map((s) => [s.id, s]));
  const nodeOf = (id: number): { companion: boolean; key: string; path: string } | undefined => {
    const s = symbolById.get(id);
    if (!s) return undefined;
    if (s.repo === primaryRepoId) {
      return inputPaths.has(s.filePath) ? { companion: false, key: s.filePath, path: s.filePath } : undefined;
    }
    return { companion: true, key: `${s.repo}\u0000${s.filePath}`, path: s.filePath };
  };

  const uf = new UnionFind();
  for (const f of normal) uf.add(f.path);
  const hasStrong = new Set<string>();
  const companionLinks = new Map<string, Set<string>>();
  const pairs: Array<[number, number]> = [
    ...graph.edges.map((e): [number, number] => [e.sourceSymbolId, e.targetSymbolId]),
    ...graph.routeLinks.map((r): [number, number] => [r.endpointSymbolId, r.httpCallSymbolId]),
  ];
  for (const [x, y] of pairs) {
    const a = nodeOf(x);
    const b = nodeOf(y);
    if (!a || !b) continue;
    if (!a.companion && !b.companion) {
      if (a.key === b.key) continue;
      uf.union(a.key, b.key);
      hasStrong.add(a.key);
      hasStrong.add(b.key);
    } else if (a.companion !== b.companion) {
      const [c, p] = a.companion ? [a, b] : [b, a];
      companionLinks.set(c.key, (companionLinks.get(c.key) ?? new Set()).add(p.key));
    }
  }

  // Weak edge: same feature directory, only for files without a strong edge.
  const weakRep = new Map<string, string>();
  for (const f of normal) {
    if (hasStrong.has(f.path)) continue;
    const dir = featureDir(f.path);
    const rep = weakRep.get(dir);
    if (rep === undefined) weakRep.set(dir, f.path);
    else uf.union(rep, f.path);
  }

  const groups = new Map<string, FileDiff[]>();
  for (const f of normal) {
    const root = uf.find(f.path);
    groups.set(root, [...(groups.get(root) ?? []), f]);
  }

  const parts: FileDiff[][] = [];
  // Split parts of one group share a name; remember each part's 1-based index.
  const partNo = new Map<FileDiff[], number>();
  for (const root of [...groups.keys()].sort(cmp)) {
    const split = splitGroup(groups.get(root)!, maxChars);
    if (split.length > 1) split.forEach((p, k) => partNo.set(p, k + 1));
    parts.push(...split);
  }
  parts.push(...standalone.map((f) => [f]));

  // Tiny singletons are bin-packed into misc clusters.
  const limit = maxChars * MISC_FRACTION;
  const isTiny = (p: FileDiff[]) => p.length === 1 && !p[0].truncated && p[0].chars < limit;
  const main = parts.filter((p) => !isTiny(p));
  const tiny = parts.filter(isTiny).map((p) => p[0]);
  const miscBins = packBySize(tiny.sort((a, b) => cmp(a.path, b.path)), maxChars);

  const rank = (p: FileDiff[]) => Math.min(...p.map((f) => KIND_PRIORITY.indexOf(f.kind)));
  main.sort((a, b) => rank(a) - rank(b) || cmp(a[0].path, b[0].path));
  const ordered: Array<{ name: string; files: FileDiff[] }> = [
    ...main.map((files) => {
      const k = partNo.get(files);
      return { name: k ? `${nameFor(files)} (part ${k})` : nameFor(files), files };
    }),
    ...miscBins.map((files, i) => ({ name: `misc-${i + 1}`, files })),
  ];

  return ordered.map(({ name, files }, i) => {
    const paths = new Set(files.map((f) => f.path));
    const linked: LinkedFile[] = [];
    for (const [key, targets] of companionLinks) {
      if ([...targets].some((t) => paths.has(t))) {
        const [repo, path] = key.split("\u0000");
        linked.push({ repo, path });
      }
    }
    linked.sort((a, b) => cmp(a.repo, b.repo) || cmp(a.path, b.path));
    return { id: `c${i + 1}`, name, files, linkedFiles: linked };
  });
}
