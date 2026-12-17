// A service's logo, drawn in the current text color (D-029). Monochrome is allowed by every
// brand here, keeps the text contrast in both themes, and leaves color to the state roles.
// The Harnesses card's logo tile is the one exception (D-111): its maker's mark takes the
// brand hex on the raised tile when that hex keeps 3:1, else the text colour.
import { harnessName, isHarnessId } from "@harnessd/shared";
import { TerminalIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "../lib/cn.ts";
import {
  harnessService,
  logoFill,
  SERVICES,
  type ServiceId,
  TILE_LUMINANCE,
} from "../lib/services.ts";

interface ServiceLogoProps extends Omit<React.ComponentProps<"svg">, "children"> {
  service: ServiceId;
  /**
   * Give the logo its own accessible name. Leave it off when a text label sits next to the
   * logo, so a screen reader does not say the name twice.
   */
  named?: boolean;
}

export function ServiceLogo({ service, named = false, className, ...props }: ServiceLogoProps) {
  const s = SERVICES[service];
  return (
    <svg
      aria-hidden={named ? undefined : true}
      aria-label={named ? s.name : undefined}
      className={cn("size-4 shrink-0", className)}
      data-service={service}
      fill="currentColor"
      focusable="false"
      role={named ? "img" : undefined}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path d={s.path} />
    </svg>
  );
}

/**
 * A Harnesses card's logo tile (MET-1093, D-111): a 40 px neutral raised tile with the
 * maker's 24 px mark. The mark uses its Simple Icons hex when it has 3:1 against the tile
 * in the theme, else --fg. A harness with no maker icon (Grok Build) shows a terminal glyph.
 */
export function HarnessLogoTile({ harness, className }: { harness: string; className?: string }) {
  const serviceId = harnessService(harness);
  const service = serviceId === undefined ? undefined : SERVICES[serviceId];
  const style = service
    ? ({
        "--logo-light":
          logoFill(service.hex, TILE_LUMINANCE.light) === "brand" ? `#${service.hex}` : "var(--fg)",
        "--logo-dark":
          logoFill(service.hex, TILE_LUMINANCE.dark) === "brand" ? `#${service.hex}` : "var(--fg)",
      } as React.CSSProperties)
    : undefined;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--raised)]",
        className,
      )}
      data-slot="logo-tile"
    >
      {service ? (
        <svg
          aria-hidden="true"
          className="size-6 fill-[var(--logo-light)] dark:fill-[var(--logo-dark)]"
          focusable="false"
          style={style}
          viewBox="0 0 24 24"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path d={service.path} />
        </svg>
      ) : (
        <TerminalIcon className="size-6 text-[var(--fg-2)]" />
      )}
    </span>
  );
}

/** The harness's display name ("Claude Code"); an id harnessd does not know shows as is. */
export function harnessLabel(harness: string): string {
  return isHarnessId(harness) ? harnessName(harness) : harness;
}

/** A harness's full name with its maker's logo in front, when harnessd has one (D-029). */
export function HarnessName({ harness, className }: { harness: string; className?: string }) {
  const service = harnessService(harness);
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      {/* A harness with no logo keeps an empty slot, so every name in a list starts at one edge. */}
      {service ? (
        <ServiceLogo className="size-3.5" service={service} />
      ) : (
        <span aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      <span className="truncate">{harnessLabel(harness)}</span>
    </span>
  );
}
