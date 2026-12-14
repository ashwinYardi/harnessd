// The demo server's chat admission (MET-1055, D-101): what a message does when it arrives.
// It matches the daemon: a message during a turn is accepted, never refused. The running
// thread's live session takes it now (steered); a message for another thread waits for the
// turn to end (queued), since the demo plays one scripted reply at a time.

/** The demo's running turn, or none. */
export interface DemoRunning {
  threadId: string;
  turnId: string;
}

export type DemoAdmission =
  | { kind: "start"; turnId: string }
  | { kind: "steered"; turnId: string }
  | { kind: "queued"; turnId: string };

/** Decides one message. `newTurnId` names the turn a start or a queued message gets. */
export function admitDemoMessage(
  running: DemoRunning | undefined,
  threadId: string,
  newTurnId: string,
): DemoAdmission {
  if (running === undefined) return { kind: "start", turnId: newTurnId };
  if (running.threadId === threadId) return { kind: "steered", turnId: running.turnId };
  return { kind: "queued", turnId: newTurnId };
}
