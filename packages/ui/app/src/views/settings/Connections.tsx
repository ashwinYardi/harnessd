// Settings → Connections (MET-28): GitHub, Linear, Slack, git, the port and the skill pack,
// each with its doctor checks, the fix for a failure and Check again. No secret is ever
// shown. The page follows the Settings scope (MET-1037, D-091):
// - Global: the gh sign-in, the global Linear key, the Slack webhook, the port and the skill
//   pack. The keys take their secret in a write-only field (MET-33). No task source.
// - A Project: its task source, read-only (D-093), its own Linear key card (MET-409), its
//   adopted Linear mapping (MET-461) and its repo checks, read through its scoped routes.
// - The legacy repo: the task source the repo layer holds, which it saves as today, and
//   the repo checks.
import type { LinearLimitView } from "@harnessd/shared";
import { RotateCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentStateLamp } from "../../components/agent-avatar.tsx";
import { ServiceLogo } from "../../components/service-logo.tsx";
import { Button } from "../../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import type { Status } from "../../hooks/useStatus.ts";
import type { TaskSourceState } from "../../hooks/useTaskSource.ts";
import { linearLimitText, linearUsageText } from "../../lib/limits.ts";
import { type SecretId, type SecretSpec, type SecretState, secretFor } from "../../lib/secrets.ts";
import { connectionService } from "../../lib/services.ts";
import { type ConnectionCard, connectionCards } from "../../lib/setup.ts";
import { checksFor } from "../../lib/task-source.ts";
import { readSecrets } from "../../setupApi.ts";
import { StudioErrorState } from "../common.tsx";
import { LinearMapping } from "./LinearMapping.tsx";
import { ProjectKey } from "./ProjectKey.tsx";
import { CheckLine, StateBadge } from "./parts.tsx";
import { SecretField } from "./SecretField.tsx";
import { type SettingsScope, scopeChecks } from "./scope.ts";
import { TaskSourceCard } from "./TaskSourceCard.tsx";
import { ValueSource } from "./ValueSource.tsx";

const LABEL = { ok: "OK", warn: "Warning", fail: "Failing", missing: "Not set up" } as const;

/** Set or not, and the source, per secret; "error" when they could not be read. */
function useSecrets() {
  const [secrets, setSecrets] = useState<Partial<Record<SecretId, SecretState>> | "error">();
  const live = useRef(true);
  const load = useCallback(() => {
    setSecrets(undefined);
    readSecrets().then(
      ({ secrets: list }) =>
        live.current && setSecrets(Object.fromEntries(list.map((x) => [x.id, x]))),
      () => live.current && setSecrets("error"),
    );
  }, []);
  useEffect(() => {
    live.current = true;
    load();
    return () => {
      live.current = false;
    };
  }, [load]);
  const put = (state: SecretState) =>
    setSecrets((all) => ({ ...(all === "error" ? {} : all), [state.id]: state }));
  return { secrets, put, retry: load };
}

/**
 * Failing cards first, fixed after each full run of the checks. A save re-runs one card's
 * checks; that card keeps its place, so nothing moves under the cursor.
 */
function useCardOrder(loads: number, ids: () => string[]): (a: string, b: string) => number {
  const order = useRef<{ loads: number; ids: string[] }>({ loads: -1, ids: [] });
  if (order.current.loads !== loads) order.current = { loads, ids: ids() };
  const at = (id: string) => order.current.ids.indexOf(id);
  return (a, b) => at(a) - at(b);
}

/**
 * The Linear limit on the Linear card (MET-424): "Linear limited until 13:30" with the
 * hold's hollow amber lamp, never the cue red, and the request counts when the loop has them.
 */
function LinearLimit({ linear, now }: { linear: LinearLimitView | undefined; now: Date }) {
  const limited = linearLimitText(linear, now);
  if (limited === undefined) return null;
  const usage = linearUsageText(linear);
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
      data-slot="linear-limit"
      role="status"
    >
      <AgentStateLamp className="tabular-nums" state="limited" text={limited} />
      {usage && <span className="text-muted-foreground text-xs tabular-nums">{usage}</span>}
    </div>
  );
}

/** The cards each scope shows: the daemon's in Global, the repo's in a Project or repo. */
const GLOBAL_CARDS: ReadonlySet<ConnectionCard["id"]> = new Set([
  "github",
  "linear",
  "slack",
  "port",
  "skills",
]);
const LOCAL_CARDS: ReadonlySet<ConnectionCard["id"]> = new Set(["github", "linear", "git"]);

/** GitHub splits across scopes: the sign-in is the daemon's, push rights and CI the repo's. */
const ABOUT: Partial<Record<ConnectionCard["id"], { global: string; local: string }>> = {
  github: { global: "The gh CLI and its sign-in", local: "Push rights and required checks" },
  linear: { global: "The global API key", local: "API key, team and workflow states" },
};

/** The config key a card's value comes from, for its value-source label. */
const CARD_FIELD: Partial<Record<ConnectionCard["id"], string>> = { port: "daemon.port" };

const LOADING = (
  <div className="grid gap-3 sm:grid-cols-2" aria-hidden="true">
    {["a", "b", "c", "d", "e", "f"].map((k) => (
      <Skeleton className="h-36" key={k} shape="card" />
    ))}
  </div>
);

export function Connections({
  scope,
  status,
  taskSource,
  linear: linearLimit,
  now = new Date(),
}: {
  /** The Settings scope (MET-1037): its checks are in `status`. */
  scope: SettingsScope;
  /** The scope's checks: the daemon's for Global and the repo, the Project's own for one. */
  status: Status;
  /** The scope's task source: the repo's or the Project's. Global shows none. */
  taskSource?: TaskSourceState | undefined;
  /** The loop's Linear limit (MET-424), shown on the Linear card while it holds. */
  linear?: LinearLimitView | undefined;
  now?: Date;
}) {
  const limit = <LinearLimit linear={linearLimit} now={now} />;
  if (scope.kind === "project") {
    const spec = secretFor("linear");
    if (spec === undefined) return null;
    return (
      <ProjectConnections
        limit={limit}
        project={scope.name}
        scoped={status}
        spec={spec}
        taskSource={taskSource}
      />
    );
  }
  if (scope.kind === "global") return <GlobalConnections limit={limit} status={status} />;
  return <RepoConnections limit={limit} status={status} taskSource={taskSource} />;
}

/** One connection card: its state, its checks, Check again and, in Global, its secret. */
function ConnectionCardView({
  card,
  status,
  local,
  children,
  secret,
}: {
  card: ConnectionCard;
  status: Status;
  /** A Project's or the repo's card: a secret fix points at Global scope. */
  local: boolean;
  children?: React.ReactNode;
  secret?: React.ReactNode;
}) {
  const logo = connectionService(card.id);
  const field = CARD_FIELD[card.id];
  const about = ABOUT[card.id]?.[local ? "local" : "global"] ?? card.about;
  return (
    <Card className="shadow-[var(--shadow-1)]">
      <CardHeader className="pb-1">
        <div className="min-w-0 flex-1">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            {logo && <ServiceLogo service={logo} />}
            {card.title}
            {/* A card with no check in this scope claims no state. */}
            {card.checks.length > 0 && (
              <StateBadge state={card.state}>{LABEL[card.state]}</StateBadge>
            )}
          </CardTitle>
          <CardDescription className="flex flex-wrap items-baseline gap-x-2">
            {about}
            {field && <ValueSource field={field} />}
          </CardDescription>
        </div>
        {card.state !== "ok" && (
          <Button
            aria-label={`Check ${card.title} again`}
            disabled={status.checking}
            onClick={() => void status.recheck()}
            size="sm"
            variant="ghost-muted"
          >
            {status.checking ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
            Check again
          </Button>
        )}
      </CardHeader>
      <CardContent>
        {children}
        {card.checks.length === 0 ? (
          <p className="py-2 text-muted-foreground text-xs">
            {local || card.id !== "linear"
              ? "No check ran for this connection."
              : "Each Project checks its own key, team and states in its scope."}
          </p>
        ) : (
          <ul className="divide-y">
            {card.checks.map((c) => (
              <CheckLine check={c} inlineSecret={!local} key={c.id} />
            ))}
          </ul>
        )}
        {secret}
      </CardContent>
    </Card>
  );
}

/** Failing cards first: the order is fixed after each full run of the checks. */
function useSortedCards(status: Status, cards: ConnectionCard[]): ConnectionCard[] {
  const byOrder = useCardOrder(status.loads, () =>
    [...cards].sort((a, b) => Number(a.state === "ok") - Number(b.state === "ok")).map((c) => c.id),
  );
  return [...cards].sort((a, b) => byOrder(a.id, b.id));
}

/**
 * Global scope: the daemon's own connections, read only through global routes (the status
 * engine and the secret routes), so it never needs a Project. The global Linear and Slack
 * keys take their secret here (MET-33).
 */
function GlobalConnections({ status, limit }: { limit: React.ReactNode; status: Status }) {
  const s = status.status;
  const { secrets, put, retry } = useSecrets();
  const cards =
    s.status === "ready"
      ? connectionCards(scopeChecks({ kind: "global" }, s.data)).filter((c) =>
          GLOBAL_CARDS.has(c.id),
        )
      : [];
  const sorted = useSortedCards(status, cards);
  if (s.status === "loading") return LOADING;
  if (s.status === "error") {
    return (
      <StudioErrorState onRetry={status.retry} text={`Could not run the checks. ${s.error}`} />
    );
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {sorted.map((card) => {
        const spec = secretFor(card.id);
        return (
          <ConnectionCardView
            card={card}
            key={card.id}
            local={false}
            secret={
              spec && (
                <SecretField
                  onSaved={(state, checks) => {
                    put(state);
                    status.replace(spec.prefix, checks);
                  }}
                  onRetry={retry}
                  spec={spec}
                  state={
                    secrets === undefined || secrets === "error"
                      ? secrets
                      : (secrets[spec.id] ?? {
                          id: spec.id,
                          set: false,
                          source: null,
                          stored: false,
                        })
                  }
                  title={card.title}
                />
              )
            }
            status={status}
          >
            {card.id === "linear" && limit}
          </ConnectionCardView>
        );
      })}
    </div>
  );
}

/** The legacy loop's repo scope: the repo's task source, saved as today, and its checks. */
function RepoConnections({
  status,
  taskSource,
  limit,
}: {
  limit: React.ReactNode;
  status: Status;
  taskSource?: TaskSourceState | undefined;
}) {
  const s = status.status;
  const cards =
    s.status === "ready"
      ? connectionCards(
          scopeChecks({ kind: "repo", name: "" }, checksFor(s.data, taskSource?.source) ?? []),
        ).filter(
          (c) => LOCAL_CARDS.has(c.id) && !(c.id === "linear" && taskSource?.source === "markdown"),
        )
      : [];
  const sorted = useSortedCards(status, cards);
  if (s.status === "loading") return LOADING;
  if (s.status === "error") {
    return (
      <StudioErrorState onRetry={status.retry} text={`Could not run the checks. ${s.error}`} />
    );
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <SharedNote legacy />
      {taskSource && (
        <TaskSourceCard
          checks={s.status === "ready" ? s.data.filter((c) => c.id.startsWith("tasks.")) : []}
          taskSource={taskSource}
        />
      )}
      {sorted.map((card) => (
        <ConnectionCardView card={card} key={card.id} local status={status}>
          {card.id === "linear" && limit}
        </ConnectionCardView>
      ))}
    </div>
  );
}

/** One plain line: the daemon's own connections live in Global scope. */
function SharedNote({ legacy = false }: { legacy?: boolean }) {
  // The legacy loop has no Projects, so its line names only the Global scope.
  return legacy ? (
    <p className="text-muted-foreground text-xs sm:col-span-2" data-slot="connections-global">
      The GitHub sign-in, the Linear key, the Slack webhook, the port and the skill pack are in
      Global scope. Pick Global in Scope to change them.
    </p>
  ) : (
    <p className="text-muted-foreground text-xs sm:col-span-2" data-slot="connections-project">
      The GitHub sign-in, the global Linear key, the Slack webhook, the port and the skill pack are
      shared by all Projects. Pick Global in Scope to change them.
    </p>
  );
}

/**
 * A Project's scope (MET-410, review R1): its task source, its key, its mapping and its
 * repo checks, all from its scoped routes. Settings keys it by the Project.
 */
function ProjectConnections({
  project,
  spec,
  limit,
  scoped,
  taskSource,
}: {
  project: string;
  spec: SecretSpec;
  limit: React.ReactNode;
  scoped: Status;
  taskSource?: TaskSourceState | undefined;
}) {
  const [mappingReads, setMappingReads] = useState(0);
  const s = scoped.status;
  const linearChecks = s.status === "ready" ? s.data.filter((c) => c.id.startsWith("linear.")) : [];
  // The card filter stays on the task source (review R1): while the read is loading or
  // failed the source is unknown, so the linear checks pass through unfiltered and the
  // Project's own answer never moves a card.
  const cards =
    s.status === "ready"
      ? connectionCards(
          scopeChecks(
            { kind: "project", name: project },
            checksFor(s.data, taskSource?.source) ?? [],
          ),
        ).filter((c) => LOCAL_CARDS.has(c.id) && c.id !== "linear")
      : [];
  const sorted = useSortedCards(scoped, cards);
  if (s.status === "loading") return LOADING;
  if (s.status === "error") {
    return (
      <StudioErrorState onRetry={scoped.retry} text={`Could not run the checks. ${s.error}`} />
    );
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <SharedNote />
      {taskSource && (
        <TaskSourceCard
          checks={s.data.filter((c) => c.id.startsWith("tasks."))}
          readOnly
          taskSource={taskSource}
        />
      )}
      <Card className="shadow-[var(--shadow-1)] sm:col-span-2">
        <CardHeader className="pb-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <ServiceLogo service="linear" />
            Linear for {project}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {limit}
          <ProjectKey
            onSaved={(_state, checks) => {
              scoped.replace("linear.", checks);
              // A saved or removed key changes what the mapping route answers (review R2).
              setMappingReads((n) => n + 1);
            }}
            project={project}
            spec={spec}
            title={`${project} Linear`}
          />
          {linearChecks.length > 0 && (
            <ul className="divide-y">
              {linearChecks.map((c) => (
                <CheckLine check={c} key={c.id} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      {/* The adopted mapping (MET-461): read-only, with Propose again. */}
      {taskSource?.source !== "markdown" && (
        // Keyed by the key changes: a saved or removed key rebuilds the card, which reads the
        // mapping again (review R2).
        <LinearMapping key={mappingReads} project={project} />
      )}
      {sorted.map((card) => (
        <ConnectionCardView card={card} key={card.id} local status={scoped} />
      ))}
    </div>
  );
}
