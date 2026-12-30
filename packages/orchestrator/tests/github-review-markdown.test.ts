import { describe, expect, it } from "vitest";
import { NO_FINDINGS_SUMMARY, type ReviewFinding } from "@osos-reviewer/shared";
import {
  buildGithubReviewPayload,
  parseRightSideHunks,
  withOrPrefix,
  reviewIdMarker,
} from "../src/github-review-markdown.js";

const pull = {
  owner: "acme",
  repo: "be",
  headSha: "abc123",
  filePaths: ["src/A.cs", "src/B.cs"],
};

function finding(partial: Partial<ReviewFinding>): ReviewFinding {
  return {
    category: "other",
    severity: "medium",
    confidence: "confirmed",
    title: "t",
    description: "d",
    evidence: "e",
    ...partial,
  };
}

describe("buildGithubReviewPayload", () => {
  it("empty findings uses NO_FINDINGS_SUMMARY and marker", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev1",
        status: "completed",
        report: { summary: "ignored", findings: [] },
      },
      pull,
    );
    expect(payload.event).toBe("COMMENT");
    expect(payload.commit_id).toBe("abc123");
    expect(payload.body).toContain(NO_FINDINGS_SUMMARY);
    expect(payload.body).toContain(reviewIdMarker("rev1"));
    expect(payload.comments).toEqual([]);
  });

  it("failed review includes error code and not NO_FINDINGS_SUMMARY", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev2",
        status: "failed",
        error: { code: "claude_failed", message: "boom" },
      },
      pull,
    );
    expect(payload.body).toContain("claude_failed");
    expect(payload.body).toContain("boom");
    expect(payload.body).toContain(reviewIdMarker("rev2"));
    expect(payload.body).not.toContain(NO_FINDINGS_SUMMARY);
    expect(payload.comments).toEqual([]);
  });

  it("inline only for matching repo + path in files + lineStart", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev3",
        status: "completed",
        report: {
          summary: "issues found",
          findings: [
            finding({
              title: "inline me",
              repo: "acme/be",
              filePath: "./src/A.cs",
              lineStart: 10,
              lineEnd: 12,
              suggestedAction: "fix it",
            }),
            finding({
              title: "bare repo",
              repo: "be",
              filePath: "src/B.cs",
              lineStart: 5,
            }),
          ],
        },
      },
      pull,
    );
    expect(payload.comments).toHaveLength(2);
    expect(payload.comments[0]).toMatchObject({
      path: "src/A.cs",
      start_line: 10,
      line: 12,
      side: "RIGHT",
      start_side: "RIGHT",
    });
    expect(payload.comments[0]!.body).toContain("inline me");
    expect(payload.comments[0]!.body).toContain("fix it");
    expect(payload.comments[1]).toMatchObject({
      path: "src/B.cs",
      line: 5,
    });
    expect(payload.comments[1]).not.toHaveProperty("start_line");
  });

  it("path not in PR files stays body-only", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev4b",
        status: "completed",
        report: {
          summary: "missing path",
          findings: [
            finding({
              title: "unknown file",
              repo: "acme/be",
              filePath: "src/NotInPr.cs",
              lineStart: 3,
            }),
          ],
        },
      },
      pull,
    );
    expect(payload.comments).toEqual([]);
    expect(payload.body).toContain("unknown file");
  });

  it("cross-repo finding stays body-only", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev4",
        status: "completed",
        report: {
          summary: "cross",
          findings: [
            finding({
              title: "fe issue",
              repo: "acme/fe",
              filePath: "src/A.cs",
              lineStart: 1,
            }),
          ],
        },
      },
      pull,
    );
    expect(payload.comments).toEqual([]);
    expect(payload.body).toContain("fe issue");
  });

  it("caps inline comments at 20, keeping the most severe findings inline", () => {
    const severities = ["info", "low", "medium", "high", "critical"] as const;
    const findings = Array.from({ length: 25 }, (_, i) =>
      finding({
        title: `f${i}`,
        // Least severe first, so ordering must move severe findings up.
        severity: severities[Math.floor(i / 5)],
        repo: "acme/be",
        filePath: "src/A.cs",
        lineStart: i + 1,
      }),
    );
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev5b",
        status: "completed",
        report: { summary: "many", findings },
      },
      pull,
    );
    expect(payload.comments).toHaveLength(20);
    const lines = payload.comments.map((c) => c.line);
    // critical (21-25), high (16-20), medium (11-15), low (6-10) = 20; info dropped.
    expect(lines).toEqual([
      21, 22, 23, 24, 25, 16, 17, 18, 19, 20, 11, 12, 13, 14, 15, 6, 7, 8, 9, 10,
    ]);
    expect(payload.body).toContain("25 comments: 5 critical, 5 high, 5 medium, 5 low, 5 info.");
    expect(payload.body.match(/over the 20 inline comment cap/g)).toHaveLength(5);
    expect(payload.body).toContain("**[INFO]** f0");
  });

  it("minimal body: marker and counts by severity, no summary or repeated findings", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev6",
        status: "completed",
        report: {
          summary: "A long model summary that should not appear.",
          findings: [
            finding({ title: "m", severity: "medium", filePath: "src/A.cs", lineStart: 1 }),
            finding({ title: "l1", severity: "low", filePath: "src/A.cs", lineStart: 2 }),
            finding({ title: "l2", severity: "low", filePath: "src/B.cs", lineStart: 3 }),
            finding({ title: "i", severity: "info", filePath: "src/B.cs", lineStart: 4 }),
          ],
        },
      },
      pull,
    );
    expect(payload.body).toBe(
      `${reviewIdMarker("rev6")}\n\n[OR] 4 comments: 1 medium, 2 low, 1 info.`,
    );
    expect(payload.comments).toHaveLength(4);
    expect(payload.comments.map((c) => c.body.split("\n")[0])).toEqual([
      "[OR] **MEDIUM** — m",
      "[OR] **LOW** — l1",
      "[OR] **LOW** — l2",
      "[OR] **INFO** — i",
    ]);
  });

  it("minor findings are posted inline with their severity tag", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev7",
        status: "completed",
        report: {
          summary: "s",
          findings: [
            finding({ title: "nit", severity: "low", filePath: "src/A.cs", lineStart: 2 }),
            finding({ title: "note", severity: "info", filePath: "src/B.cs", lineStart: 3 }),
          ],
        },
      },
      pull,
    );
    expect(payload.comments).toHaveLength(2);
    expect(payload.comments[0]!.body).toContain("**LOW**");
    expect(payload.comments[1]!.body).toContain("**INFO**");
    expect(payload.body).toContain("2 comments: 1 low, 1 info.");
    expect(payload.body).not.toContain("Minor notes");
  });

  it("unplaceable findings appear as one concise bullet each", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev8",
        status: "completed",
        report: {
          summary: "s",
          findings: [
            finding({ title: "ok", filePath: "src/A.cs", lineStart: 2 }),
            finding({ title: "fe issue", repo: "acme/fe", filePath: "src/A.cs", lineStart: 1 }),
            finding({ title: "no line", filePath: "src/B.cs", lineStart: null }),
            finding({ title: "missing file", filePath: "src/Gone.cs", lineStart: 4 }),
          ],
        },
      },
      pull,
    );
    expect(payload.comments).toHaveLength(1);
    expect(payload.body).toBe(
      [
        reviewIdMarker("rev8"),
        "",
        "[OR] 4 comments: 4 medium.",
        "",
        "Not posted inline (3):",
        "- **[MEDIUM]** fe issue (acme/fe:`src/A.cs:1`) — cross-repo",
        "- **[MEDIUM]** no line (`src/B.cs`) — no line",
        "- **[MEDIUM]** missing file (`src/Gone.cs:4`) — file not in the PR diff",
      ].join("\n"),
    );
  });

  describe("diff line placement", () => {
    const patchA = [
      "@@ -10,4 +10,5 @@ class A",
      " context 10",
      "-removed",
      "+added 11",
      " context 12",
      " context 13",
      "@@ -40,2 +41,2 @@",
      " context 41",
      "-old",
      "+new 42",
    ].join("\n");
    const withPatch = { ...pull, filePatches: { "src/A.cs": patchA } };

    it("parses RIGHT-side lines per hunk", () => {
      const hunks = parseRightSideHunks(patchA);
      expect(hunks.map((h) => [...h])).toEqual([
        [10, 11, 12, 13],
        [41, 42],
      ]);
    });

    it("moves findings on lines outside the diff to the body", () => {
      const payload = buildGithubReviewPayload(
        {
          reviewId: "rev9",
          status: "completed",
          report: {
            summary: "s",
            findings: [
              finding({ title: "on context", severity: "low", filePath: "src/A.cs", lineStart: 12 }),
              finding({ title: "outside", severity: "high", filePath: "src/A.cs", lineStart: 30 }),
              finding({ title: "second hunk", filePath: "src/A.cs", lineStart: 42 }),
            ],
          },
        },
        withPatch,
      );
      expect(payload.comments.map((c) => c.line)).toEqual([30, 42, 12].filter((l) => l !== 30));
      expect(payload.body).toContain("- **[HIGH]** outside (`src/A.cs:30`) — line not in the PR diff");
    });

    it("drops the multi-line range when the end line is outside the hunk", () => {
      const payload = buildGithubReviewPayload(
        {
          reviewId: "rev10",
          status: "completed",
          report: {
            summary: "s",
            findings: [
              finding({ title: "range", filePath: "src/A.cs", lineStart: 12, lineEnd: 41 }),
              finding({ title: "in hunk", filePath: "src/A.cs", lineStart: 11, lineEnd: 13 }),
            ],
          },
        },
        withPatch,
      );
      expect(payload.comments[0]).toMatchObject({ line: 12 });
      expect(payload.comments[0]).not.toHaveProperty("start_line");
      expect(payload.comments[1]).toMatchObject({ start_line: 11, line: 13 });
    });

    it("does not pre-filter files whose patch is unavailable", () => {
      const payload = buildGithubReviewPayload(
        {
          reviewId: "rev11",
          status: "completed",
          report: {
            summary: "s",
            findings: [finding({ title: "b", filePath: "src/B.cs", lineStart: 999 })],
          },
        },
        withPatch,
      );
      expect(payload.comments).toHaveLength(1);
    });
  });

  it("caps inline comments at 20", () => {
    const findings = Array.from({ length: 25 }, (_, i) =>
      finding({
        title: `f${i}`,
        repo: "acme/be",
        filePath: "src/A.cs",
        lineStart: i + 1,
      }),
    );
    const payload = buildGithubReviewPayload(
      {
        reviewId: "rev5",
        status: "completed",
        report: { summary: "many", findings },
      },
      pull,
    );
    expect(payload.comments).toHaveLength(20);
    expect(payload.body).toContain("Not posted inline (5):");
    expect(payload.body).toContain("over the 20 inline comment cap");
  });
});

describe("OR reviewer prefix", () => {
  it("prefixes inline comments, keeping the severity tag", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "revp1",
        status: "completed",
        report: {
          summary: "s",
          findings: [finding({ title: "title", severity: "medium", filePath: "src/A.cs", lineStart: 3 })],
        },
      },
      pull,
    );
    expect(payload.comments[0]!.body.startsWith("[OR] **MEDIUM** — title")).toBe(true);
  });

  it("prefixes the counts line after the hidden marker, and not the unplaced bullets", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "revp2",
        status: "completed",
        report: {
          summary: "s",
          findings: [
            finding({ title: "ok", filePath: "src/A.cs", lineStart: 3 }),
            finding({ title: "no line", filePath: "src/B.cs", lineStart: null }),
          ],
        },
      },
      pull,
    );
    const lines = payload.body.split("\n");
    expect(lines[0]).toBe(reviewIdMarker("revp2"));
    expect(lines[2]).toBe("[OR] 2 comments: 2 medium.");
    expect(payload.body).toContain("- **[MEDIUM]** no line (" + String.fromCharCode(96) + "src/B.cs" + String.fromCharCode(96) + ") — no line");
    expect(payload.body.match(/\[OR\]/g)).toHaveLength(1);
  });

  it("prefixes failed and clean bodies after the heading", () => {
    const failed = buildGithubReviewPayload(
      { reviewId: "revp3", status: "failed", error: { code: "claude_failed", message: "boom" } },
      pull,
    );
    expect(failed.body.split("\n").slice(0, 2)).toEqual(["## [OR] Code review failed", reviewIdMarker("revp3")]);
    const clean = buildGithubReviewPayload(
      { reviewId: "revp4", status: "completed", report: { summary: "ok", findings: [] } },
      pull,
    );
    expect(clean.body.split("\n").slice(0, 2)).toEqual(["## [OR] Code review complete", reviewIdMarker("revp4")]);
  });

  it("never doubles the prefix", () => {
    expect(withOrPrefix("[OR] 3 comments: 1 medium, 2 low.")).toBe("[OR] 3 comments: 1 medium, 2 low.");
    expect(withOrPrefix("[OR] **LOW** — t")).toBe("[OR] **LOW** — t");
    expect(withOrPrefix("## [OR] Code review failed")).toBe("## [OR] Code review failed");
    expect(withOrPrefix("[OR]")).toBe("[OR]");
    expect(withOrPrefix("[ORX] title")).toBe("[OR] [ORX] title");
    expect(withOrPrefix("3 comments: 1 medium, 2 low.")).toBe("[OR] 3 comments: 1 medium, 2 low.");
  });
});
