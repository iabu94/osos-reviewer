import { describe, it, expect, beforeAll, vi } from "vitest";
import { chmod, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runClaudeReview } from "../src/claude.js";
import { MERGE_OUTPUT_JSON_SCHEMA } from "../src/review-schema.js";

const successNoFindings = fileURLToPath(
  new URL("../fixtures/claude/success-no-findings.json", import.meta.url),
);

describe("runClaudeReview", () => {
  let binDir: string;
  let okCli: string;
  let slowCli: string;
  let argvFile: string;
  let otherDir: string;

  beforeAll(async () => {
    binDir = await mkdtemp(join(tmpdir(), "fake-claude-"));
    argvFile = join(binDir, "argv.txt");
    otherDir = await mkdtemp(join(tmpdir(), "fake-companion-"));
    okCli = join(binDir, "claude-ok");
    slowCli = join(binDir, "claude-slow");

    await writeFile(
      okCli,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\ncat "${successNoFindings}"\n`,
    );
    await writeFile(
      slowCli,
      `#!/bin/sh\nsleep 2\ncat "${successNoFindings}"\n`,
    );
    await chmod(okCli, 0o755);
    await chmod(slowCli, 0o755);
  });

  it("invokes CLI with -p, restricted tools, and prompt on stdin", async () => {
    const result = await runClaudeReview({
      prompt: "review this UNIQUE_PROMPT",
      claudeCliPath: okCli,
      mcpServerCommand: "echo",
      mcpServerArgs: ["mcp"],
      timeoutMs: 5_000,
      cwd: binDir,
      addDirs: [binDir],
    });
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toContain("structured_output");
    const argv = await readFile(argvFile, "utf8");
    expect(argv).toContain("-p");
    expect(argv).toContain("--json-schema");
    expect(argv).toContain("--permission-mode");
    expect(argv).toContain("dontAsk");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--allowedTools");
    expect(argv).toContain("Read");
    expect(argv).toContain("mcp__review__trace_fe_be_integration");
    expect(argv).toContain("--disallowedTools");
    expect(argv).not.toContain("UNIQUE_PROMPT");
    expect(argv).toContain("--add-dir");
  });

  it("passes a custom jsonSchema (merge call) instead of the review schema", async () => {
    await runClaudeReview({
      prompt: "merge",
      claudeCliPath: okCli,
      mcpServerCommand: "echo",
      mcpServerArgs: ["mcp"],
      timeoutMs: 5_000,
      jsonSchema: MERGE_OUTPUT_JSON_SCHEMA,
    });
    const argv = await readFile(argvFile, "utf8");
    expect(argv).toContain("duplicateGroups");
  });

  it("readOnly limits Claude to Read inside the given directories, with no MCP server", async () => {
    await runClaudeReview({
      prompt: "p",
      claudeCliPath: okCli,
      mcpServerCommand: "echo",
      mcpServerArgs: [],
      timeoutMs: 5_000,
      cwd: binDir,
      addDirs: [otherDir],
      model: "sonnet",
      readOnly: true,
    });
    const argv = (await readFile(argvFile, "utf8")).split("\n");
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(after("--model")).toBe("sonnet");
    expect(after("--tools")).toBe("Read");
    expect(after("--setting-sources")).toBe("user");
    expect(after("--allowedTools")).toBe(
      `Read(/${await realpath(binDir)}/**),Read(/${await realpath(otherDir)}/**)`,
    );
    expect(argv).toContain("--strict-mcp-config");
    expect(argv.join("\n")).not.toContain("mcp__review__");
  });

  it("passes neither --model nor --tools by default, but still ignores project settings", async () => {
    await runClaudeReview({
      prompt: "p",
      claudeCliPath: okCli,
      mcpServerCommand: "echo",
      mcpServerArgs: [],
      timeoutMs: 5_000,
    });
    const argv = (await readFile(argvFile, "utf8")).split("\n");
    expect(argv).not.toContain("--model");
    expect(argv).not.toContain("--tools");
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("user");
  });

  it.each(["cwd", "addDirs"])(
    "readOnly reports an unresolvable %s as a spawn failure and removes its temp dir",
    async (which) => {
      const missing = join(binDir, "missing");
      const tmpRoot = await mkdtemp(join(tmpdir(), "fake-tmp-"));
      vi.stubEnv("TMPDIR", tmpRoot);
      try {
        const result = await runClaudeReview({
          prompt: "p",
          claudeCliPath: okCli,
          mcpServerCommand: "echo",
          mcpServerArgs: [],
          timeoutMs: 5_000,
          cwd: which === "cwd" ? missing : binDir,
          addDirs: which === "addDirs" ? [missing] : [],
          readOnly: true,
        });
        expect(result).toMatchObject({ exitCode: 1, timedOut: false });
        expect(result.stderr).toContain(missing);
        expect(await readdir(tmpRoot)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("sets timedOut when CLI exceeds timeout", async () => {
    const result = await runClaudeReview({
      prompt: "review this",
      claudeCliPath: slowCli,
      mcpServerCommand: "echo",
      mcpServerArgs: ["mcp"],
      timeoutMs: 50,
    });
    expect(result.timedOut).toBe(true);
  });
});
