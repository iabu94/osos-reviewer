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
