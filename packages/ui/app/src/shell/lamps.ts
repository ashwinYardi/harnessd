// The loop lamp's shapes (D-082), shared by the sidebar's loop card and the Project
// switcher so one state keeps one lamp everywhere on the rail: a still shape per state,
// never a pulsing dot. Setup needs the owner, so it lights the cue red (tokens.md), like
// every needs-you lamp.
export const LAMP_SHAPES = {
  running: "rounded-full bg-success",
  paused: "rounded-full border-2 border-warning",
  setup: "rotate-45 rounded-[2px] bg-error",
} as const;
