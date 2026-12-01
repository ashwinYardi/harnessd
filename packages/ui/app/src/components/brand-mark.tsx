// Work lamp, from assets/brand/directions/a-work-lamp.svg (D-080).
const workLampPath =
  "M36 13C36 18.59 32.18 23.29 27 24.62V35H40C41.66 35 43 36.34 43 38C43 39.66 41.66 41 40 41V45.5C40 46.33 39.33 47 38.5 47H34.5C33.67 47 33 46.33 33 45.5V41H15V45.5C15 46.33 14.33 47 13.5 47H9.5C8.67 47 8 46.33 8 45.5V41C6.34 41 5 39.66 5 38C5 36.34 6.34 35 8 35H21V24.62C15.82 23.29 12 18.59 12 13C12 6.37 17.37 1 24 1C30.63 1 36 6.37 36 13Z";

export function BrandMark({ className, tiled = false }: { className?: string; tiled?: boolean }) {
  return (
    <svg
      viewBox="0 0 48 48"
      aria-hidden="true"
      className={className}
      fill={tiled ? "var(--brand-tungsten-ink)" : "currentColor"}
    >
      {tiled && <rect width="48" height="48" rx="11" fill="var(--brand-tungsten)" />}
      <path d={workLampPath} transform={tiled ? "translate(9 9) scale(0.625)" : undefined} />
    </svg>
  );
}

export function BrandLockup() {
  return (
    <span className="inline-flex items-center gap-2 text-brand">
      <BrandMark className="size-4" />
      <span className="font-display font-semibold text-sm tracking-tight">harnessd</span>
    </span>
  );
}
