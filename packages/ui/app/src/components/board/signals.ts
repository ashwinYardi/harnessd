// The board's cross-component signals (MET-311): the detail pane's Move to menu and the
// command palette's New issue entry both act on the board view, which owns the pending-move
// overlay and the New issue dialog. One CustomEvent each carries the call across; the board
// listens and runs it through the same path a drag or a card menu uses.
export const MOVE_ISSUE_EVENT = "harnessd:move-issue";
export const NEW_ISSUE_EVENT = "harnessd:new-issue";

export interface MoveIssueSignal {
  key: string;
  state: string;
  /** null puts the card at the top of the column; a key places it right after it. */
  after?: string | null;
}

export function signalMoveIssue(signal: MoveIssueSignal): void {
  dispatchEvent(new CustomEvent(MOVE_ISSUE_EVENT, { detail: signal }));
}

export function signalNewIssue(): void {
  dispatchEvent(new CustomEvent(NEW_ISSUE_EVENT));
}
