import { describe, expect, it } from "vitest";
import { detectBranchSyncPr, isLongLivedBranch } from "../src/branch-sync.js";

describe("isLongLivedBranch", () => {
  it("recognizes known long-lived integration, sprint, QA, and version branches", () => {
    for (const ref of [
      "main",
      "master",
      "develop",
      "version/0.14.0",
      "origin/version/0.14.0",
      "fsc/v14/sprint-17",
      "fsc/v14/feature",
      "fsc/v14/feature-pre-angular-update",
      "fsc/v14/qa",
      "release/0.14.0",
    ]) {
      expect(isLongLivedBranch(ref), ref).toBe(true);
    }
  });

  it("does not classify feature, fix, migration, or merge-task branches as long-lived", () => {
    for (const ref of [
      "develop/edm/sprint-17/FSC-4237/MahmoudAB/SupplierInvoiceExchangeRate",
      "fix/srm-portal/CM-10049/BE/duplicate-registration-validation-v0.14.0",
      "migration/table/reason/master",
      "CM-9953-seed-fields",
      "fsc/v14/merge-pre-update-tax-list-views",
      "SaudAlMaawali/DbMigrator/8",
    ]) {
      expect(isLongLivedBranch(ref), ref).toBe(false);
    }
  });
});

describe("detectBranchSyncPr", () => {
  it("skips long-lived to long-lived promotion PRs (ososerp#16585)", () => {
    expect(
      detectBranchSyncPr({
        headRef: "fsc/v14/feature",
        baseRef: "fsc/v14/qa",
        title: "chore(UI): Shipping FSC feature changes to FSC qa [FSC-00001]",
      }),
    ).toEqual({ isSync: true, reason: "long_lived_branch_to_branch" });
  });

  it("skips explicit branch-sync PRs targeting a long-lived branch (ososerp-web#7508)", () => {
    expect(
      detectBranchSyncPr({
        headRef: "fsc/v14/merge-pre-update-tax-list-views",
        baseRef: "fsc/v14/qa",
        title: "feat(UI): Sync fsc/v14/feature-pre-angular-update with fsc/v14/qa [FSC-0001]",
      }),
    ).toEqual({ isSync: true, reason: "branch_sync_title" });
  });

  it("does not skip cherry-pick PRs (ososerp#16583)", () => {
    expect(
      detectBranchSyncPr({
        headRef: "fix/srm-portal/CM-10049/BE/duplicate-registration-validation-v0.14.0",
        baseRef: "version/0.14.0",
        title:
          "fix(SRM): Cherry pick Scenario-specific duplicate validation and messages for multi-tenant supplier registration [CM-10049]",
      }),
    ).toEqual({ isSync: false });
  });

  it("does not skip normal feature, fix, stacked, or migration PRs", () => {
    const cases = [
      {
        headRef: "develop/edm/sprint-17/FSC-4237/MahmoudAB/SupplierInvoiceExchangeRate",
        baseRef: "fsc/v14/sprint-17",
        title: "feat(EDM): Supplier Item Invoice Exchange Rate [FSC-4237]",
      },
      {
        headRef: "develop/edm/sprint-17/tax/ShaimaAlariemi/FSC-2824/tax-list-views-to-feature",
        baseRef: "fsc/v14/feature",
        title:
          "fix(EDM): Tax Authority, Tax Setup and Tax Jurisdiction List View - Jurisdictions count and export [FSC-5099]",
      },
      {
        headRef: "migration/table/reason/master",
        baseRef: "fsc/v14/sprint-17",
        title: "chore(Finance): Adding Reason Master Table [FSC-3993]",
      },
    ];
    for (const c of cases) {
      expect(detectBranchSyncPr(c), c.title).toEqual({ isSync: false });
    }
  });
});
