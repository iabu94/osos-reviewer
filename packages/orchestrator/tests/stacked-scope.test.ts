import { describe, expect, it } from "vitest";
import type { ReviewFinding } from "@osos-reviewer/shared";
import { filterFindingsToScope, parseScopedRanges } from "../src/stacked-scope.js";

const finding = (extra: Partial<ReviewFinding>): ReviewFinding => ({
  category: "integration",
  severity: "medium",
  confidence: "confirmed",
  title: "t",
  description: "d",
  evidence: "e",
  ...extra,
});

const diff = [
  "diff --git a/src/header.ts b/src/header.ts",
  "index 111..222 100644",
  "--- a/src/header.ts",
  "+++ b/src/header.ts",
  "@@ -483,4 +483,5 @@ export class Header {",
  "     effect(() => {",
  "       this.mode();",
  "+      this.isLockedByLines();",
  "       if (this.initialised) {",
  "diff --git a/src/new.ts b/src/new.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/new.ts",
  "@@ -0,0 +1,3 @@",
  "+a",
  "+b",
  "+c",
  "diff --git a/src/gone.ts b/src/gone.ts",
  "deleted file mode 100644",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-a",
  "-b",
  "diff --git a/src/trim.ts b/src/trim.ts",
  "--- a/src/trim.ts",
  "+++ b/src/trim.ts",
  "@@ -10,3 +9,0 @@ ctx",
  "-a",
  "",
].join("\n");

describe("parseScopedRanges", () => {
  it("maps each file to its head-side hunk ranges", () => {
    const r = parseScopedRanges(diff);
    expect([...r.keys()].sort()).toEqual(["src/gone.ts", "src/header.ts", "src/new.ts", "src/trim.ts"]);
    expect(r.get("src/header.ts")).toEqual([[483, 487]]);
    expect(r.get("src/new.ts")).toEqual([[1, 3]]);
    // Pure deletions map to the neighbouring head lines.
    expect(r.get("src/trim.ts")).toEqual([[9, 10]]);
  });

  it("handles quoted paths and multiple hunks", () => {
    const d = [
      'diff --git "a/src/with space.ts" "b/src/with space.ts"',
      '--- "a/src/with space.ts"',
      '+++ "b/src/with space.ts"',
      "@@ -1,2 +1,2 @@",
      "-a",
      "+b",
      "@@ -20,1 +20,2 @@",
      " x",
      "+y",
      "",
    ].join("\n");
    expect(parseScopedRanges(d).get("src/with space.ts")).toEqual([[1, 2], [20, 21]]);
  });
});

describe("filterFindingsToScope", () => {
  const ranges = parseScopedRanges(diff);
  const primary = () => true;

  it("drops a finding on parent-PR lines of a file the stacked PR only touched lightly (#7506 header line 755)", () => {
    const parentLine = finding({ filePath: "src/header.ts", lineStart: 755 });
    const ownLine = finding({ filePath: "src/header.ts", lineStart: 485 });
    const res = filterFindingsToScope([parentLine, ownLine], ranges, primary);
    expect(res.dropped).toEqual([parentLine]);
    expect(res.kept).toEqual([ownLine]);
  });

  it("drops findings in files that are not part of the scoped diff", () => {
    const f = finding({ filePath: "src/parent-only.ts", lineStart: 3 });
    expect(filterFindingsToScope([f], ranges, primary).dropped).toEqual([f]);
  });

  it("keeps findings whose line range overlaps a scoped hunk, and findings without a line", () => {
    const span = finding({ filePath: "src/header.ts", lineStart: 470, lineEnd: 484 });
    const noLine = finding({ filePath: "src/header.ts" });
    const res = filterFindingsToScope([span, noLine], ranges, primary);
    expect(res.kept).toEqual([span, noLine]);
  });

  it("keeps findings on companion repos and findings without a file path", () => {
    const companion = finding({ repo: "frontend", filePath: "src/parent-only.ts", lineStart: 3 });
    const general = finding({});
    const res = filterFindingsToScope([companion, general], ranges, (repo) => !repo || repo === "backend");
    expect(res.kept).toEqual([companion, general]);
    expect(res.dropped).toEqual([]);
  });

  it("normalizes ./ prefixes in finding paths", () => {
    const f = finding({ filePath: "./src/header.ts", lineStart: 485 });
    expect(filterFindingsToScope([f], ranges, primary).kept).toEqual([f]);
  });
});
