// Settings → Connections (MET-28): GitHub, Linear, Slack, git, the port and the skill pack,
// each with its doctor checks, the fix for a failure and Check again. Linear and Slack take
// their secret in a write-only field (MET-33). No secret is ever shown. Under a Project
// (MET-410), the page shows the Project's own task source and its connection checks, read
// through its scoped routes (review R1), and its own Linear key card (MET-409); the daemon's
// shared secret fields stay, and one plain line names what remains shared. The Project's
// adopted Linear mapping shows read-only under its Linear card (MET-461).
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
import { useStatus } from "../../hooks/useStatus.ts";
import { type TaskSourceState, useTaskSource } from "../../hooks/useTaskSource.ts";
import { linearLimitText, linearUsageText } from "../../lib/limits.ts";
import { type SecretId, type SecretSpec, type SecretState, secretFor } from "../../lib/secrets.ts";
import { connectionService } from "../../lib/services.ts";
import { connectionCards } from "../../lib/setup.ts";
import { checksFor } from "../../lib/task-source.ts";
import { readProjectStatus, readSecrets } from "../../setupApi.ts";
import { StudioEmptyState, StudioErrorState } from "../common.tsx";
import { LinearMapping } from "./LinearMapping.tsx";
import { ProjectKey } from "./ProjectKey.tsx";
import { CheckLine, StateBadge } from "./parts.tsx";
import { SecretField } from "./SecretField.tsx";
import { TaskSourceCard } from "./TaskSourceCard.tsx";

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

export function Connections({
  project,
  status,
  taskSource,
  linear: linearLimit,
  now = new Date(),
}: {
  project?: string | undefined;
  status: Status;
  taskSource?: TaskSourceState | undefined;
  /** The loop's Linear limit (MET-424), shown on the Linear card while it holds. */
  linear?: LinearLimitView | undefined;
  now?: Date;
}) {
  const linear = secretFor("linear");
  const limit = <LinearLimit linear={linearLimit} now={now} />;
  // The selected Project's page reads its own scoped routes; it is keyed by the Project, so
  // a switch rebuilds it and no data from the old one shows (MET-410, review R1).
  if (project !== undefined && linear !== undefined) {
    return <ProjectConnections key={project} limit={limit} project={project} spec={linear} />;
  }
  return <GlobalConnections limit={limit} status={status} taskSource={taskSource} />;
}

/** The daemon's page: the workspace checks, the global Linear and Slack keys (MET-33). */
function GlobalConnections({
  status,
  taskSource,
  limit,
}: {
  limit: React.ReactNode;
  status: Status;
  taskSource?: TaskSourceState | undefined;
}) {
  const s = status.status;
  const { secrets, put, retry } = useSecrets();
  const cards =
    s.status === "ready"
      ? connectionCards(checksFor(s.data, taskSource?.source) ?? []).filter(
          (c) => !(c.id === "linear" && taskSource?.source === "markdown"),
        )
      : [];
  const byOrder = useCardOrder(status.loads, () =>
    [...cards].sort((a, b) => Number(a.state === "ok") - Number(b.state === "ok")).map((c) => c.id),
  );
  if (s.status === "loading") {
    return (
      <div className="grid gap-3 sm:grid-cols-2" aria-hidden="true">
        {["a", "b", "c", "d", "e", "f"].map((k) => (
          <Skeleton className="h-36" key={k} shape="card" />
        ))}
      </div>
    );
  }
  if (s.status === "error") {
    return (
      <StudioErrorState onRetry={status.retry} text={`Could not run the checks. ${s.error}`} />
    );
  }
  if (cards.length === 0) {
    return <StudioEmptyState>No connection check has run yet.</StudioEmptyState>;
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {taskSource && (
        <TaskSourceCard
          checks={s.status === "ready" ? s.data.filter((c) => c.id.startsWith("tasks.")) : []}
          taskSource={taskSource}
        />
      )}
      {[...cards]
        .sort((a, b) => byOrder(a.id, b.id))
        .map((card) => {
          const spec = secretFor(card.id);
          const logo = connectionService(card.id);
          return (
            <Card className="shadow-[var(--shadow-1)]" key={card.id}>
              <CardHeader className="pb-1">
                <div className="min-w-0 flex-1">
                  <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                    {logo && <ServiceLogo service={logo} />}
                    {card.title}
                    <StateBadge state={card.state}>{LABEL[card.state]}</StateBadge>
                  </CardTitle>
                  <CardDescription>{card.about}</CardDescription>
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
                {card.id === "linear" && limit}
                {card.checks.length === 0 ? (
                  <p className="py-2 text-muted-foreground text-xs">
                    No check ran for this connection.
                  </p>
                ) : (
                  <ul className="divide-y">
                    {card.checks.map((c) => (
                      <CheckLine check={c} key={c.id} />
                    ))}
                  </ul>
                )}
                {spec && (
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
                )}
              </CardContent>
            </Card>
          );
        })}
    </div>
  );
}

/** The selected Project's page (MET-410, review R1): its task source, its key and its checks. */
function ProjectConnections({
  project,
  spec,
  limit,
}: {
  project: string;
  spec: SecretSpec;
  limit: React.ReactNode;
}) {
  const scoped = useStatus(useCallback(() => readProjectStatus(project), [project]));
  // The hook reads this Project's scoped task-source route (review R1); the owner is keyed
  // by the Project, so a switch rebuilds it and the three states reset.
  const taskSource = useTaskSource(undefined, true);
  const { secrets, put, retry } = useSecrets();
  const [mappingReads, setMappingReads] = useState(0);
  const s = scoped.status;
  const linearChecks = s.status === "ready" ? s.data.filter((c) => c.id.startsWith("linear.")) : [];
  // The card filter stays on the task source (review R1): while the read is loading or
  // failed the source is unknown, so the linear checks pass through unfiltered and the
  // Project's own answer never moves a card.
  const cards =
    s.status === "ready"
      ? connectionCards(checksFor(s.data, taskSource.source) ?? []).filter((c) => c.id !== "linear")
      : [];
  const byOrder = useCardOrder(scoped.loads, () =>
    [...cards].sort((a, b) => Number(a.state === "ok") - Number(b.state === "ok")).map((c) => c.id),
  );
  if (s.status === "loading") {
    return (
      <div className="grid gap-3 sm:grid-cols-2" aria-hidden="true">
        {["a", "b", "c", "d", "e", "f"].map((k) => (
          <Skeleton className="h-36" key={k} shape="card" />
        ))}
      </div>
    );
  }
  if (s.status === "error") {
    return (
      <StudioErrorState onRetry={scoped.retry} text={`Could not run the checks. ${s.error}`} />
    );
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <p className="text-muted-foreground text-xs sm:col-span-2" data-slot="connections-project">
        The GitHub sign-in, the Slack webhook, the port and the skill pack are the daemon’s, shared
        by all Projects.
      </p>
      <TaskSourceCard
        checks={s.status === "ready" ? s.data.filter((c) => c.id.startsWith("tasks.")) : []}
        readOnly
        taskSource={taskSource}
      />
      <Card className="shadow-[var(--shadow-1)]">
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
      {taskSource.source !== "markdown" && (
        // Keyed by the key changes: a saved or removed key rebuilds the card, which reads the
        // mapping again (review R2).
        <LinearMapping key={mappingReads} project={project} />
      )}
      {[...cards]
        .sort((a, b) => byOrder(a.id, b.id))
        .map((card) => {
          // Only the Slack webhook is a daemon-wide secret; the Project's Linear key has its
          // card above, and GitHub takes no secret here.
          const specOf = card.id === "slack" ? secretFor(card.id) : undefined;
          const logo = connectionService(card.id);
          return (
            <Card className="shadow-[var(--shadow-1)]" key={card.id}>
              <CardHeader className="pb-1">
                <div className="min-w-0 flex-1">
                  <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                    {logo && <ServiceLogo service={logo} />}
                    {card.title}
                    <StateBadge state={card.state}>{LABEL[card.state]}</StateBadge>
                  </CardTitle>
                  <CardDescription>{card.about}</CardDescription>
                </div>
                {card.state !== "ok" && (
                  <Button
                    aria-label={`Check ${card.title} again`}
                    disabled={scoped.checking}
                    onClick={() => void scoped.recheck()}
                    size="sm"
                    variant="ghost-muted"
                  >
                    {scoped.checking ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
                    Check again
                  </Button>
                )}
              </CardHeader>
              <CardContent>
                {card.checks.length === 0 ? (
                  <p className="py-2 text-muted-foreground text-xs">
                    No check ran for this connection.
                  </p>
                ) : (
                  <ul className="divide-y">
                    {card.checks.map((c) => (
                      <CheckLine check={c} key={c.id} />
                    ))}
                  </ul>
                )}
                {specOf && (
                  <SecretField
                    onSaved={(state, checks) => {
                      put(state);
                      scoped.replace(specOf.prefix, checks);
                    }}
                    onRetry={retry}
                    spec={specOf}
                    state={
                      secrets === undefined || secrets === "error"
                        ? secrets
                        : (secrets[specOf.id] ?? {
                            id: specOf.id,
                            set: false,
                            source: null,
                            stored: false,
                          })
                    }
                    title={card.title}
                  />
                )}
              </CardContent>
            </Card>
          );
        })}
    </div>
  );
}
