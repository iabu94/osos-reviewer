import { describe, it, expect } from "vitest";
import {
  extractTicketId,
  resolveCompanionBranch,
  selectCompanions,
} from "../src/companion.js";
import { TicketUnresolvedError } from "@osos-reviewer/shared";

describe("extractTicketId", () => {
  it("extracts Centroniz-style tickets from branch names", () => {
    expect(extractTicketId("feature/ABC-123-login", /[A-Z]+-\d+/)).toBe(
      "ABC-123",
    );
  });
  it("returns null when no ticket present", () => {
    expect(extractTicketId("feature/login", /[A-Z]+-\d+/)).toBeNull();
  });
});

describe("resolveCompanionBranch", () => {
  it("selects the branch containing the ticket id", () => {
    const r = resolveCompanionBranch({
      branches: ["origin/develop", "origin/feature/ABC-123-ui"],
      ticketId: "ABC-123",
      fallbackBranch: "origin/develop",
    });
    expect(r).toEqual({
      branch: "origin/feature/ABC-123-ui",
      usedFallback: false,
      reason: "ticket_match",
    });
  });

  it("falls back when no companion branch matches", () => {
    const r = resolveCompanionBranch({
      branches: ["origin/develop", "origin/feature/OTHER-1"],
      ticketId: "ABC-123",
      fallbackBranch: "origin/develop",
    });
    expect(r.usedFallback).toBe(true);
    expect(r.branch).toBe("origin/develop");
    expect(r.reason).toBe("no_ticket_branch");
  });

  it("throws when ticket is unresolved", () => {
    expect(() =>
      resolveCompanionBranch({
        branches: ["origin/develop"],
        ticketId: null,
        fallbackBranch: "origin/develop",
      }),
    ).toThrow(TicketUnresolvedError);
  });

  it("does not treat ABC-123 as a match for ticket ABC-12", () => {
    const r = resolveCompanionBranch({
      branches: [
        "origin/develop",
        "origin/feature/ABC-123-payments",
        "origin/HEAD -> origin/develop",
      ],
      ticketId: "ABC-12",
      fallbackBranch: "origin/develop",
    });
    expect(r.usedFallback).toBe(true);
    expect(r.branch).toBe("origin/develop");
  });
});

describe("selectCompanions", () => {
  const base = { ticketId: "ABC-123", fallbackBranch: "origin/develop" };
  const hit = ["origin/develop", "origin/feature/ABC-123"];
  const miss = ["origin/develop", "origin/feature/ABC-1234"];
  const pick = (fe: string[], app: string[]) =>
    selectCompanions({
      ...base,
      candidates: [
        { repo: "fe", branches: fe },
        { repo: "app", branches: app },
      ],
    }).map((c) => [c.repo, c.branch, c.usedFallback, c.reason]);

  it("picks only the repo with a ticket branch", () => {
    expect(pick(hit, miss)).toEqual([
      ["fe", "origin/feature/ABC-123", false, "ticket_match"],
    ]);
    expect(pick(miss, hit)).toEqual([
      ["app", "origin/feature/ABC-123", false, "ticket_match"],
    ]);
  });

  it("picks every repo with a ticket branch, in candidate order", () => {
    expect(pick(hit, hit).map((c) => c[0])).toEqual(["fe", "app"]);
  });

  it("falls back to the first candidate when none matches", () => {
    expect(pick(miss, miss)).toEqual([
      ["fe", "origin/develop", true, "no_ticket_branch"],
    ]);
  });

  it("returns nothing for no candidates", () => {
    expect(selectCompanions({ ...base, candidates: [] })).toEqual([]);
  });
});
