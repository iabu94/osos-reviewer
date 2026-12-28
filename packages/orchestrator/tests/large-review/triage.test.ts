import { describe, expect, it } from "vitest";
import {
  classifyFile,
  splitDiffByFile,
  triageDiff,
  truncateAtHunks,
  excludedFilesManifestLines,
} from "../../src/large-review/triage.js";

const fixture = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,1 +1,1 @@",
  "-old",
  "+new",
  "diff --git a/src/b.ts b/src/b.ts",
  "new file mode 100644",
  "index 000..333",
  "--- /dev/null",
  "+++ b/src/b.ts",
  "@@ -0,0 +1,1 @@",
  "+hello",
  "diff --git a/src/c.ts b/src/c.ts",
  "deleted file mode 100644",
  "index 444..000",
  "--- a/src/c.ts",
  "+++ /dev/null",
  "@@ -1,1 +0,0 @@",
  "-bye",
  "diff --git a/src/old.ts b/src/new.ts",
  "similarity index 90%",
  "rename from src/old.ts",
  "rename to src/new.ts",
  "diff --git a/img/logo.png b/img/logo.png",
  "index 555..666 100644",
  "Binary files a/img/logo.png and b/img/logo.png differ",
  "diff --git a/src/my file.ts b/src/my file.ts",
  "index 777..888 100644",
  "--- a/src/my file.ts\t",
  "+++ b/src/my file.ts\t",
  "@@ -1,1 +1,1 @@",
  "-x",
  "+y",
  "",
].join("\n");

function fileDiff(path: string): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
}

describe("splitDiffByFile", () => {
  it("splits paths and statuses", () => {
    const r = splitDiffByFile(fixture);
    expect(r.map((f) => [f.path, f.status])).toEqual([
      ["src/a.ts", "modified"],
      ["src/b.ts", "added"],
      ["src/c.ts", "deleted"],
      ["src/new.ts", "renamed"],
      ["img/logo.png", "binary"],
      ["src/my file.ts", "modified"],
    ]);
    expect(r[0].diff).toContain("+new");
    expect(r[0].diff).not.toContain("hello");
  });
});

describe("quoted paths", () => {
  it("decodes quoted non-ASCII paths and excludes quoted noise", () => {
    const d = [
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      "index 1..2 100644",
      '--- "a/caf\\303\\251.ts"',
      '+++ "b/caf\\303\\251.ts"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      'diff --git "a/obj/caf\\303\\251.cs" "b/obj/caf\\303\\251.cs"',
      "index 1..2 100644",
      '--- "a/obj/caf\\303\\251.cs"',
      '+++ "b/obj/caf\\303\\251.cs"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      'diff --git "a/x\\ty.ts" "b/z\\303\\251.ts"',
      "similarity index 90%",
      'rename from "x\\ty.ts"',
      'rename to "z\\303\\251.ts"',
      "",
    ].join("\n");
    expect(splitDiffByFile(d).map((f) => f.path)).toEqual([
      "café.ts",
      "obj/café.cs",
      "zé.ts",
    ]);
    const r = triageDiff(d);
    expect(r.excluded.map((e) => e.path)).toEqual(["obj/café.cs"]);
    expect(r.reviewable.map((f) => f.path)).toEqual(["café.ts", "zé.ts"]);
  });
});

describe("triageDiff", () => {
  it("excludes noise with reasons and keeps source", () => {
    const paths = [
      "package-lock.json",
      "yarn.lock",
      "Gemfile.lock",
      "a/b.snap",
      "types/x.d.ts",
      "public/app.min.js",
      "bin/x.cs",
      "obj/y.cs",
      "web/dist/z.js",
      "node_modules/q/i.js",
      "Foo.g.cs",
      "Foo.Designer.cs",
      "Data/Migrations/001_init.cs",
    ];
    const diff =
      paths.map(fileDiff).join("") +
      fileDiff("src/Keep.cs") +
      fileDiff("src/keep.ts") +
      "diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ\n";
    const r = triageDiff(diff);
    expect(r.reviewable.map((f) => f.path)).toEqual(["src/Keep.cs", "src/keep.ts"]);
    expect(r.excluded.map((e) => e.path)).toEqual([...paths, "i.png"]);
    for (const e of r.excluded) expect(e.reason.length).toBeGreaterThan(0);
    expect(r.reviewable[0].chars).toBe(r.reviewable[0].diff.length);
    expect(r.reviewable[0].kind).toBe("other");
  });

  it("all-noise diff yields empty reviewable", () => {
    expect(triageDiff(fileDiff("yarn.lock")).reviewable).toEqual([]);
  });
});

describe("classifyFile", () => {
  it("classifies", () => {
    expect(classifyFile("src/Api/OrdersController.cs")).toBe("controller");
    expect(classifyFile("a/x.component.ts")).toBe("component");
    expect(classifyFile("a/OrderDto.cs")).toBe("dto");
    expect(classifyFile("a/x.spec.ts")).toBe("test");
    expect(classifyFile("a/OrderTests.cs")).toBe("test");
    expect(classifyFile("a/OrderRepository.cs")).toBe("repository");
    expect(classifyFile("a/OrderValidator.cs")).toBe("validator");
    expect(classifyFile("a/x.service.ts")).toBe("service");
    expect(classifyFile("a/OrderService.cs")).toBe("service");
    expect(classifyFile("a/readme.txt")).toBe("other");
  });
});

describe("truncateAtHunks", () => {
  const header = "diff --git a/f b/f\n--- a/f\n+++ b/f\n";
  const h = (n: number) => `@@ -${n} +${n} @@\n-a${n}\n+b${n}\n`;

  it("keeps first two whole hunks", () => {
    const full = header + h(1) + h(2) + h(3) + "+" + "z".repeat(200) + "\n";
    const marker = "[diff truncated: 1 hunk(s) omitted]\n";
    const cap = (header + h(1) + h(2)).length + marker.length + 2;
    const r = truncateAtHunks(full, cap);
    expect(r).toEqual({ diff: header + h(1) + h(2) + marker, truncated: true });
    expect(r.diff.length).toBeLessThanOrEqual(cap);
  });

  it("unchanged under cap", () => {
    const full = header + h(1);
    expect(truncateAtHunks(full, 10000)).toEqual({ diff: full, truncated: false });
  });

  it("cuts first hunk at a line boundary", () => {
    const big = "@@ -1,5 +1,5 @@\n-aaaa\n" + "-bbbb\n".repeat(40);
    const full = header + big;
    const marker = "[diff truncated: 0 hunk(s) omitted]\n";
    const cap = header.length + "@@ -1,5 +1,5 @@\n-aaaa\n".length + marker.length + 3;
    const r = truncateAtHunks(full, cap);
    expect(r.truncated).toBe(true);
    expect(r.diff).toBe(header + "@@ -1,5 +1,5 @@\n-aaaa\n" + marker);
    expect(r.diff.length).toBeLessThanOrEqual(cap);
  });
});

describe("excludedFilesManifestLines", () => {
  it("returns nothing when no files were excluded", () => {
    expect(excludedFilesManifestLines([])).toEqual([]);
  });

  it("lists excluded migrations grouped by reason and says they are part of the PR", () => {
    const lines = excludedFilesManifestLines([
      { path: "src/DbMigrator/Migrations/20261228_AddPmo.cs", reason: "database migration" },
      { path: "src/DbMigrator/Migrations/20261228_AddPmo.Designer.cs", reason: "generated designer code" },
      { path: "package-lock.json", reason: "lockfile" },
    ]);
    const text = lines.join("\n");
    expect(text).toContain("ARE part of this pull request");
    expect(text).toContain("Do NOT report them as missing");
    expect(text).toContain("database migration (1): src/DbMigrator/Migrations/20261228_AddPmo.cs");
    expect(text).toContain("generated designer code (1): src/DbMigrator/Migrations/20261228_AddPmo.Designer.cs");
    expect(text).toContain("lockfile (1): package-lock.json");
  });

  it("caps long groups and reports how many more were omitted", () => {
    const excluded = Array.from({ length: 30 }, (_, i) => ({ path: "Migrations/M" + i + ".cs", reason: "database migration" }));
    const text = excludedFilesManifestLines(excluded).join("\n");
    expect(text).toContain("database migration (30): Migrations/M0.cs");
    expect(text).toContain("Migrations/M24.cs, and 5 more");
    expect(text).not.toContain("Migrations/M25.cs");
  });

  it("triage of a PR with a migration excludes it but the manifest keeps it visible", () => {
    const diff = [
      "diff --git a/src/Domain/Pmo.cs b/src/Domain/Pmo.cs",
      "--- a/src/Domain/Pmo.cs",
      "+++ b/src/Domain/Pmo.cs",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/src/DbMigrator/Migrations/20261228_AddPmo.cs b/src/DbMigrator/Migrations/20261228_AddPmo.cs",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/DbMigrator/Migrations/20261228_AddPmo.cs",
      "@@ -0,0 +1 @@",
      "+migrationBuilder.AddColumn();",
      "",
    ].join("\n");
    const t = triageDiff(diff);
    expect(t.reviewable.map((f) => f.path)).toEqual(["src/Domain/Pmo.cs"]);
    expect(t.excluded).toEqual([{ path: "src/DbMigrator/Migrations/20261228_AddPmo.cs", reason: "database migration" }]);
    expect(excludedFilesManifestLines(t.excluded).join("\n")).toContain("src/DbMigrator/Migrations/20261228_AddPmo.cs");
  });
});
