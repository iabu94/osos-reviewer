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

  it("recognizes suffixed sprint branches and module/version integration branches", () => {
    for (const ref of [
      "fsc/v14/sprint-16-pre-angular-update",
      "feature/finance/FSC-013/BE/sprint-12",
      "feature/cms-sms/CM-014/FE/sprint-36",
      "feature/platform/version/0.14.0",
      "feature/pmo-dms/version/0.14.0",
      "feature/hcm/hr-talent-version-14",
      "origin/feature/hcm/hr-talent-version-14",
    ]) {
      expect(isLongLivedBranch(ref), ref).toBe(true);
    }
  });

  it("does not classify individual ticket or feature branches as long-lived", () => {
    for (const ref of [
      "develop/PMO-DMS/janinduosos/OOTB-19166",
      "CM-9953",
      "crm-selector-prefix-cm-0001",
      "feature/OBPP-12345-fix-bug",
      "develop/sprint-17/FSC-5328/mimiOSOS/pull",
      "feature/version-bump-fix",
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

  describe("newly missed branch-sync PRs", () => {
    it.each([
      {
        pr: "ososerp#16596",
        headRef: "feature/finance/FSC-013/BE/sprint-12",
        baseRef: "fsc/v14/feature",
        title: "feat(Finance): Update FSC feature 14 with FSC feature 13 [FSC-0000]",
      },
      {
        pr: "ososerp#16604",
        headRef: "version/0.14.0",
        baseRef: "feature/hcm/hr-talent-version-14",
        title: "feat(LND): Update hcm feature branch from v14 [TM-0000]",
      },
      {
        pr: "ososerp#16611",
        headRef: "user/sprint-43/gayasosos/hr-talent-version-14-conflict",
        baseRef: "feature/hcm/hr-talent-version-14",
        title: "feat(HumanResource): Update feature branch [HRMS-20053]",
      },
      {
        pr: "ososerp-web#7520",
        headRef: "fsc/v14/sprint-16-pre-angular-update",
        baseRef: "fsc/v14/sprint-16",
        title: "feat(UI): Update FSC sprint 16 with FSC 16 pre update [FSC-0000]",
      },
      {
        pr: "ososerp-web#7526",
        headRef: "develop/sprint-17/FSC-5328/mimiOSOS/pull",
        baseRef: "fsc/v14/qa",
        title: "feat(UI): Update FSC Feature 14 QA with FSC feature 14 [FSC-00001]",
      },
    ])("skips $pr", (c) => {
      expect(detectBranchSyncPr(c).isSync, c.pr).toBe(true);
    });

    it("detects sync titles even when the head branch is not long-lived", () => {
      const cases = [
        { headRef: "sync/hcm-from-v14", baseRef: "feature/hcm/hr-talent-version-14", title: "feat(LND): Update hcm feature branch from v14 [TM-0000]" },
        { headRef: "chore/update-hcm", baseRef: "feature/hcm/hr-talent-version-14", title: "feat(HumanResource): Update feature branch [HRMS-20053]" },
        { headRef: "chore/x", baseRef: "version/0.14.0", title: "chore: Update backend from version/0.13.0" },
        { headRef: "chore/x", baseRef: "fsc/v14/sprint-17", title: "chore(FSC): Update sprint branch" },
        { headRef: "chore/x", baseRef: "fsc/v14/qa", title: "chore(FSC): Update qa branch from feature" },
        { headRef: "chore/x", baseRef: "feature/platform/version/0.14.0", title: "chore: Update platform feature branch with version/0.14.0" },
      ];
      for (const c of cases) {
        expect(detectBranchSyncPr(c), c.title).toEqual({ isSync: true, reason: "branch_sync_title" });
      }
    });
  });

  describe("normal PRs are not treated as branch sync", () => {
    it.each([
      { headRef: "develop/PMO-DMS/janinduosos/OOTB-19166", baseRef: "version/0.14.0", title: "feat(PMO): Seed PMO report datasets [OOTB-19166]" },
      { headRef: "CM-9953", baseRef: "version/0.14.0", title: "feat(SMS): Update tender audit field names [CM-9953]" },
      { headRef: "crm-selector-prefix-cm-0001", baseRef: "version/0.14.0", title: "feat(CRM): Add selector prefix [CM-0001]" },
      { headRef: "feature/OBPP-12345-fix-bug", baseRef: "version/0.14.0", title: "fix(OBPP): Fix bug [OBPP-12345]" },
      { headRef: "feature/sms/CM-9953-audit", baseRef: "version/0.14.0", title: "feat(UI): Update user profile form" },
      { headRef: "feature/ui/profile", baseRef: "fsc/v14/sprint-17", title: "feat(UI): Update user profile form with new avatar upload" },
      { headRef: "feature/sms/negotiation", baseRef: "version/0.14.0", title: "feat(SMS): Update negotiation round lock with audit logging" },
      { headRef: "feature/x", baseRef: "version/0.14.0", title: "feat: Update sprint planning notes" },
      { headRef: "develop/sprint-17/FSC-5328/mimiOSOS/pull", baseRef: "fsc/v14/sprint-17", title: "feat(FSC): Add tax authority drawer [FSC-5328]" },
    ])("$title ($headRef -> $baseRef)", (c) => {
      expect(detectBranchSyncPr(c)).toEqual({ isSync: false });
    });

    it("still does not skip a cherry-pick whose title mentions updating a feature branch", () => {
      expect(
        detectBranchSyncPr({
          headRef: "cherry/x",
          baseRef: "feature/hcm/hr-talent-version-14",
          title: "fix(HCM): Cherry-pick update feature branch fix [HRMS-1]",
        }),
      ).toEqual({ isSync: false });
    });
  });
});
