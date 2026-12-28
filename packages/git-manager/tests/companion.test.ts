import { describe, it, expect } from "vitest";
import {
  extractTicketId,
  extractTicketIds,
  isPlaceholderTicketId,
  resolvePrTicketIds,
  resolveCompanionBranch,
  selectCompanions,
  type CompanionPull,
} from "../src/companion.js";

const PATTERN = /[A-Z]+-\d+/;

describe("extractTicketId", () => {
  it("extracts Centroniz-style tickets from branch names", () => {
    expect(extractTicketId("feature/ABC-123-login", /[A-Z]+-\d+/)).toBe(
      "ABC-123",
    );
  });
  it("returns null when no ticket present", () => {
    expect(extractTicketId("feature/login", /[A-Z]+-\d+/)).toBeNull();
  });
  it("normalizes slash forms and lower case", () => {
    expect(extractTicketId("develop/fleet/FM/1759-holidays", PATTERN)).toBe(
      "FM-1759",
    );
    expect(extractTicketId("bugfix/fm-1759", PATTERN)).toBe("FM-1759");
  });
  it("skips placeholder ids and returns the first real one", () => {
    expect(extractTicketId("sync TM-0000 then [FM-1759]", PATTERN)).toBe(
      "FM-1759",
    );
  });
});

describe("extractTicketIds", () => {
  it("returns every unique real ticket in order", () => {
    expect(extractTicketIds("[TM-1077][TM-1082] fix tm-1077", PATTERN)).toEqual([
      "TM-1077",
      "TM-1082",
    ]);
  });

  it("filters placeholder ids", () => {
    // All-zero numbers and 4+ leading zeros before one digit are placeholders.
    for (const id of ["TM-0000", "FM-000", "X-0", "FSC-00001", "AB-00000"]) {
      expect(isPlaceholderTicketId(id)).toBe(true);
    }
    // Zero-padded real tickets with fewer leading zeros are kept.
    for (const id of ["CM-0001", "FSC-555", "FSC-4995", "FM-1759", "AB-0010"]) {
      expect(isPlaceholderTicketId(id)).toBe(false);
    }
    expect(
      extractTicketIds("chore TM-0000 FM-000 FSC-00001 [CM-0001]", PATTERN),
    ).toEqual(["CM-0001"]);
  });

  it("respects a custom ticket pattern", () => {
    expect(extractTicketIds("feature/X-42", /X-\d+/)).toEqual(["X-42"]);
    expect(extractTicketIds("feature/ABC-42", /X-\d+/)).toEqual([]);
  });
});

describe("resolvePrTicketIds", () => {
  it("prefers the title over the head branch", () => {
    expect(
      resolvePrTicketIds({
        title: "Created Date missing [FM-1759]",
        headRef: "develop/fleet/FM/1760-other",
        pattern: PATTERN,
      }),
    ).toEqual(["FM-1759"]);
  });

  it("falls back to the head branch when the title has no real ticket", () => {
    expect(
      resolvePrTicketIds({
        title: "sync TM-0000",
        headRef: "feature/ABC-123",
        pattern: PATTERN,
      }),
    ).toEqual(["ABC-123"]);
    expect(
      resolvePrTicketIds({ headRef: "develop/fleet/FM/1759-x", pattern: PATTERN }),
    ).toEqual(["FM-1759"]);
  });

  it("returns an empty list when neither has a ticket", () => {
    expect(
      resolvePrTicketIds({
        title: "cleanup",
        headRef: "nasik-crm-fe-service-fixes",
        pattern: PATTERN,
      }),
    ).toEqual([]);
  });

  it("keeps CM-0001 as a real ticket from the title", () => {
    expect(
      resolvePrTicketIds({
        title: "[CM-0001] status enum",
        headRef: "nasik-crm-fe-service-fixes",
        pattern: PATTERN,
      }),
    ).toEqual(["CM-0001"]);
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

  it("falls back with no_ticket instead of throwing when ticket is unresolved", () => {
    const r = resolveCompanionBranch({
      branches: ["origin/develop"],
      ticketId: null,
      fallbackBranch: "origin/develop",
    });
    expect(r).toEqual({
      branch: "origin/develop",
      usedFallback: true,
      reason: "no_ticket",
    });
  });

  it("matches ticket branches case-insensitively and in slash form", () => {
    expect(
      resolveCompanionBranch({
        branches: ["origin/develop", "origin/develop/fleet/FM/1759-holidays"],
        ticketIds: ["FM-1759"],
        fallbackBranch: "origin/develop",
      }),
    ).toMatchObject({
      branch: "origin/develop/fleet/FM/1759-holidays",
      reason: "ticket_match",
    });
    expect(
      resolveCompanionBranch({
        branches: ["origin/develop", "origin/feature/fm-1759"],
        ticketIds: ["FM-1759"],
        fallbackBranch: "origin/develop",
      }).branch,
    ).toBe("origin/feature/fm-1759");
  });

  it("matches a branch for any of several ticket ids", () => {
    const r = resolveCompanionBranch({
      branches: ["origin/develop", "origin/feature/TM-1082-ui"],
      ticketIds: ["TM-1077", "TM-1082"],
      fallbackBranch: "origin/develop",
    });
    expect(r).toMatchObject({
      branch: "origin/feature/TM-1082-ui",
      reason: "ticket_match",
    });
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

describe("companion PR matching", () => {
  let nextNumber = 100;
  const pull = (p: Partial<CompanionPull>): CompanionPull => ({
    number: nextNumber++,
    title: "",
    state: "open",
    mergedAt: null,
    updatedAt: "2026-12-20T00:00:00Z",
    headRef: "feature/x",
    baseRef: "develop",
    ...p,
  });
  const branches = [
    "origin/develop",
    "origin/feature/fleet/version/0.14.0",
    "origin/version/0.14.0",
    "origin/fe/fm-1759-open",
    "origin/fe/fm-1759-open-2",
    "origin/fe/fm-1759-branch",
    "origin/release/0.13.0",
  ];
  const base = {
    branches,
    ticketIds: ["FM-1759"],
    ticketPattern: PATTERN,
    primaryBaseRef: "feature/fleet/version/0.14.0",
    defaultBaseBranch: "version/0.14.0",
    fallbackBranch: "origin/version/0.14.0",
  };

  it("uses the head branch of an open companion PR matched by title", () => {
    const r = resolveCompanionBranch({
      ...base,
      pulls: [
        pull({ title: "[FM-1759] holidays list", headRef: "fe/fm-1759-open" }),
      ],
    });
    expect(r).toEqual({
      branch: "origin/fe/fm-1759-open",
      usedFallback: false,
      reason: "companion_pr_open",
    });
  });

  it("matches a companion PR by its head ref when the title has no ticket", () => {
    const r = resolveCompanionBranch({
      ...base,
      ticketIds: ["FM-1759"],
      pulls: [pull({ title: "holidays", headRef: "fe/FM/1759-open" , })],
      branches: [...branches, "origin/fe/FM/1759-open"],
    });
    expect(r.reason).toBe("companion_pr_open");
  });

  it("prefers an open companion PR over an existing ticket branch", () => {
    const r = resolveCompanionBranch({
      ...base,
      pulls: [pull({ title: "FM-1759", headRef: "fe/fm-1759-open" })],
    });
    expect(r.branch).toBe("origin/fe/fm-1759-open");
  });

  it("prefers an existing ticket branch over a merged companion PR base", () => {
    const r = resolveCompanionBranch({
      ...base,
      branches: branches.filter((b) => !b.includes("-open")),
      pulls: [
        pull({
          title: "FM-1759",
          state: "closed",
          mergedAt: "2026-12-21T00:00:00Z",
          headRef: "deleted-head",
          baseRef: "release/0.13.0",
        }),
      ],
    });
    expect(r).toMatchObject({
      branch: "origin/fe/fm-1759-branch",
      reason: "ticket_match",
    });
  });

  it("uses the base branch of a merged companion PR when no ticket branch exists", () => {
    const r = resolveCompanionBranch({
      ...base,
      branches: branches.filter((b) => !b.includes("fm-1759")),
      pulls: [
        pull({
          title: "FM-1759",
          state: "closed",
          mergedAt: "2026-12-21T00:00:00Z",
          headRef: "deleted-head",
          baseRef: "release/0.13.0",
        }),
      ],
    });
    expect(r).toEqual({
      branch: "origin/release/0.13.0",
      usedFallback: false,
      reason: "companion_pr_merged_base",
    });
  });

  it("ignores companion PRs closed without merging", () => {
    const r = resolveCompanionBranch({
      ...base,
      branches: branches.filter((b) => !b.includes("-open")),
      pulls: [
        pull({ title: "FM-1759", state: "closed", headRef: "fe/fm-1759-open" }),
      ],
    });
    expect(r.reason).toBe("ticket_match");
  });

  it("ignores companion PRs for other tickets or placeholders", () => {
    const r = resolveCompanionBranch({
      ...base,
      ticketIds: ["FM-000"],
      pulls: [pull({ title: "FM-0000 sync", headRef: "fe/fm-1759-open" })],
    });
    // FM-000 is a placeholder; a PR carrying it must not be paired.
    expect(r.usedFallback).toBe(true);
  });

  it("breaks ties: open over merged, same base branch, then most recently updated", () => {
    const noTicketBranch = branches.filter(
      (b) => b !== "origin/fe/fm-1759-branch",
    );
    const merged = pull({
      title: "FM-1759",
      state: "closed",
      mergedAt: "2026-12-22T00:00:00Z",
      baseRef: "feature/fleet/version/0.14.0",
      updatedAt: "2026-12-22T00:00:00Z",
    });
    const openOtherBaseOld = pull({
      title: "FM-1759",
      headRef: "fe/fm-1759-open",
      baseRef: "develop",
      updatedAt: "2026-12-10T00:00:00Z",
    });
    const openSameBase = pull({
      title: "FM-1759",
      headRef: "fe/fm-1759-open-2",
      baseRef: "feature/fleet/version/0.14.0",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    expect(
      resolveCompanionBranch({
        ...base,
        branches: noTicketBranch,
        pulls: [merged, openOtherBaseOld, openSameBase],
      }),
    ).toEqual({
      branch: "origin/fe/fm-1759-open-2",
      usedFallback: false,
      reason: "companion_pr_ambiguous",
    });

    const openSameBaseNewer = pull({
      title: "FM-1759",
      headRef: "fe/fm-1759-open",
      baseRef: "feature/fleet/version/0.14.0",
      updatedAt: "2026-12-05T00:00:00Z",
    });
    expect(
      resolveCompanionBranch({
        ...base,
        branches: noTicketBranch,
        pulls: [openSameBase, openSameBaseNewer],
      }).branch,
    ).toBe("origin/fe/fm-1759-open");
  });

  it("skips a companion PR whose branch is missing on origin", () => {
    const r = resolveCompanionBranch({
      ...base,
      branches: branches.filter((b) => !b.includes("-open")),
      pulls: [pull({ title: "FM-1759", headRef: "fe/deleted" })],
    });
    expect(r).toMatchObject({
      branch: "origin/fe/fm-1759-branch",
      reason: "ticket_match",
    });
  });

  it("skips the primary PR itself when the companion repo is the primary repo", () => {
    const r = resolveCompanionBranch({
      ...base,
      branches: branches.filter((b) => !b.includes("-open")),
      excludePullNumber: 5,
      pulls: [pull({ number: 5, title: "FM-1759", headRef: "fe/fm-1759-open" })],
    });
    expect(r.reason).toBe("ticket_match");
  });
});

describe("companion fallback order", () => {
  const branches = [
    "origin/develop",
    "origin/feature/fleet/version/0.14.0",
    "origin/version/0.14.0",
  ];

  it("uses the primary PR's base branch when the companion repo has it", () => {
    const r = resolveCompanionBranch({
      branches,
      ticketIds: ["FM-1759"],
      primaryBaseRef: "feature/fleet/version/0.14.0",
      defaultBaseBranch: "version/0.14.0",
      fallbackBranch: "origin/version/0.14.0",
    });
    expect(r).toEqual({
      branch: "origin/feature/fleet/version/0.14.0",
      usedFallback: true,
      reason: "same_base_branch",
    });
  });

  it("uses the companion default base branch with no_ticket_branch", () => {
    const r = resolveCompanionBranch({
      branches,
      ticketIds: ["FM-1759"],
      primaryBaseRef: "feature/fleet/other",
      defaultBaseBranch: "version/0.14.0",
      fallbackBranch: "origin/develop",
    });
    expect(r).toEqual({
      branch: "origin/version/0.14.0",
      usedFallback: true,
      reason: "no_ticket_branch",
    });
  });

  it("uses COMPANION_FALLBACK_BRANCH with no_ticket when no ticket and no same base", () => {
    const r = resolveCompanionBranch({
      branches: ["origin/develop", "origin/version/0.14.0"],
      ticketIds: [],
      primaryBaseRef: "feature/fleet/other",
      defaultBaseBranch: "missing/base",
      fallbackBranch: "origin/version/0.14.0",
    });
    expect(r).toEqual({
      branch: "origin/version/0.14.0",
      usedFallback: true,
      reason: "no_ticket",
    });
  });

  it("does not use companion PRs when there is no ticket", () => {
    const r = resolveCompanionBranch({
      branches,
      ticketIds: [],
      pulls: [
        {
          number: 1,
          title: "FM-1759",
          state: "open",
          mergedAt: null,
          updatedAt: "2026-12-20T00:00:00Z",
          headRef: "develop",
          baseRef: "develop",
        },
      ],
      primaryBaseRef: "nope",
      fallbackBranch: "origin/develop",
    });
    expect(r.reason).toBe("no_ticket");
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

  it("falls back to the first candidate when there is no ticket", () => {
    expect(
      selectCompanions({
        ticketIds: [],
        fallbackBranch: "origin/develop",
        candidates: [
          { repo: "fe", branches: miss },
          { repo: "app", branches: hit },
        ],
      }).map((c) => [c.repo, c.branch, c.reason]),
    ).toEqual([["fe", "origin/develop", "no_ticket"]]);
  });

  it("picks a repo whose companion PR matched", () => {
    const selected = selectCompanions({
      ticketIds: ["ABC-123"],
      fallbackBranch: "origin/develop",
      candidates: [
        { repo: "fe", branches: miss },
        {
          repo: "app",
          branches: ["origin/develop", "origin/app/branch"],
          pulls: [
            {
              number: 9,
              title: "[ABC-123] app",
              state: "open",
              mergedAt: null,
              updatedAt: "2026-12-20T00:00:00Z",
              headRef: "app/branch",
              baseRef: "develop",
            },
          ],
        },
      ],
    });
    expect(selected.map((c) => [c.repo, c.branch, c.reason])).toEqual([
      ["app", "origin/app/branch", "companion_pr_open"],
    ]);
  });

  it("returns nothing for no candidates", () => {
    expect(selectCompanions({ ...base, candidates: [] })).toEqual([]);
  });
});

describe("heuristic companion PR matching across different Jira keys", () => {
  const pull = (p: Partial<CompanionPull>): CompanionPull => ({
    number: 1,
    title: "",
    state: "open",
    draft: false,
    mergedAt: null,
    updatedAt: "2026-12-26T10:25:00Z",
    headRef: "feature/x",
    baseRef: "fsc/v14/sprint-17",
    ...p,
  });

  it("pairs FE/BE PRs with different Jira keys when branch stem, epic, title, and author align (#7509 -> #16587 over merged #16586)", () => {
    const r = resolveCompanionBranch({
      ticketIds: ["FSC-4439"],
      primaryHeadRef:
        "develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/sales-order-line-items-fe",
      primaryTitle: "feat(Finance): Sales Order Add and Manage Line Items [FSC-4439]",
      primaryAuthor: "ShaimaAlariemi",
      primaryBaseRef: "fsc/v14/sprint-17",
      defaultBaseBranch: "version/0.14.0",
      fallbackBranch: "origin/version/0.14.0",
      branches: [
        "origin/version/0.14.0",
        "origin/fsc/v14/sprint-17",
        "origin/develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/sales-order-line-items",
      ],
      pulls: [
        pull({
          number: 16586,
          title:
            "chore(Database): Order Fulfillment | Sales Order - Migration Update: Add Line Items and Payment Terms Tables [FSC-4435]",
          state: "closed",
          mergedAt: "2026-12-26T09:00:00Z",
          headRef:
            "develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/sales-order-line-items-migration",
          baseRef: "fsc/v14/sprint-17",
          author: "ShaimaAlariemi",
        }),
        pull({
          number: 16587,
          title: "feat(Finance): Sales Order Add and Manage Line Items [FSC-4438]",
          state: "open",
          mergedAt: null,
          headRef:
            "develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/sales-order-line-items",
          baseRef: "fsc/v14/sprint-17",
          author: "ShaimaAlariemi",
        }),
      ],
    });
    expect(r).toEqual({
      branch:
        "origin/develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/sales-order-line-items",
      usedFallback: false,
      reason: "companion_pr_heuristic_open",
    });
  });

  it("includes draft companion PRs across different Jira keys and different base branches (#7507 -> draft #16582)", () => {
    const r = resolveCompanionBranch({
      ticketIds: ["FSC-5100", "FSC-5098", "FSC-5076"],
      primaryHeadRef:
        "develop/edm/sprint-17/tax/ShaimaAlariemi/FSC-2824/tax-list-views-to-feature-fe",
      primaryTitle:
        "fix(EDM): Tax Authority, Tax Setup and Tax Jurisdiction List View - Edit, Favourite and export [FSC-5100] [FSC-5098] [FSC-5076]",
      primaryAuthor: "ShaimaAlariemi",
      primaryBaseRef: "fsc/v14/feature-pre-angular-update",
      defaultBaseBranch: "version/0.14.0",
      fallbackBranch: "origin/version/0.14.0",
      branches: [
        "origin/version/0.14.0",
        "origin/fsc/v14/feature",
        "origin/develop/edm/sprint-17/tax/ShaimaAlariemi/FSC-2824/tax-list-views-to-feature",
      ],
      pulls: [
        pull({
          number: 16582,
          title:
            "fix(EDM): Tax Authority, Tax Setup and Tax Jurisdiction List View - Jurisdictions count and export [FSC-5099] [FSC-5315] [FSC-5326]",
          state: "open",
          draft: true,
          mergedAt: null,
          headRef:
            "develop/edm/sprint-17/tax/ShaimaAlariemi/FSC-2824/tax-list-views-to-feature",
          baseRef: "fsc/v14/feature",
          author: "ShaimaAlariemi",
        }),
      ],
    });
    expect(r).toEqual({
      branch:
        "origin/develop/edm/sprint-17/tax/ShaimaAlariemi/FSC-2824/tax-list-views-to-feature",
      usedFallback: false,
      reason: "companion_pr_heuristic_open",
    });
  });

  it("does not pair unrelated PRs that only share an epic key, author, and base branch", () => {
    const r = resolveCompanionBranch({
      ticketIds: ["FSC-4439"],
      primaryHeadRef:
        "develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/sales-order-line-items-fe",
      primaryTitle: "feat(Finance): Sales Order Add and Manage Line Items [FSC-4439]",
      primaryAuthor: "ShaimaAlariemi",
      primaryBaseRef: "fsc/v14/sprint-17",
      defaultBaseBranch: "version/0.14.0",
      fallbackBranch: "origin/version/0.14.0",
      branches: [
        "origin/version/0.14.0",
        "origin/fsc/v14/sprint-17",
        "origin/develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/delivery-note-printing",
      ],
      pulls: [
        pull({
          number: 16599,
          title: "feat(Finance): Delivery Note PDF Export and Watermark [FSC-4490]",
          state: "open",
          headRef:
            "develop/edm/sprint-17/order-fulfillment/ShaimaAlariemi/FSC-2394/delivery-note-printing",
          baseRef: "fsc/v14/sprint-17",
          author: "ShaimaAlariemi",
        }),
      ],
    });
    expect(r).toEqual({
      branch: "origin/fsc/v14/sprint-17",
      usedFallback: true,
      reason: "same_base_branch",
    });
  });

  it("still prefers exact ticket-key match over heuristic match", () => {
    const r = resolveCompanionBranch({
      ticketIds: ["FSC-4237"],
      primaryHeadRef:
        "develop/edm/sprint-17/FSC-4237/MahmoudAB/SupplierInvoiceExchangeRate",
      primaryTitle: "feat(Finance): Supplier Item Invoice Exchange Rate [FSC-4237]",
      primaryAuthor: "Mahmoud-OSOS",
      primaryBaseRef: "fsc/v14/sprint-17",
      fallbackBranch: "origin/version/0.14.0",
      branches: [
        "origin/fsc/v14/sprint-17",
        "origin/develop/edm/sprint-17/FSC-4237/MahmoudAB/SupplierInvoiceExchangeRate",
      ],
      pulls: [
        pull({
          number: 16590,
          title: "feat(EDM): Supplier Item Invoice Exchange Rate [FSC-4237]",
          state: "open",
          headRef:
            "develop/edm/sprint-17/FSC-4237/MahmoudAB/SupplierInvoiceExchangeRate",
          baseRef: "fsc/v14/sprint-17",
          author: "Mahmoud-OSOS",
        }),
      ],
    });
    expect(r.reason).toBe("companion_pr_open");
    expect(r.usedFallback).toBe(false);
  });
});
