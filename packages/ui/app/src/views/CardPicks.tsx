// The harness, model and effort pickers of one member (MET-305, MET-344), shared by the Team
// card and the member sheet (MET-396). The menus turn on from the harness capabilities only,
// never from a harness id (MET-265). A pick never opens the detail pane.
import type { HarnessCard, HarnessId } from "@harnessd/shared";
import { HARNESSES } from "@harnessd/shared";
import {
  EffortMenu,
  effortLevels,
  listFor,
  type ModelList,
  ModelMenu,
} from "../components/model-menus.tsx";
import { HarnessName } from "../components/service-logo.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";

/** The id of a card's failed-list line, which its model menu names (aria-describedby). */
export const modelsReasonId = (name: string): string => `models-reason-${name}`;

/** A member's pending pick, until the route's answer replaces it. */
export interface Draft {
  harness: HarnessId;
  model: string;
  /** The effort level, or "" for the harness default. */
  effort: string;
}

export interface CardPickProps {
  agent: { name: string };
  cards: Map<string, HarnessCard>;
  value: Draft;
  models: Record<string, ModelList>;
  onHarness: (harness: HarnessId) => void;
  /** `clearEffort` is true when the saved effort is not one the new model takes. */
  /** Resolves false when the save failed or did not run, so a typed id stays open (MET-1040). */
  onModel: (model: string, clearEffort: boolean) => Promise<boolean>;
  /** Missing: no effort menu. The Team card leaves it out; the member sheet edits effort (D-090). */
  onEffort?: (effort: string) => void;
  readOnlyOnly: boolean;
  teamReady: boolean;
}

/** The sibling menus of one card. A menu click never opens the pane (MET-305). */
export function CardPicks({
  agent,
  cards,
  value,
  models,
  onHarness,
  onModel,
  onEffort,
  readOnlyOnly,
  teamReady,
}: CardPickProps) {
  const harness = value.harness;
  const cap = cards.get(harness)?.capabilities;
  // The menus turn on from the capabilities only, never from a harness id.
  const list = listFor(cap, models[harness]);
  const levels = effortLevels(list, value.model, cap);
  const menu = { "data-agent-menu": agent.name };

  // The model menu keeps room for "Harness default" (8.5rem); with less room beside the
  // harness it wraps to its own row instead of cutting the label (MET-330).
  return (
    <div className="flex min-w-0 flex-wrap items-start gap-2">
      <Select
        disabled={!teamReady}
        onValueChange={(v) => {
          // A model id belongs to one harness: the pick resets it to the new default.
          onHarness(String(v) as HarnessId);
        }}
        value={harness}
      >
        <SelectTrigger
          aria-label={`Harness of ${agent.name}`}
          className="w-auto min-w-0! shrink-0 text-xs"
          size="sm"
        >
          {/* The full name never truncates (MET-330): the harness column sizes to it. */}
          <SelectValue>
            {(v: string) => <HarnessName className="[&>span]:overflow-visible" harness={v} />}
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="w-max max-w-[calc(100vw-2rem)] min-w-(--anchor-width)" {...menu}>
          {HARNESSES.map((id) => {
            const cardCap = cards.get(id)?.capabilities;
            // A harness is pickable only when its card says what it can do (MET-305); a
            // coordinator runs read-only, so it sees only the readOnly ones (D-059).
            if (readOnlyOnly && cardCap?.readOnly !== true) return null;
            const enabled = cardCap !== undefined;
            return (
              <SelectItem disabled={!enabled} key={id} value={id}>
                <HarnessName harness={id} />
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <ModelMenu
        describedBy={list?.state === "failed" ? modelsReasonId(agent.name) : undefined}
        disabled={!teamReady}
        harness={harness}
        label={`Model of ${agent.name}`}
        list={list}
        menuProps={menu}
        onModel={(model) =>
          // A saved effort the new model does not take drops to the harness default.
          onModel(
            model,
            value.effort !== "" && !effortLevels(list, model, cap).includes(value.effort),
          )
        }
        value={value.model}
      />
      {onEffort && (
        <EffortMenu
          disabled={!teamReady || list === undefined || list.state === "loading"}
          label={`Effort of ${agent.name}`}
          levels={levels}
          menuProps={menu}
          onEffort={onEffort}
          value={value.effort}
        />
      )}
      {cap === undefined && (
        <span className="sr-only">{`${agent.name}'s harness reports no capabilities; its menus stay off.`}</span>
      )}
    </div>
  );
}
