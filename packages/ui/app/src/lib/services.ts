// The services harnessd works with, and the logo each one shows (D-029, D-111). Paths and
// hex values come from Simple Icons, CC0-1.0, except the Git logo (CC BY 3.0). Only the
// icons used are imported, so the build carries the paths it needs. Slack and OpenAI are
// copied from simple-icons 15.22.0 into service-paths.ts, with their hex values.
import type { HarnessId } from "@harnessd/shared";
import { siClaude, siCursor, siGit, siGithub, siGoogle, siLinear, siOpencode } from "simple-icons";
import { OPENAI_HEX, OPENAI_PATH, SLACK_HEX, SLACK_PATH } from "./service-paths.ts";

export const SERVICE_IDS = [
  "github",
  "linear",
  "slack",
  "claude",
  "openai",
  "opencode",
  "cursor",
  "google",
  "git",
] as const;
export type ServiceId = (typeof SERVICE_IDS)[number];

export interface Service {
  /** The brand's own name, used as the logo's accessible name. */
  name: string;
  /** One SVG path on a 24 by 24 grid. */
  path: string;
  /** The brand's colour: six hex digits, no leading '#', from Simple Icons. */
  hex: string;
  license: "CC0-1.0" | "CC-BY-3.0";
  /** An attribution the license asks for. */
  credit?: string;
}

export const SERVICES: Record<ServiceId, Service> = {
  github: { name: siGithub.title, path: siGithub.path, hex: siGithub.hex, license: "CC0-1.0" },
  linear: { name: siLinear.title, path: siLinear.path, hex: siLinear.hex, license: "CC0-1.0" },
  slack: { name: "Slack", path: SLACK_PATH, hex: SLACK_HEX, license: "CC0-1.0" },
  claude: { name: siClaude.title, path: siClaude.path, hex: siClaude.hex, license: "CC0-1.0" },
  openai: { name: "OpenAI", path: OPENAI_PATH, hex: OPENAI_HEX, license: "CC0-1.0" },
  opencode: {
    name: siOpencode.title,
    path: siOpencode.path,
    hex: siOpencode.hex,
    license: "CC0-1.0",
  },
  cursor: { name: siCursor.title, path: siCursor.path, hex: siCursor.hex, license: "CC0-1.0" },
  google: { name: siGoogle.title, path: siGoogle.path, hex: siGoogle.hex, license: "CC0-1.0" },
  git: {
    name: siGit.title,
    path: siGit.path,
    hex: siGit.hex,
    license: "CC-BY-3.0",
    credit: "Git logo by Jason Long, CC BY 3.0",
  },
};

/** The relative luminance of --raised in each theme (index.css), the logo tile's fill. */
export const TILE_LUMINANCE: { light: number; dark: number } = { light: 0.955725, dark: 0.014642 };

/** WCAG 2.1 relative luminance of an sRGB hex colour, six digits with no '#'. */
export function hexLuminance(hex: string): number {
  const value = hex.replace(/^#/, "");
  const channel = (offset: number) => {
    const c = Number.parseInt(value.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

/** The WCAG contrast ratio between two relative luminances. */
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** A logo tile uses the brand hex when it has 3:1 against the tile, else the text colour. */
export function logoFill(hex: string, tile: number): "brand" | "fg" {
  return contrast(hexLuminance(hex), tile) >= 3 ? "brand" : "fg";
}

const HARNESS: Partial<Record<HarnessId, ServiceId>> = {
  "claude-code": "claude",
  codex: "openai",
  opencode: "opencode",
  cursor: "cursor",
  antigravity: "google",
};

/** The logo of the company that makes a harness CLI, if harnessd has one. */
export function harnessService(harness: string): ServiceId | undefined {
  return HARNESS[harness as HarnessId];
}

const CONNECTION: Record<string, ServiceId> = {
  github: "github",
  linear: "linear",
  slack: "slack",
  git: "git",
};

/** The logo of a Settings → Connections card. Port and skills are harnessd's own; no logo. */
export function connectionService(id: string): ServiceId | undefined {
  return CONNECTION[id];
}
