export {
  extractTicketId,
  extractTicketIds,
  isPlaceholderTicketId,
  resolvePrTicketIds,
  resolveCompanionBranch,
  selectCompanions,
} from "./companion.js";
export type { CompanionPull, CompanionResolution } from "./companion.js";
export { createWorktree, fetchOrigin, removeWorktree } from "./worktree.js";
export { focusedDiff, listChangedFiles } from "./diff.js";
export { findStackParent, resolveStackedDiffBase } from "./stacked.js";
export type { OpenPull, StackParent, StackedDiffBase } from "./stacked.js";
export type { DiffRangeOpts } from "./diff.js";
