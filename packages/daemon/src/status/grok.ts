// Grok Build facts shared by the status engine and the setup routes (MET-1089).
// Grok Build 1.0.112 has no `status` subcommand; `grok models` reports sign-in without
// spending tokens, and `grok login` defaults to a device-code prompt on stderr/stdout.

/** The oldest Grok Build CLI harnessd is tested with. Below it, harness.grok.version warns. */
export const GROK_MIN_VERSION = "1.0.112";

/** The official installer. The npm package is the official @xai-official/grok package. */
export const GROK_INSTALL = "curl -fsSL https://x.ai/cli/install.sh | bash";

/** The npm package Settings installs; updates run the CLI's own `grok update`. */
export const GROK_NPM_PACKAGE = "@xai-official/grok";

/** argv that reports sign-in without spending tokens. */
export const GROK_STATUS_ARGS = ["models"] as const;
export const GROK_UPDATE_ARGS = ["update"] as const;
export const GROK_LOGIN_ARGS = ["login"] as const;

/** What `grok models` says about sign-in, unchanged by the account or key behind it. */
export function parseGrokAuth(
  stdout: string,
  code: number,
): { state: "ok" | "fail" | "warn"; detail: string; fix?: string } {
  if (code !== 0) {
    return { state: "warn", detail: "grok could not report sign-in status; update the CLI" };
  }
  if (/You are not authenticated\b/i.test(stdout)) {
    return { state: "fail", detail: "not signed in" };
  }
  if (/You are logged in with\b/i.test(stdout)) {
    // The line names the owner's account or email; never copy it into a detail.
    return { state: "ok", detail: "signed in" };
  }
  if (/You are using XAI_API_KEY\b/i.test(stdout)) {
    return { state: "ok", detail: "signed in with XAI_API_KEY" };
  }
  if (/You are authenticated via deployment key\b/i.test(stdout)) {
    return { state: "ok", detail: "signed in with a deployment key" };
  }
  return {
    state: "warn",
    detail: "could not read the sign-in status",
    fix: "Run: grok models",
  };
}

/**
 * The model ids `grok models` prints under `Available models:` as bullet lines, in order,
 * without repeats. Falls back to the `Default model:` line when no bullets are listed.
 */
export function parseGrokModels(stdout: string): string[] {
  const out = new Set<string>();
  let inList = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^available models:?$/i.test(line)) {
      inList = true;
      continue;
    }
    if (!inList || line === "") continue;
    const bullet = /^[*-]\s+([A-Za-z0-9][A-Za-z0-9._:/-]*)/.exec(line);
    if (bullet?.[1] !== undefined) {
      out.add(bullet[1]);
      continue;
    }
    if (out.size > 0) break;
  }
  if (out.size === 0) {
    const fallback = /^default model:\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)/im.exec(stdout);
    if (fallback?.[1] !== undefined) out.add(fallback[1]);
  }
  return [...out];
}

const URL_RE = /https:\/\/[^\s"'<>`]+/i;
const CODE_RE = /(?<![A-Za-z0-9-])[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})+(?![A-Za-z0-9-])/;

/**
 * The device sign-in URL and code from `grok login` output. Grok prints the URL with a
 * `user_code` query parameter and then the standalone code on its own line. Only an https URL
 * is kept; a code is copied only when it has an uppercase letter.
 */
export function parseGrokLoginPrompt(line: string): { url?: string; code?: string } {
  const out: { url?: string; code?: string } = {};
  const rawUrl = URL_RE.exec(line)?.[0]?.replace(/[.,;:!?)\]}]+$/, "");
  if (rawUrl !== undefined) {
    try {
      const url = new URL(rawUrl);
      if (url.protocol === "https:" && url.hostname !== "") {
        out.url = rawUrl;
        const param = url.searchParams.get("user_code");
        if (param !== null && CODE_RE.test(param)) out.code = param;
      }
    } catch {
      // Not a URL: the line is still checked for a standalone code below.
    }
  }
  const withoutUrls = line.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
  const code = CODE_RE.exec(withoutUrls)?.[0];
  if (code !== undefined && /[A-Z]/.test(code)) out.code = code;
  return out;
}
