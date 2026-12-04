import {
  definePluginApp,
  experimental_useAppPanel,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useBbContext,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type { DecisionsSetupStatus } from "./vendor/bb-plugin-provider-hub-client/contract";
import { BorderBeam } from "border-beam";
import {
  type CSSProperties,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type FusionDefaults,
  type FusionPattern,
  type FusionProgressMode,
  type FusionProgressModel,
  type FusionRun,
  type FusionThreadState,
  type LegacyWorkerTierIds,
  type ProgressStepState,
  type WorkerHarnessSelection,
  type WorkerRole,
  cascadeFlowPath,
  critiqueReviewers,
  defaultThreadState,
  effectiveDecisionTierId,
  fusionProgressModel,
  fusionProgressPreviewModel,
  fusionStageElapsedSeconds,
  requiredWorkerRolesByPattern,
  routableFusionPatterns,
} from "./lib/fusion";
import type { rpcContract } from "./server";
import "./progress.css";

const patterns: { id: FusionPattern; title: string; description: string }[] = [
  { id: "single", title: "Single", description: "One model answers." },
  { id: "cascade", title: "Cascade", description: "Draft, judge, then repair if needed." },
  {
    id: "critique",
    title: "Critique",
    description: "Parallel reviewers are asked for read-only feedback before revision.",
  },
];
const roleLabels: Record<WorkerRole, string> = {
  single: "Single answer",
  cascadeDraft: "Cascade draft",
  cascadeRepair: "Cascade repair",
  critiquePrimary: "Critique draft",
  critiqueCritic: "Critique reviewers",
};
const workerRolesByPattern: Record<FusionPattern, readonly WorkerRole[]> = {
  single: requiredWorkerRolesByPattern.single,
  cascade: requiredWorkerRolesByPattern.cascade,
  critique: requiredWorkerRolesByPattern.critique,
};

function hubDefaultDecisionTierId(status: DecisionsSetupStatus) {
  return effectiveDecisionTierId(
    null,
    status.defaultedIds,
    new Set(status.tiers.map((tier) => tier.id))
  );
}

function providerDisplayName(providerId: string) {
  const knownNames: Record<string, string> = {
    anthropic: "Anthropic",
    "claude-code": "Claude Code (Anthropic)",
    codex: "Codex (OpenAI)",
    "github-copilot": "GitHub Copilot",
    "grok-build": "Grok Build",
    openai: "OpenAI",
    pi: "Pi",
  };
  return knownNames[providerId.toLowerCase()] ?? providerId;
}

function workerProviderMix(
  workerHarnesses: FusionThreadState["workerHarnesses"],
  roles: readonly WorkerRole[]
) {
  const providers = [
    ...new Set(
      roles.flatMap((role) => {
        const selection = workerHarnesses[role];
        return selection === null ? [] : [providerDisplayName(selection.providerId)];
      })
    ),
  ];
  return providers.length === 0 ? "No worker providers selected" : providers.join(" + ");
}
const workerRoleDescriptions: Record<WorkerRole, string> = {
  single: "A hidden BB thread writes the one draft returned to your visible agent.",
  cascadeDraft: "A hidden BB thread writes the first draft for the Decisions judge.",
  cascadeRepair: "A hidden BB thread repairs the draft when Decisions asks for another pass.",
  critiquePrimary: "A hidden BB thread writes the draft that reviewers inspect.",
  critiqueCritic:
    "Hidden BB threads return independent read-only feedback; the visible agent writes the answer.",
};

function routingAvailability(selected: FusionThreadState, status: DecisionsSetupStatus | null) {
  if (!selected.automaticRouting) return null;
  if (status === null)
    return { message: "Checking worker assignments and Decisions availability.", alert: false };
  const liveTierIds = new Set(status.tiers.map((tier) => tier.id));
  const routeDecisionTierId = effectiveDecisionTierId(
    selected.routeDecisionTierId,
    status.defaultedIds,
    liveTierIds
  );
  const cascadeJudgeTierId = effectiveDecisionTierId(
    selected.cascadeJudgeTierId,
    status.defaultedIds,
    liveTierIds
  );
  const availablePatterns = routableFusionPatterns(
    selected.workerHarnesses,
    cascadeJudgeTierId,
    liveTierIds
  );
  if (availablePatterns.length === 0) {
    return {
      message: "Assign BB worker providers and models for at least one pattern before routing.",
      alert: true,
    };
  }
  const patternNames = availablePatterns
    .map((pattern) => patterns.find((item) => item.id === pattern)?.title ?? pattern)
    .join(", ");
  if (availablePatterns.length === 1) {
    return {
      message: `Only ${patternNames} is ready, so Fusion selects it directly without calling Decisions.`,
      alert: false,
    };
  }
  if (!status.installed) {
    return {
      message: "Provider Hub is unavailable, so it cannot choose among multiple ready patterns.",
      alert: true,
    };
  }
  if (status.error !== null) {
    return { message: "Provider Hub profiles could not be loaded for routing.", alert: true };
  }
  if (status.endpoint.detected !== true) {
    return {
      message: "Provider Hub's Decisions endpoint must be detected before it can choose a pattern.",
      alert: true,
    };
  }
  if (routeDecisionTierId === null) {
    return {
      message: `Provider Hub has no live default Decisions profile. Choose one to select among ${patternNames}.`,
      alert: true,
    };
  }
  if (!liveTierIds.has(routeDecisionTierId)) {
    return {
      message: `The saved route profile ${routeDecisionTierId} is unavailable. Choose a live Decisions profile.`,
      alert: true,
    };
  }
  return {
    message: `Provider Hub Decisions can choose among ${patternNames}; each has its required BB workers configured.`,
    alert: false,
  };
}

type FusionRpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type FusionErrorState = Record<string, string>;
type FusionErrorSource = "refresh" | "mutation";
type FusionThreadErrors = Record<FusionErrorSource, FusionErrorState>;

export function updateThreadError(
  current: FusionThreadErrors,
  source: FusionErrorSource,
  threadId: string,
  message: string | null
): FusionThreadErrors {
  const errors = { ...current[source] };
  if (message === null) delete errors[threadId];
  else errors[threadId] = message;
  return { ...current, [source]: errors };
}

export function getThreadError(errors: FusionThreadErrors, threadId: string): string | null {
  return errors.mutation[threadId] ?? errors.refresh[threadId] ?? null;
}

export function isCurrentMutation(
  requestThreadId: string,
  activeThreadId: string | null,
  requestVersion: number,
  currentVersion: number
): boolean {
  return requestThreadId === activeThreadId && requestVersion === currentVersion;
}

async function readThreadView(
  rpc: FusionRpc,
  threadId: string,
  withDecisions: boolean
): Promise<{
  state: FusionThreadState;
  decisions: DecisionsSetupStatus | null;
  suggestedHarness: WorkerHarnessSelection | null;
  legacyWorkerTierIds: LegacyWorkerTierIds | null;
}> {
  const [state, setup] = await Promise.all([
    rpc.call("fusion_state_get", { threadId }),
    withDecisions ? rpc.call("fusion_decisions_get", { threadId }) : Promise.resolve(null),
  ]);
  return {
    state,
    decisions: setup?.decisions ?? null,
    suggestedHarness: setup?.suggestedHarness ?? null,
    legacyWorkerTierIds: setup?.legacyWorkerTierIds ?? null,
  };
}

function clearThreadError(
  setErrors: Dispatch<SetStateAction<FusionThreadErrors>>,
  source: FusionErrorSource,
  threadId: string
) {
  setErrors((current) => updateThreadError(current, source, threadId, null));
}

function storeThreadError(
  setErrors: Dispatch<SetStateAction<FusionThreadErrors>>,
  source: FusionErrorSource,
  threadId: string,
  cause: unknown
) {
  setErrors((current) =>
    updateThreadError(
      current,
      source,
      threadId,
      cause instanceof Error ? cause.message : String(cause)
    )
  );
}

function useThreadState(threadId: string | null, withDecisions = true) {
  const rpc = useRpc<typeof rpcContract>();
  const requestSequence = useRef(0);
  const mutationSequence = useRef(0);
  const activeThreadId = useRef(threadId);
  const [view, setView] = useState<{
    threadId: string | null;
    state: FusionThreadState | null;
    decisions: DecisionsSetupStatus | null;
    suggestedHarness: WorkerHarnessSelection | null;
    legacyWorkerTierIds: LegacyWorkerTierIds | null;
  }>({
    threadId: null,
    state: null,
    decisions: null,
    suggestedHarness: null,
    legacyWorkerTierIds: null,
  });
  const [errors, setErrors] = useState<FusionThreadErrors>({ refresh: {}, mutation: {} });
  const [pendingByThread, setPendingByThread] = useState<Record<string, number>>({});
  const state = view.threadId === threadId ? view.state : null;
  const decisions = view.threadId === threadId ? view.decisions : null;
  const suggestedHarness = view.threadId === threadId ? view.suggestedHarness : null;
  const legacyWorkerTierIds = view.threadId === threadId ? view.legacyWorkerTierIds : null;
  const error = threadId === null ? null : getThreadError(errors, threadId);
  const pending = threadId === null ? false : (pendingByThread[threadId] ?? 0) > 0;

  const nextVersion = useCallback(() => {
    requestSequence.current += 1;
    return requestSequence.current;
  }, []);

  const refresh = useCallback(async () => {
    if (threadId === null) return;
    const targetThreadId = threadId;
    const version = nextVersion();
    try {
      const nextView = await readThreadView(rpc, targetThreadId, withDecisions);
      if (requestSequence.current === version) {
        setView({ threadId: targetThreadId, ...nextView });
        clearThreadError(setErrors, "refresh", targetThreadId);
      }
    } catch (cause) {
      if (requestSequence.current === version)
        storeThreadError(setErrors, "refresh", targetThreadId, cause);
    }
  }, [nextVersion, rpc, threadId, withDecisions]);

  const update = useCallback(
    async (operation: (targetThreadId: string) => Promise<FusionThreadState>) => {
      if (threadId === null) return;
      const targetThreadId = threadId;
      const viewVersion = nextVersion();
      const actionVersion = ++mutationSequence.current;
      setPendingByThread((current) => ({
        ...current,
        [targetThreadId]: (current[targetThreadId] ?? 0) + 1,
      }));
      try {
        const nextState = await operation(targetThreadId);
        if (requestSequence.current === viewVersion) {
          setView((current) => ({
            threadId: targetThreadId,
            state: nextState,
            decisions: current.threadId === targetThreadId ? current.decisions : null,
            suggestedHarness: current.threadId === targetThreadId ? current.suggestedHarness : null,
            legacyWorkerTierIds:
              current.threadId === targetThreadId ? current.legacyWorkerTierIds : null,
          }));
        }
        if (
          isCurrentMutation(
            targetThreadId,
            activeThreadId.current,
            actionVersion,
            mutationSequence.current
          )
        )
          clearThreadError(setErrors, "mutation", targetThreadId);
        return nextState;
      } catch (cause) {
        if (
          isCurrentMutation(
            targetThreadId,
            activeThreadId.current,
            actionVersion,
            mutationSequence.current
          )
        )
          storeThreadError(setErrors, "mutation", targetThreadId, cause);
        throw cause;
      } finally {
        setPendingByThread((current) => {
          const count = current[targetThreadId] ?? 1;
          return { ...current, [targetThreadId]: Math.max(0, count - 1) };
        });
      }
    },
    [nextVersion, threadId]
  );
  useEffect(() => {
    if (activeThreadId.current !== threadId) {
      activeThreadId.current = threadId;
      mutationSequence.current += 1;
    }
    if (threadId === null) return;
    const targetThreadId = threadId;
    const version = nextVersion();
    let isCurrent = true;
    void readThreadView(rpc, targetThreadId, withDecisions)
      .then((nextView) => {
        if (!isCurrent || requestSequence.current !== version) return;
        setView({ threadId: targetThreadId, ...nextView });
        clearThreadError(setErrors, "refresh", targetThreadId);
      })
      .catch((cause: unknown) => {
        if (isCurrent && requestSequence.current === version)
          storeThreadError(setErrors, "refresh", targetThreadId, cause);
      });
    return () => {
      isCurrent = false;
    };
  }, [nextVersion, rpc, threadId, withDecisions]);
  useRealtime("fusion-thread-changed", (event) => {
    if (
      typeof event === "object" &&
      event !== null &&
      "threadId" in event &&
      event.threadId === threadId
    )
      void refresh();
  });
  return {
    rpc,
    state,
    decisions,
    suggestedHarness,
    legacyWorkerTierIds,
    error,
    pending,
    refresh,
    update,
  };
}

function PatternCards({
  value,
  onChange,
  disabled,
  name,
  legend,
}: {
  value: FusionPattern;
  onChange: (value: FusionPattern) => void;
  disabled: boolean;
  name: string;
  legend: string;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-foreground">{legend}</legend>
      <div className="grid grid-cols-3 gap-2">
        {patterns.map((pattern) => (
          <label
            key={pattern.id}
            className={`cursor-pointer rounded-md p-2 text-left outline-none ring-offset-background focus-within:ring-2 focus-within:ring-ring ${value === pattern.id ? "bg-primary/15 text-primary shadow-[0_0_12px_hsl(var(--primary)/0.18)]" : "bg-muted text-muted-foreground hover:bg-muted/70"}`}
          >
            <input
              className="sr-only"
              type="radio"
              name={name}
              value={pattern.id}
              checked={value === pattern.id}
              disabled={disabled}
              onChange={() => onChange(pattern.id)}
            />
            <span className="block text-xs font-semibold">{pattern.title}</span>
            <span className="mt-1 block text-[10px] leading-snug">{pattern.description}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function ProviderHubStatus({ status }: { status: DecisionsSetupStatus }) {
  const endpointLabel =
    status.endpoint.detected === true
      ? "Decisions API detected"
      : status.endpoint.detected === false
        ? "Decisions API unavailable"
        : "Decisions API status unknown";
  return (
    <section className="rounded-xl border border-border/70 bg-card/70 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Provider Hub Decisions API</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Fusion uses direct API calls for automatic pattern choices and Cascade judging. These
            calls use a Provider Hub profile and do not start worker threads.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <span
            className={`rounded-full px-2 py-1 text-[10px] font-semibold ${status.installed ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}
            data-provider-hub-running={String(status.installed)}
          >
            {status.installed ? "Provider Hub running" : "Provider Hub not running"}
          </span>
          <span
            className={`rounded-full px-2 py-1 text-[10px] font-semibold ${status.endpoint.detected === true ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"}`}
            data-endpoint-detected={String(status.endpoint.detected)}
          >
            {endpointLabel}
          </span>
        </div>
      </div>
      {status.endpoint.detected !== true && status.endpoint.error !== null ? (
        <p className="mt-2 text-xs text-muted-foreground">{status.endpoint.error}</p>
      ) : null}
      {status.endpoint.detected === true ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Detection confirms the <code>decide</code> endpoint is registered. Fusion checks actual
          model inference only when a run needs a decision.
        </p>
      ) : null}
      {status.error === null ? null : (
        <p role="alert" className="mt-2 text-xs text-destructive">
          Could not load Provider Hub profiles: {status.error}
        </p>
      )}
    </section>
  );
}

function DecisionProfileCards({
  name,
  label,
  selectedId,
  status,
  disabled,
  onChange,
}: {
  name: string;
  label: string;
  selectedId: string | null;
  status: DecisionsSetupStatus;
  disabled: boolean;
  onChange: (id: string | null) => void;
}) {
  const liveTierIds = new Set(status.tiers.map((tier) => tier.id));
  const defaultTierId = hubDefaultDecisionTierId(status);
  const effectiveSelectedId = effectiveDecisionTierId(selectedId, status.defaultedIds, liveTierIds);
  const selectedMissing =
    selectedId !== null && !status.tiers.some((tier) => tier.id === selectedId);
  return (
    <fieldset className="space-y-2">
      <legend className="text-xs font-semibold text-foreground">{label}</legend>
      <p className="text-xs leading-relaxed text-muted-foreground">
        Provider Hub's default profile is used automatically for direct <code>decide</code> calls.
        Choose another profile to override it. This profile supplies the API's model and effort;
        worker threads use their separate BB provider/model selections below.
      </p>
      {defaultTierId === null ? null : (
        <p className="text-xs text-primary">Hub default detected: {defaultTierId}</p>
      )}
      {selectedMissing ? (
        <p role="alert" className="text-xs text-destructive">
          Saved profile "{selectedId}" is not in the current Provider Hub list. Choose a live
          profile below.
        </p>
      ) : null}
      {!status.installed || status.tiers.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {status.installed
            ? "No Provider Hub profiles are available."
            : "Start Provider Hub to choose a Decisions profile."}
        </p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {defaultTierId === null ? (
            <label
              className={`flex min-h-16 cursor-pointer items-start gap-2 rounded-lg p-3 text-xs outline-none focus-within:ring-2 focus-within:ring-ring ${selectedId === null ? "bg-primary/12 text-primary shadow-[0_2px_12px_hsl(var(--primary)/0.16)]" : "bg-muted text-muted-foreground hover:bg-muted/75"}`}
            >
              <input
                className="sr-only"
                type="radio"
                name={name}
                value=""
                checked={selectedId === null}
                disabled={disabled}
                onChange={() => onChange(null)}
              />
              <span
                aria-hidden="true"
                className={`mt-0.5 size-3 shrink-0 rounded-full border ${selectedId === null ? "border-primary bg-primary" : "border-muted-foreground"}`}
              />
              <span>
                <span className="block font-semibold text-foreground">No profile selected</span>
                <span className="mt-1 block">Choose one if a Decisions call is needed.</span>
              </span>
            </label>
          ) : null}
          {status.tiers.map((profile) => {
            const selected = effectiveSelectedId === profile.id;
            return (
              <label
                key={profile.id}
                className={`flex min-h-16 cursor-pointer items-start gap-2 rounded-lg p-3 text-xs outline-none focus-within:ring-2 focus-within:ring-ring ${selected ? "bg-primary/12 text-primary shadow-[0_2px_12px_hsl(var(--primary)/0.16)]" : "bg-muted text-muted-foreground hover:bg-muted/75"}`}
              >
                <input
                  className="sr-only"
                  type="radio"
                  name={name}
                  value={profile.id}
                  checked={selected}
                  disabled={disabled}
                  onChange={() => onChange(profile.id === defaultTierId ? null : profile.id)}
                />
                <span
                  aria-hidden="true"
                  className={`mt-0.5 size-3 shrink-0 rounded-full border ${selected ? "border-primary bg-primary shadow-[0_0_8px_hsl(var(--primary)/0.55)]" : "border-muted-foreground"}`}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate font-semibold text-foreground">{profile.id}</span>
                    {profile.id === defaultTierId ? (
                      <span className="rounded bg-background/70 px-1 py-0.5 text-[9px]">
                        Hub default · automatic
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-1 block truncate">
                    Decisions profile · {profile.provider} · {profile.model} · {profile.effort}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      )}
      {defaultTierId !== null && selectedId !== null && selectedId !== defaultTierId ? (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange(null)}
          className="text-[10px] text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground disabled:opacity-50"
        >
          Use Hub default · {defaultTierId}
        </button>
      ) : null}
    </fieldset>
  );
}

function DecisionControls({
  state,
  pattern,
  threadId,
  status,
  disabled,
  onChange,
}: {
  state: FusionThreadState;
  pattern: FusionPattern;
  threadId: string;
  status: DecisionsSetupStatus;
  disabled: boolean;
  onChange: (
    patch: Partial<
      Pick<FusionThreadState, "automaticRouting" | "routeDecisionTierId" | "cascadeJudgeTierId">
    >
  ) => void;
}) {
  const routing = routingAvailability(state, status);
  return (
    <section aria-labelledby={`fusion-${threadId}-decisions-heading`} className="space-y-3">
      <div>
        <h2
          id={`fusion-${threadId}-decisions-heading`}
          className="text-sm font-semibold text-foreground"
        >
          Workflow selection and Decisions API
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Fusion chooses a workflow from the prompt when automatic selection is on. Provider Hub's
          default profile is used for any required <code>decide</code> call; the hidden worker
          threads use the separate BB provider/model choices below.
        </p>
      </div>
      <label className="flex cursor-pointer items-start gap-2 rounded-lg bg-muted/65 p-3 text-xs outline-none focus-within:ring-2 focus-within:ring-ring">
        <input
          type="checkbox"
          checked={state.automaticRouting}
          disabled={disabled}
          onChange={(event) => onChange({ automaticRouting: event.currentTarget.checked })}
          className="mt-0.5 accent-primary"
        />
        <span>
          <span className="block font-semibold text-foreground">
            Let Fusion choose the workflow for each prompt
          </span>
          <span className="mt-1 block leading-relaxed text-muted-foreground">
            Fusion offers patterns with every worker role assigned. One ready pattern runs directly;
            when several are ready, Provider Hub Decisions picks the best fit for the prompt using
            its default profile.
          </span>
        </span>
      </label>
      <DecisionProfileCards
        name={`fusion-${threadId}-route-profile`}
        label="Automatic routing profile · Provider Hub default is automatic"
        selectedId={state.routeDecisionTierId}
        status={status}
        disabled={disabled}
        onChange={(routeDecisionTierId) => onChange({ routeDecisionTierId })}
      />
      {state.automaticRouting ? null : (
        <p className="text-xs text-muted-foreground">
          This profile is used only when automatic routing needs a decision. Manual pattern
          selection does not call the routing API.
        </p>
      )}
      {pattern === "cascade" ? (
        <DecisionProfileCards
          name={`fusion-${threadId}-cascade-judge-profile`}
          label="Cascade judge profile · required"
          selectedId={state.cascadeJudgeTierId}
          status={status}
          disabled={disabled}
          onChange={(cascadeJudgeTierId) => onChange({ cascadeJudgeTierId })}
        />
      ) : null}
      {routing === null ? null : (
        <p
          role={routing.alert ? "alert" : undefined}
          className={`text-xs leading-relaxed ${routing.alert ? "text-destructive" : "text-muted-foreground"}`}
        >
          {routing.message}
        </p>
      )}
    </section>
  );
}

function WorkerHarnessAssignments({
  pattern,
  scope,
  automaticRouting,
  workerHarnesses,
  legacyWorkerTierIds,
  suggestedHarness,
  disabled,
  onChange,
}: {
  pattern: FusionPattern;
  scope: string;
  automaticRouting: boolean;
  workerHarnesses: FusionThreadState["workerHarnesses"];
  legacyWorkerTierIds: LegacyWorkerTierIds;
  suggestedHarness: WorkerHarnessSelection | null;
  disabled: boolean;
  onChange: (role: WorkerRole, harness: WorkerHarnessSelection | null) => void;
}) {
  const assignmentPatterns = automaticRouting
    ? patterns
    : patterns.filter((item) => item.id === pattern);
  const activeRoles = assignmentPatterns.flatMap((item) => workerRolesByPattern[item.id]);
  return (
    <section aria-label="BB SDK worker assignments" className="space-y-3">
      <div>
        <h2 className="text-sm font-semibold text-foreground">BB SDK worker assignments</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          These choices apply to {scope}. Each role starts a hidden BB thread through the SDK. Give
          each role its own provider, model, reasoning, and service tier. For example, choose Codex
          (OpenAI) for one role and Claude Code (Anthropic) for another, or use one provider
          throughout. Each role's picker is independent. Provider Hub profiles are only for direct
          Decisions API calls.
        </p>
      </div>
      <div
        aria-label="Current worker provider mix"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-violet-400/20 bg-violet-400/[0.06] px-3 py-2 text-xs"
      >
        <span className="font-semibold text-violet-200">Provider mix</span>
        <span className="text-foreground">{workerProviderMix(workerHarnesses, activeRoles)}</span>
        <span className="text-muted-foreground">· set independently for each role</span>
      </div>
      <div className="space-y-4">
        {assignmentPatterns.map((assignmentPattern) => (
          <section
            key={assignmentPattern.id}
            aria-label={`${assignmentPattern.title} worker roles`}
            data-pattern={assignmentPattern.id}
            className="space-y-2"
          >
            {automaticRouting ? (
              <h3 className="text-xs font-semibold text-foreground">
                {assignmentPattern.title} pattern
              </h3>
            ) : null}
            {workerRolesByPattern[assignmentPattern.id].map((role) => {
              const value = workerHarnesses[role];
              const legacyTierId = legacyWorkerTierIds[role];
              return (
                <fieldset
                  key={role}
                  className="space-y-2 rounded-xl border border-border/70 bg-card/50 p-3"
                >
                  <legend className="px-1 text-xs font-semibold text-foreground">
                    {roleLabels[role]}
                  </legend>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {workerRoleDescriptions[role]}
                  </p>
                  {legacyTierId === null ? null : (
                    <p role="alert" className="text-xs text-amber-500">
                      Previous Provider Hub choice "{legacyTierId}" was a Decisions/gateway profile,
                      not a BB worker harness. Choose a BB provider/model for new runs.
                    </p>
                  )}
                  {value === null ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs text-muted-foreground">
                        No provider/model is assigned to this BB worker yet.
                      </span>
                      {suggestedHarness === null ? (
                        <span className="text-xs text-muted-foreground">
                          Set a BB provider/model first, then reopen Setup to use it as the starting
                          selection.
                        </span>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-muted-foreground">
                            Starts from the visible agent's current provider/model; change it in the
                            picker that opens next.
                          </span>
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() => onChange(role, suggestedHarness)}
                            className="rounded-md bg-primary/15 px-2.5 py-1.5 text-xs font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                          >
                            Choose worker provider/model
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-[10px] font-medium text-primary">
                        Current: {providerDisplayName(value.providerId)} · {value.model}
                      </p>
                      <ProviderModelPicker
                        value={value as ExperimentalProviderModelPickerValue}
                        disabled={disabled}
                        onChange={(selection) => onChange(role, selection)}
                      />
                      {suggestedHarness === null ? null : (
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => onChange(role, suggestedHarness)}
                          className="text-[10px] text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground disabled:opacity-50"
                        >
                          Reset to current BB default
                        </button>
                      )}
                    </div>
                  )}
                </fieldset>
              );
            })}
          </section>
        ))}
      </div>
    </section>
  );
}

function ExecutionPathDiagram({
  pattern,
  state,
  decisions,
}: {
  pattern: FusionPattern;
  state: FusionThreadState;
  decisions: DecisionsSetupStatus;
}) {
  const roles = state.automaticRouting
    ? patterns.flatMap((item) => workerRolesByPattern[item.id])
    : workerRolesByPattern[pattern];
  const liveTierIds = new Set(decisions.tiers.map((tier) => tier.id));
  const routeProfileId = effectiveDecisionTierId(
    state.routeDecisionTierId,
    decisions.defaultedIds,
    liveTierIds
  );
  const judgeProfileId = effectiveDecisionTierId(
    state.cascadeJudgeTierId,
    decisions.defaultedIds,
    liveTierIds
  );
  const workerSummary = roles
    .map((role) => {
      const selection = state.workerHarnesses[role];
      return `${roleLabels[role]}: ${selection === null ? "BB provider/model not selected" : `${selection.providerId} · ${selection.model}`}`;
    })
    .join("; ");
  const routeApi = state.automaticRouting
    ? `Automatic workflow choice · ${routeProfileId === null ? "no live Hub default" : `profile ${routeProfileId}`}`
    : `Manual pattern: ${patterns.find((item) => item.id === pattern)?.title}; no routing call`;
  const judgeApi =
    pattern === "cascade"
      ? `Cascade judge · ${judgeProfileId === null ? "no live Hub default" : `profile ${judgeProfileId}`}`
      : null;
  return (
    <section
      aria-labelledby="fusion-execution-path"
      className="space-y-2 rounded-xl border border-primary/20 bg-primary/[0.045] p-3"
    >
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 id="fusion-execution-path" className="text-sm font-semibold text-foreground">
            How this run executes
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Provider Hub picks a workflow when needed; BB SDK starts the workers; the visible agent
            writes the final answer.
          </p>
        </div>
        <span className="rounded-full bg-background/70 px-2 py-1 text-[10px] font-medium text-muted-foreground">
          {patterns.find((item) => item.id === pattern)?.title}
        </span>
      </div>
      <div className="grid gap-2">
        <div className="space-y-2 rounded-lg border border-cyan-400/20 bg-cyan-400/[0.06] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-cyan-300">
              Provider Hub decision · direct API · no thread
            </span>
            <span className="text-[10px] text-muted-foreground">
              {decisions.endpoint.detected === true
                ? "Decisions endpoint detected"
                : "Decisions endpoint not ready"}
            </span>
          </div>
          <div className="grid gap-2 md:grid-cols-[1fr_auto_1fr] md:items-center">
            <div className="rounded-md bg-background/60 p-2">
              <strong className="block text-xs text-foreground">Fusion routing / judge</strong>
              <span className="mt-1 block text-[10px] leading-relaxed text-muted-foreground">
                {routeApi}
                {judgeApi === null ? "" : ` · ${judgeApi}`}
              </span>
            </div>
            <span aria-hidden="true" className="justify-self-center text-primary">
              <span className="md:hidden">↕</span>
              <span className="hidden md:inline">⇄</span>
            </span>
            <div className="rounded-md bg-background/60 p-2">
              <strong className="block text-xs text-foreground">Provider Hub Decisions API</strong>
              <span className="mt-1 block text-[10px] leading-relaxed text-muted-foreground">
                Uses the Hub default (or your override) only for workflow routing or Cascade review.
              </span>
            </div>
          </div>
        </div>
        <div className="space-y-2 rounded-lg border border-violet-400/20 bg-violet-400/[0.06] p-3">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-violet-300">
            Worker execution · BB SDK threads
          </span>
          <div className="grid gap-2 md:grid-cols-[1fr_auto_1.2fr_auto_1fr] md:items-stretch">
            <div className="rounded-md bg-background/60 p-2">
              <strong className="block text-xs text-foreground">
                <code>threads.spawn</code>
              </strong>
              <span className="mt-1 block text-[10px] leading-relaxed text-muted-foreground">
                Fusion starts the selected worker role or roles.
              </span>
            </div>
            <span aria-hidden="true" className="self-center justify-self-center text-primary">
              <span className="md:hidden">↓</span>
              <span className="hidden md:inline">→</span>
            </span>
            <div className="rounded-md bg-background/60 p-2">
              <strong className="block text-xs text-foreground">Hidden BB worker threads</strong>
              <span className="mt-1 block text-[10px] leading-relaxed text-muted-foreground">
                {workerSummary}
              </span>
            </div>
            <span aria-hidden="true" className="self-center justify-self-center text-primary">
              <span className="md:hidden">↓</span>
              <span className="hidden md:inline">→</span>
            </span>
            <div className="rounded-md bg-background/60 p-2">
              <strong className="block text-xs text-foreground">Current visible agent</strong>
              <span className="mt-1 block text-[10px] leading-relaxed text-muted-foreground">
                Receives the worker output and writes the answer you see.
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export function fusionComposerAvailability(
  state: FusionThreadState | null,
  decisions: DecisionsSetupStatus | null = null
) {
  if (state === null) {
    return { hasWorkerAssignments: false, hasRunnablePattern: false };
  }
  const hasWorkerAssignments = Object.values(state.workerHarnesses).some(
    (harness) => harness !== null
  );
  const liveTierIds = new Set(decisions?.tiers.map((tier) => tier.id) ?? []);
  const cascadeJudgeTierId = decisions
    ? effectiveDecisionTierId(state.cascadeJudgeTierId, decisions.defaultedIds, liveTierIds)
    : state.cascadeJudgeTierId;
  const routeDecisionTierId = decisions
    ? effectiveDecisionTierId(state.routeDecisionTierId, decisions.defaultedIds, liveTierIds)
    : state.routeDecisionTierId;
  const routablePatterns = routableFusionPatterns(
    state.workerHarnesses,
    cascadeJudgeTierId,
    decisions ? liveTierIds : undefined
  );
  const hasRunnablePattern = state.automaticRouting
    ? routablePatterns.length === 1 ||
      (routablePatterns.length > 1 &&
        routeDecisionTierId !== null &&
        (decisions === null || decisions.endpoint.detected === true))
    : routablePatterns.includes(state.nextPattern);
  return { hasWorkerAssignments, hasRunnablePattern };
}

export function FusionComposerActionView({
  enabled,
  pending,
  error,
  setupError,
  hasWorkerAssignments,
  hasRunnablePattern,
  onEnabledChange,
  onSetupOpen,
}: {
  enabled: boolean;
  pending: boolean;
  error: string | null;
  setupError: string | null;
  hasWorkerAssignments: boolean;
  hasRunnablePattern: boolean;
  onEnabledChange: () => void;
  onSetupOpen: () => void;
}) {
  const showFusionToggle = hasRunnablePattern || enabled;
  return (
    <div className="flex min-w-0 items-center gap-1" aria-busy={pending}>
      <div className="flex items-center gap-1">
        {showFusionToggle ? (
          <button
            type="button"
            disabled={pending}
            aria-pressed={enabled}
            aria-label={`Fusion ${enabled ? "on" : "off"}`}
            title={`Fusion ${enabled ? "on" : "off"}`}
            onClick={onEnabledChange}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${enabled ? "bg-primary/15 text-primary shadow-[0_0_12px_hsl(var(--primary)/0.22)]" : "bg-muted text-muted-foreground hover:text-foreground"}`}
          >
            <svg
              aria-hidden="true"
              focusable="false"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              className={`size-4 ${enabled ? "drop-shadow-[0_0_5px_hsl(var(--primary)/0.9)]" : ""}`}
            >
              <ellipse cx="12" cy="12" rx="9" ry="3.4" />
              <ellipse cx="12" cy="12" rx="9" ry="3.4" transform="rotate(60 12 12)" />
              <ellipse cx="12" cy="12" rx="9" ry="3.4" transform="rotate(120 12 12)" />
              <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
            </svg>
          </button>
        ) : null}
        {enabled ? null : (
          <button
            type="button"
            disabled={pending || !hasWorkerAssignments}
            aria-label={
              hasWorkerAssignments
                ? "Open Fusion setup"
                : "Open Fusion setup, configure worker harnesses in New thread defaults first"
            }
            aria-describedby={!hasWorkerAssignments ? "fusion-setup-prerequisite" : undefined}
            title={
              !hasWorkerAssignments
                ? "Configure worker harnesses in New thread defaults first."
                : undefined
            }
            onClick={onSetupOpen}
            className="flex h-8 items-center rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Setup
          </button>
        )}
        {!enabled && !hasWorkerAssignments ? (
          <span id="fusion-setup-prerequisite" className="sr-only">
            Configure at least one worker harness in New thread defaults before using Fusion.
          </span>
        ) : null}
      </div>
      {(error ?? setupError) ? (
        <span role="alert" className="max-w-48 truncate text-xs text-destructive">
          {error ?? setupError}
        </span>
      ) : null}
    </div>
  );
}

type FusionPanelController = Pick<
  ReturnType<typeof experimental_useAppPanel>,
  "openTab" | "getTabs" | "closeTab"
>;

export function openFusionSetup(panel: FusionPanelController): boolean {
  return panel.openTab({
    tab: { id: "fusion-setup", context: { kind: "thread" }, availability: "action" },
    params: {},
    title: "Fusion setup",
  });
}

export function closeFusionSetup(panel: FusionPanelController): boolean {
  const setupTab = panel
    .getTabs()
    .tabs.find(
      (tab) =>
        tab.detail.kind === "plugin" &&
        tab.detail.pluginId === "fusion" &&
        tab.detail.tab.id === "fusion-setup"
    );
  return setupTab?.closable === true ? panel.closeTab(setupTab.key) : false;
}

function FusionComposerAction() {
  const { threadId } = useBbContext();
  const panel = experimental_useAppPanel();
  const { rpc, state, decisions, error, pending, update } = useThreadState(threadId);
  const [setupError, setSetupError] = useState<string | null>(null);
  const availability = fusionComposerAvailability(state, decisions);
  const setEnabled = async () => {
    if (threadId === null || state === null) return;
    const nextEnabled = !state.enabled;
    const nextState = await update((currentThreadId) =>
      rpc.call("fusion_set_enabled", { threadId: currentThreadId, enabled: !state.enabled })
    );
    if (nextEnabled) closeFusionSetup(panel);
    return nextState;
  };

  return (
    <FusionComposerActionView
      enabled={state?.enabled ?? false}
      pending={pending}
      error={error}
      setupError={setupError}
      {...availability}
      onEnabledChange={() => {
        void setEnabled().catch(() => undefined);
      }}
      onSetupOpen={() => {
        if (!availability.hasWorkerAssignments) return;
        setSetupError(
          openFusionSetup(panel) ? null : "Fusion setup could not open on this surface."
        );
      }}
    />
  );
}

export function FusionSetupPageView({
  threadId,
  state,
  decisions,
  suggestedHarness,
  pending,
  error,
  onPatternChange,
  onWorkerHarnessChange,
  onDecisionSettingsChange,
}: {
  threadId: string;
  state: FusionThreadState;
  decisions: DecisionsSetupStatus;
  suggestedHarness: WorkerHarnessSelection | null;
  pending: boolean;
  error: string | null;
  onPatternChange: (pattern: FusionPattern) => void;
  onWorkerHarnessChange: (role: WorkerRole, harness: WorkerHarnessSelection | null) => void;
  onDecisionSettingsChange: (
    patch: Partial<
      Pick<FusionThreadState, "automaticRouting" | "routeDecisionTierId" | "cascadeJudgeTierId">
    >
  ) => void;
}) {
  const pattern = state.nextPattern;
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 p-4 text-foreground">
      <header className="space-y-2">
        <h1 className="text-lg font-semibold tracking-tight">Fusion setup</h1>
        <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">
          Fusion chooses a workflow for each prompt by default. Assign a BB provider/model to every
          worker role it may use; this thread's settings override new-thread defaults.
        </p>
        <p className="text-xs font-medium text-primary">
          {state.enabled ? "Fusion ready" : "Fusion off"} ·{" "}
          {patterns.find((item) => item.id === pattern)?.title}
        </p>
        {error === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            Could not save Fusion setup: {error}
          </p>
        )}
      </header>
      <ProviderHubStatus status={decisions} />
      <section aria-label="Harness pattern" className="space-y-3">
        <PatternCards
          value={pattern}
          onChange={onPatternChange}
          disabled={pending}
          name={`fusion-${threadId}-pattern`}
          legend={
            state.automaticRouting
              ? "Manual fallback pattern when automatic choice is off"
              : "Choose the pattern for this thread"
          }
        />
        <div className="space-y-1 rounded-lg bg-muted/60 p-3">
          <h2 className="text-xs font-semibold text-foreground">Stage progress preview</h2>
          <FusionProgressRail run={null} pattern={pattern} enabled={state.enabled} mode="compact" />
        </div>
      </section>
      <ExecutionPathDiagram pattern={pattern} state={state} decisions={decisions} />
      <DecisionControls
        state={state}
        pattern={pattern}
        threadId={threadId}
        status={decisions}
        disabled={pending}
        onChange={onDecisionSettingsChange}
      />
      <WorkerHarnessAssignments
        pattern={pattern}
        scope="this thread"
        automaticRouting={state.automaticRouting}
        workerHarnesses={state.workerHarnesses}
        legacyWorkerTierIds={state.legacyWorkerTierIds}
        suggestedHarness={suggestedHarness}
        disabled={pending}
        onChange={onWorkerHarnessChange}
      />
    </main>
  );
}

export function FusionDefaultsSettingsView({
  defaults,
  decisions,
  suggestedHarness,
  pending,
  error,
  onPatternChange,
  onWorkerHarnessChange,
  onDecisionSettingsChange,
}: {
  defaults: FusionDefaults;
  decisions: DecisionsSetupStatus;
  suggestedHarness: WorkerHarnessSelection | null;
  pending: boolean;
  error: string | null;
  onPatternChange: (pattern: FusionPattern) => void;
  onWorkerHarnessChange: (role: WorkerRole, harness: WorkerHarnessSelection | null) => void;
  onDecisionSettingsChange: (
    patch: Partial<
      Pick<FusionDefaults, "automaticRouting" | "routeDecisionTierId" | "cascadeJudgeTierId">
    >
  ) => void;
}) {
  const state = {
    ...defaultThreadState(defaults),
    ...defaults,
    nextPattern: defaults.pattern,
  };
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 p-4 text-foreground">
      <header className="space-y-2">
        <h1 className="text-lg font-semibold tracking-tight">New thread defaults</h1>
        <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">
          New threads start with Fusion off. Automatic workflow choice uses the Hub default profile
          when it needs a Decisions call; set each BB worker role's starting provider/model here.
        </p>
        {error === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            Could not save Fusion defaults: {error}
          </p>
        )}
      </header>
      <ProviderHubStatus status={decisions} />
      <section aria-label="New-thread harness" className="space-y-3">
        <PatternCards
          value={defaults.pattern}
          onChange={onPatternChange}
          disabled={pending}
          name="fusion-default-pattern"
          legend="Default pattern for new threads"
        />
        <div className="space-y-1 rounded-lg bg-muted/60 p-3">
          <h2 className="text-xs font-semibold text-foreground">Stage progress preview</h2>
          <FusionProgressRail
            run={null}
            pattern={defaults.pattern}
            enabled={false}
            mode="compact"
          />
        </div>
      </section>
      <ExecutionPathDiagram pattern={defaults.pattern} state={state} decisions={decisions} />
      <DecisionControls
        state={state}
        pattern={defaults.pattern}
        threadId="defaults"
        status={decisions}
        disabled={pending}
        onChange={onDecisionSettingsChange}
      />
      <WorkerHarnessAssignments
        pattern={defaults.pattern}
        scope="new threads"
        automaticRouting={defaults.automaticRouting}
        workerHarnesses={defaults.workerHarnesses}
        legacyWorkerTierIds={defaults.legacyWorkerTierIds}
        suggestedHarness={suggestedHarness}
        disabled={pending}
        onChange={onWorkerHarnessChange}
      />
    </main>
  );
}

function FusionDefaultsSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<{
    defaults: FusionDefaults;
    decisions: DecisionsSetupStatus;
    suggestedHarness: WorkerHarnessSelection | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const refresh = useCallback(async () => {
    const result = await rpc.call("fusion_defaults_get", {});
    setSnapshot({
      defaults: result.defaults,
      decisions: result.decisions,
      suggestedHarness: result.suggestedHarness,
    });
  }, [rpc]);
  useEffect(() => {
    let current = true;
    void rpc
      .call("fusion_defaults_get", {})
      .then((result) => {
        if (current)
          setSnapshot({
            defaults: result.defaults,
            decisions: result.decisions,
            suggestedHarness: result.suggestedHarness,
          });
      })
      .catch((cause: unknown) => {
        if (current) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      current = false;
    };
  }, [rpc]);
  useRealtime("fusion-defaults-changed", () => {
    void refresh().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
    });
  });
  const save = async (defaults: FusionDefaults) => {
    setPending(true);
    setError(null);
    try {
      const next = await rpc.call("fusion_defaults_set", defaults);
      setSnapshot((current) => (current === null ? current : { ...current, defaults: next }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  if (snapshot === null) {
    return (
      <main className="p-4 text-sm text-muted-foreground" aria-live="polite">
        {error === null ? "Loading Fusion defaults…" : `Could not load Fusion defaults: ${error}`}
      </main>
    );
  }
  return (
    <FusionDefaultsSettingsView
      defaults={snapshot.defaults}
      decisions={snapshot.decisions}
      suggestedHarness={snapshot.suggestedHarness}
      pending={pending}
      error={error}
      onPatternChange={(pattern) => {
        void save({ ...snapshot.defaults, pattern });
      }}
      onWorkerHarnessChange={(role, harness) => {
        void save({
          ...snapshot.defaults,
          workerHarnesses: { ...snapshot.defaults.workerHarnesses, [role]: harness },
          legacyWorkerTierIds: { ...snapshot.defaults.legacyWorkerTierIds, [role]: null },
        });
      }}
      onDecisionSettingsChange={(patch) => {
        void save({ ...snapshot.defaults, ...patch });
      }}
    />
  );
}

export function fusionSetupLoadState(
  hasState: boolean,
  hasDecisionStatus: boolean,
  error: string | null
): "loading" | "error" | "ready" {
  if (!hasState) return error === null ? "loading" : "error";
  if (!hasDecisionStatus && error !== null) return "error";
  return "ready";
}

function FusionSetupPage() {
  const { threadId } = useBbContext();
  const { rpc, state, decisions, suggestedHarness, error, pending, refresh, update } =
    useThreadState(threadId);
  const [retrying, setRetrying] = useState(false);
  const loadState = fusionSetupLoadState(state !== null, decisions !== null, error);
  if (threadId === null) return null;
  if (loadState !== "ready" || state === null)
    return (
      <FusionSetupLoadingView
        error={loadState === "error" ? error : null}
        pending={retrying}
        onRetry={async () => {
          setRetrying(true);
          try {
            await refresh();
          } finally {
            setRetrying(false);
          }
        }}
      />
    );
  if (decisions === null) return null;
  const setPattern = (pattern: FusionPattern) =>
    update((currentThreadId) =>
      rpc.call("fusion_set_pattern", { threadId: currentThreadId, pattern })
    );
  const setWorkerHarness = (role: WorkerRole, harness: WorkerHarnessSelection | null) =>
    update((currentThreadId) =>
      rpc.call("fusion_set_worker_harness", { threadId: currentThreadId, role, harness })
    );
  const setDecisionSettings = (
    patch: Partial<
      Pick<FusionThreadState, "automaticRouting" | "routeDecisionTierId" | "cascadeJudgeTierId">
    >
  ) =>
    update((currentThreadId) =>
      rpc.call("fusion_set_decision_settings", {
        threadId: currentThreadId,
        automaticRouting: patch.automaticRouting ?? state.automaticRouting,
        routeDecisionTierId:
          patch.routeDecisionTierId === undefined
            ? state.routeDecisionTierId
            : patch.routeDecisionTierId,
        cascadeJudgeTierId:
          patch.cascadeJudgeTierId === undefined
            ? state.cascadeJudgeTierId
            : patch.cascadeJudgeTierId,
      })
    );
  return (
    <FusionSetupPageView
      threadId={threadId}
      state={state}
      decisions={decisions}
      suggestedHarness={suggestedHarness}
      pending={pending}
      error={error}
      onPatternChange={(pattern) => {
        void setPattern(pattern).catch(() => undefined);
      }}
      onWorkerHarnessChange={(role, harness) => {
        void setWorkerHarness(role, harness).catch(() => undefined);
      }}
      onDecisionSettingsChange={(patch) => {
        void setDecisionSettings(patch).catch(() => undefined);
      }}
    />
  );
}

export function FusionSetupLoadingView({
  error,
  pending,
  onRetry,
}: {
  error: string | null;
  pending: boolean;
  onRetry: () => void | Promise<void>;
}) {
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-3 p-4 text-foreground">
      <h1 className="text-lg font-semibold tracking-tight">Fusion setup</h1>
      {error === null ? (
        <output aria-live="polite" className="text-sm text-muted-foreground">
          Loading this thread's Fusion settings…
        </output>
      ) : (
        <div role="alert" className="space-y-2 text-sm">
          <p className="text-destructive">Could not load Fusion setup: {error}</p>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              void onRetry();
            }}
            className="rounded-md bg-muted px-3 py-2 text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            {pending ? "Retrying…" : "Retry loading setup"}
          </button>
        </div>
      )}
    </main>
  );
}

function progressStepClasses(state: ProgressStepState) {
  if (state === "active") {
    return "bg-primary/15 text-primary ring-1 ring-primary/35";
  }
  if (state === "complete") return "bg-muted text-foreground";
  if (state === "failed") return "bg-destructive/10 text-destructive";
  if (state === "skipped") return "text-muted-foreground/70";
  return "text-muted-foreground";
}

function routeIsUnresolved(run: FusionRun) {
  return run.routeSelection === undefined && !run.appliedEvents.includes("draft_started");
}

export function FusionProgressModeToggle({
  mode,
  disabled,
  onChange,
}: {
  mode: FusionProgressMode;
  disabled: boolean;
  onChange: (mode: FusionProgressMode) => void;
}) {
  return (
    <fieldset className="inline-flex rounded-md bg-muted p-0.5">
      <legend className="sr-only">Progress display</legend>
      {(
        [
          {
            mode: "compact",
            label: "Compact",
            path: "M7 12h3m4 0h3M3 10h4v4H3zM10 10h4v4h-4zM17 10h4v4h-4z",
          },
          {
            mode: "flow",
            label: "Flow",
            path: "M7 12h4m0 0V6h6m-6 6v6h6M3 10h4v4H3zM17 4h4v4h-4zM17 16h4v4h-4z",
          },
        ] as const
      ).map((option) => (
        <button
          key={option.mode}
          type="button"
          disabled={disabled}
          aria-label={option.label}
          aria-pressed={mode === option.mode}
          onClick={() => onChange(option.mode)}
          className={`fusion-mode-button relative grid size-7 place-items-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${mode === option.mode ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="size-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          >
            <path d={option.path} />
          </svg>
          <span
            aria-hidden="true"
            className="fusion-mode-label rounded-md bg-popover px-2 py-1 text-xs text-popover-foreground shadow-sm"
          >
            {option.label}
          </span>
        </button>
      ))}
    </fieldset>
  );
}

export function FusionProgressRail({
  run,
  pattern,
  enabled,
  mode,
  now = run?.timing?.enteredAt ?? (run === null ? 0 : Date.parse(run.startedAt)),
  diagramRef,
  reducedMotion = false,
}: {
  run: FusionRun | null;
  pattern: FusionPattern;
  enabled: boolean;
  mode: FusionProgressMode;
  now?: number;
  diagramRef?: React.Ref<HTMLDivElement>;
  reducedMotion?: boolean;
}) {
  if (run !== null && routeIsUnresolved(run)) {
    const waiting = run.phase === "routing";
    return (
      <output
        aria-live="polite"
        aria-busy={waiting}
        className="flex min-h-9 items-center text-xs text-muted-foreground"
      >
        {waiting
          ? "Choosing workflow…"
          : run.phase === "cancelled"
            ? "Routing cancelled"
            : "Routing failed"}
      </output>
    );
  }
  const progress =
    run === null ? fusionProgressPreviewModel(pattern, enabled) : fusionProgressModel(run);
  const visiblePattern = run?.pattern ?? pattern;
  const terminal = progress.terminal;
  const previewState = run === null ? (enabled ? "ready" : "off") : undefined;
  const workflowTitle = patterns.find(({ id }) => id === visiblePattern)?.title ?? visiblePattern;
  const reviews = run?.receipts.filter(({ role }) => role === "critiqueCritic").length ?? 0;
  const stages = progress.steps.map((step) => ({
    ...step,
    workflow:
      step.id === "route" &&
      (run === null || run.routeSelection !== undefined || run.phase !== "routing")
        ? workflowTitle
        : null,
    reviews:
      step.id === "critique" && step.visits > 0
        ? `${reviews}/${critiqueReviewers.length} reviews`
        : null,
    elapsedSeconds: run === null ? null : fusionStageElapsedSeconds(run, step, now),
    shimmering:
      run !== null &&
      !reducedMotion &&
      step.state === "active" &&
      (!(run.phase === "ready" || run.phase === "revising") || run.replyDispatched),
  }));
  return (
    <output
      aria-label={progress.summary}
      aria-live={run === null ? "off" : "polite"}
      data-preview-state={previewState}
      data-mode={mode}
      className="block min-w-0 text-xs text-muted-foreground"
    >
      <div ref={diagramRef} className="fusion-diagram">
        {mode === "compact" ? (
          <ol
            aria-label={`${visiblePattern} workflow stages`}
            className="fusion-compact flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto"
          >
            {stages.map((step, index) => (
              <FusionProgressStage
                key={step.id}
                step={step}
                index={index}
                terminal={terminal}
                isLast={index === stages.length - 1}
              />
            ))}
          </ol>
        ) : (
          <FusionProgressFlow
            stages={stages}
            terminal={terminal}
            pattern={visiblePattern}
            run={run}
            now={now}
          />
        )}
      </div>
    </output>
  );
}

type TimedStage = FusionProgressModel["steps"][number] & {
  workflow: string | null;
  reviews: string | null;
  elapsedSeconds: number | null;
  shimmering: boolean;
};

function StageBeam({ active, children }: { active: boolean; children: ReactNode }) {
  if (!active) return children;
  return (
    <BorderBeam
      active
      borderRadius={6}
      className="w-full min-w-0"
      colorVariant="colorful"
      size="md"
      strength={1}
      brightness={1.8}
      saturation={1.4}
      theme="auto"
    >
      {children}
    </BorderBeam>
  );
}

function StageTimer({ step }: { step: TimedStage }) {
  if (step.elapsedSeconds === null) return null;
  const seconds = step.elapsedSeconds;
  return (
    <span
      role="timer"
      aria-live="off"
      aria-label={`${step.label} elapsed time`}
      className="shrink-0 text-xs tabular-nums text-muted-foreground"
    >
      {`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}
    </span>
  );
}

function StageTitle({ step }: { step: TimedStage }) {
  const count =
    step.visits > 0 && (step.visits > 1 || ["judge", "repair", "critique"].includes(step.id));
  return (
    <>
      {step.label}
      {count ? (
        <span className="ml-1 tabular-nums" aria-label={`${step.visits} visits`}>
          ×{step.visits}
        </span>
      ) : null}
    </>
  );
}

function FusionProgressFlow({
  stages,
  terminal,
  pattern,
  run,
  now,
}: {
  stages: TimedStage[];
  terminal: boolean;
  pattern: FusionPattern;
  run: FusionRun | null;
  now: number;
}) {
  const middle = pattern === "single" ? 1 : 2;
  const [route, draft, third, fourth, fifth] = stages;
  if (route === undefined || draft === undefined || third === undefined) return null;
  const node = (step: TimedStage, column: number, row = middle) => (
    <FusionProgressFlowStage
      key={step.id}
      step={step}
      terminal={terminal}
      style={{ gridColumn: column, gridRow: row }}
    />
  );
  const last = [...stages].reverse().find((stage) => stage.visits > 0);
  const to = (step: TimedStage): ProgressStepState =>
    step.visits === 0 ? "upcoming" : last === step ? "active" : "complete";
  const straight = (step: TimedStage, column: number, state = to(step)) => (
    <FlowWires column={column} row={middle} width={24} height={48}>
      <FlowEdge id={step.id} state={state} path="M0 24H22m-5-4 5 4-5 4" />
    </FlowWires>
  );

  return (
    <div className="fusion-flow-scroll">
      <ol aria-label={`${pattern} workflow stages`} data-layout={pattern} className="fusion-flow">
        {node(route, 1)}
        {straight(draft, 2)}
        {node(draft, 3)}
        {pattern === "single" ? (
          <>
            {straight(third, 4)}
            {node(third, 5)}
          </>
        ) : pattern === "cascade" && fourth !== undefined && fifth !== undefined ? (
          <CascadeFlow
            judge={third}
            repair={fourth}
            outcome={fifth}
            run={run?.pattern === "cascade" ? run : null}
            node={node}
            lead={(state) => straight(third, 4, state)}
          />
        ) : pattern === "critique" && fourth !== undefined && fifth !== undefined ? (
          <CritiqueFlow
            critique={third}
            revision={fourth}
            run={run?.pattern === "critique" ? run : null}
            now={now}
            node={node}
            answered={fifth.visits > 0}
          />
        ) : null}
        {pattern === "critique" && fifth !== undefined ? (
          <>
            {straight(fifth, 8)}
            {node(fifth, 9)}
          </>
        ) : null}
      </ol>
    </div>
  );
}

type FlowNode = (step: TimedStage, column: number, row?: number) => ReactNode;

function CascadeFlow({
  judge,
  repair,
  outcome,
  run,
  node,
  lead,
}: {
  judge: TimedStage;
  repair: TimedStage;
  outcome: TimedStage;
  run: Extract<FusionRun, { pattern: "cascade" }> | null;
  node: FlowNode;
  lead: (state: ProgressStepState) => ReactNode;
}) {
  const trace = cascadeFlowPath(run);
  return (
    <>
      {lead(judge.visits === 0 ? "upcoming" : trace.last === null ? "active" : "complete")}
      {node(judge, 5)}
      <FlowWires column={6} width={76} height={144}>
        <FlowEdge
          id="cascade-outcome"
          state={trace.state("outcome")}
          path="M0 68H13Q23 68 29 58L45 34Q51 24 61 24H74m-5-4 5 4-5 4"
        />
        <FlowEdge
          id="cascade-repair"
          state={trace.state("repair")}
          path="M0 76H21Q31 76 37 86L47 102Q53 112 63 112H74m-5-4 5 4-5 4"
        />
        <FlowEdge
          id="cascade-return"
          state={trace.state("return")}
          path="M76 128H44Q34 128 28 118L16 96Q10 86 2 86m5-4-5 4 5 4"
        />
      </FlowWires>
      {node(
        {
          ...outcome,
          workflow:
            run?.cascadeOutcome === "limit"
              ? "Pass limit"
              : run?.cascadeOutcome === "accepted"
                ? "Accepted"
                : "Accept",
        },
        7,
        1
      )}
      {node(repair, 7, 3)}
      <li className="sr-only">
        Judge branches to Outcome or Repair. The repaired draft returns to Judge.
      </li>
    </>
  );
}

const fanPaths = [
  "M0 72H5Q13 72 18 62L31 34Q36 24 44 24H46m-5-4 5 4-5 4",
  "M0 72H46m-5-4 5 4-5 4",
  "M0 72H5Q13 72 18 82L31 110Q36 120 44 120H46m-5-4 5 4-5 4",
];
const joinPaths = [
  "M0 24H4Q12 24 17 34L30 62Q35 72 43 72H46m-5-4 5 4-5 4",
  "M0 72H46m-5-4 5 4-5 4",
  "M0 120H4Q12 120 17 110L30 82Q35 72 43 72H46m-5-4 5 4-5 4",
];

function CritiqueFlow({
  critique,
  revision,
  run,
  now,
  node,
  answered,
}: {
  critique: TimedStage;
  revision: TimedStage;
  run: Extract<FusionRun, { pattern: "critique" }> | null;
  now: number;
  node: FlowNode;
  answered: boolean;
}) {
  const children = run?.childRoles.filter(({ role }) => role === "critiqueCritic") ?? [];
  const receipts = run?.receipts.filter(({ role }) => role === "critiqueCritic") ?? [];
  const latest = receipts.at(-1)?.index ?? children.at(-1)?.index;
  const joined = revision.visits > 0;
  const reviews = critiqueReviewers.map(({ label }, index): TimedStage => {
    const child = children.find((child) => child.index === index);
    const receipt = receipts.find((receipt) => receipt.index === index);
    const state =
      receipt !== undefined ? "complete" : child === undefined ? "upcoming" : critique.state;
    const end =
      receipt === undefined ? (state === "active" ? now : null) : Date.parse(receipt.capturedAt);
    return {
      id: `review-${index + 1}`,
      label,
      state,
      visits: child === undefined && receipt === undefined ? 0 : 1,
      workflow: null,
      reviews: null,
      shimmering: state === "active" && critique.shimmering,
      elapsedSeconds:
        child?.spawnedAt === undefined || end === null
          ? null
          : Math.floor(Math.max(0, end - Date.parse(child.spawnedAt)) / 1000),
    };
  });
  return (
    <>
      <FlowWires column={4} width={48} height={144}>
        {reviews.map((review, index) => (
          <FlowEdge
            key={review.id}
            id={review.id}
            state={
              review.visits === 0 ? "upcoming" : !joined && latest === index ? "active" : "complete"
            }
            path={fanPaths[index]}
          />
        ))}
      </FlowWires>
      {reviews.map((review, index) => node(review, 5, index + 1))}
      <FlowWires column={6} width={48} height={144}>
        {reviews.map((review, index) => (
          <FlowEdge
            key={review.id}
            id={`${review.id}-join`}
            state={!joined ? "upcoming" : answered ? "complete" : "active"}
            path={joinPaths[index]}
          />
        ))}
      </FlowWires>
      {node(revision, 7)}
      <li data-stage="critique" className="fusion-flow-review-summary">
        <StageTitle step={critique} />
        {critique.reviews === null ? null : <span>{critique.reviews}</span>}
        <StageTimer step={critique} />
      </li>
    </>
  );
}

function FlowWires({
  column,
  row,
  width,
  height,
  children,
}: {
  column: number;
  row?: number;
  width: number;
  height: number;
  children: ReactNode;
}) {
  return (
    <li
      aria-hidden="true"
      className="fusion-flow-wires"
      style={{ gridColumn: column, gridRow: row ?? "1 / 4" }}
    >
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} focusable="false">
        {children}
      </svg>
    </li>
  );
}

function FlowEdge({ id, state, path }: { id: string; state: ProgressStepState; path: string }) {
  return <path data-connector={id} data-state={state} d={path} vectorEffect="non-scaling-stroke" />;
}

function FusionProgressStage({
  step,
  index,
  terminal,
  isLast,
}: {
  step: TimedStage;
  index: number;
  terminal: boolean;
  isLast: boolean;
}) {
  const active = step.state === "active";
  const markerClass = progressMarkerClass(step.state, terminal);

  return (
    <li
      data-stage={step.id}
      data-state={step.state}
      data-shimmer={step.shimmering || undefined}
      aria-current={active ? "step" : undefined}
      className="shrink-0"
    >
      <StageBeam active={step.shimmering}>
        <div
          className={`flex items-center gap-1 rounded-md px-1.5 py-1 transition-[background-color,color,box-shadow,transform] duration-180 ease-out motion-reduce:duration-0 motion-reduce:transition-none ${progressStepClasses(step.state)}`}
        >
          <span
            aria-hidden="true"
            className={`inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[9px] ${markerClass}`}
          >
            {progressStepMarker(step.state, index)}
          </span>
          <span>
            <StageTitle step={step} />
          </span>
          {step.workflow === null ? null : <span className="font-medium">{step.workflow}</span>}
          {step.reviews === null ? null : (
            <span className="text-muted-foreground">{step.reviews}</span>
          )}
          <StageTimer step={step} />
          {isLast ? null : <FusionNextArrow />}
        </div>
      </StageBeam>
    </li>
  );
}

function FusionProgressFlowStage({
  step,
  terminal,
  style,
}: {
  step: TimedStage;
  terminal: boolean;
  style: CSSProperties;
}) {
  const active = step.state === "active";
  const detail = step.workflow ?? step.reviews;
  return (
    <li
      data-state={step.state}
      aria-current={active ? "step" : undefined}
      style={style}
      className="fusion-flow-node"
    >
      <StageBeam active={step.shimmering}>
        <div
          data-stage={step.id}
          data-shimmer={step.shimmering || undefined}
          className={`fusion-flow-card ${progressStepClasses(step.state)}`}
        >
          <span
            aria-hidden="true"
            className={`fusion-flow-marker ${progressMarkerClass(step.state, terminal)}`}
          >
            {step.state === "complete" ? "✓" : step.state === "failed" ? "!" : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-semibold">
              <StageTitle step={step} />
            </span>
            {detail === null ? null : (
              <span className="block truncate text-muted-foreground">{detail}</span>
            )}
            <span className="sr-only">{progressStepStateLabel(step.state)}</span>
          </span>
          <StageTimer step={step} />
        </div>
      </StageBeam>
    </li>
  );
}

function progressMarkerClass(state: ProgressStepState, terminal: boolean) {
  if (state !== "active") return "bg-background/70";
  return `${terminal ? "bg-muted-foreground" : "bg-primary"} text-primary-foreground`;
}

function progressStepStateLabel(state: ProgressStepState) {
  if (state === "active") return "Current";
  if (state === "complete") return "Complete";
  if (state === "failed") return "Failed";
  if (state === "skipped") return "Skipped";
  if (state === "cancelled") return "Cancelled";
  return "Upcoming";
}

function progressStepMarker(state: ProgressStepState, index: number) {
  if (state === "complete") return "✓";
  if (state === "failed") return "!";
  return index + 1;
}

function FusionNextArrow() {
  return (
    <svg aria-hidden="true" viewBox="0 0 8 8" className="ml-1 size-2 shrink-0 opacity-50">
      <path d="m2 1 3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

export function FusionProgressRowView({
  threadId,
  state,
  error,
  pending,
  onModeChange,
  now,
  diagramRef,
  reducedMotion,
}: {
  threadId: string | null;
  state: FusionThreadState | null;
  error: string | null;
  pending: boolean;
  onModeChange: (mode: FusionProgressMode) => void;
  now?: number;
  diagramRef?: React.Ref<HTMLDivElement>;
  reducedMotion?: boolean;
}) {
  if (threadId === null || state === null || !state.enabled) return null;
  const run = state.run;
  return (
    <div className="flex min-w-0 items-start gap-2 px-3 py-1.5" aria-busy={pending}>
      <div className="min-w-0 flex-1">
        {run === null ? null : (
          <FusionProgressRail
            run={run}
            pattern={run.pattern}
            enabled={state.enabled}
            mode={state.progressMode}
            now={now}
            diagramRef={diagramRef}
            reducedMotion={reducedMotion}
          />
        )}
        {error === null ? null : (
          <p role="alert" className="mt-1 text-xs text-destructive">
            Could not update Fusion progress view: {error}
          </p>
        )}
      </div>
      <FusionProgressModeToggle
        mode={state.progressMode}
        disabled={pending}
        onChange={onModeChange}
      />
    </div>
  );
}

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(notify: () => void) {
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

function getReducedMotion() {
  return window.matchMedia(reducedMotionQuery).matches;
}

function FusionProgressRow() {
  const { threadId } = useBbContext();
  const { rpc, state, error, pending, update } = useThreadState(threadId, false);
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => true);
  const run = state?.enabled === true ? state.run : null;
  const diagramRef = useRef<HTMLDivElement>(null);
  const pendingRunId = useRef<string | null>(null);
  const runId = run?.id ?? null;
  const awaitingRoute = run !== null && run.phase === "routing" && routeIsUnresolved(run);
  useLayoutEffect(() => {
    if (diagramRef.current !== null) {
      if (runId !== null && pendingRunId.current === runId) {
        diagramRef.current.dataset.reveal = "true";
      } else {
        delete diagramRef.current.dataset.reveal;
      }
    }
    pendingRunId.current = awaitingRoute ? runId : null;
  }, [threadId, runId, awaitingRoute]);
  const startedAt =
    run === null || run.completionConfirmed || run.phase === "failed" || run.phase === "cancelled"
      ? null
      : Date.parse(run.startedAt);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === null) return;
    const tick = () => setNow(Date.now());
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [startedAt]);
  const setMode = (mode: FusionProgressMode) =>
    update((currentThreadId) =>
      rpc.call("fusion_set_progress_mode", { threadId: currentThreadId, mode })
    );
  return (
    <FusionProgressRowView
      threadId={threadId}
      state={state}
      error={error}
      pending={pending}
      now={now}
      diagramRef={diagramRef}
      reducedMotion={reducedMotion}
      onModeChange={(mode) => {
        void setMode(mode).catch(() => undefined);
      }}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "routing-defaults",
    title: "New thread defaults",
    description:
      "Choose the Provider Hub profile for direct Decisions calls and BB provider/models for worker threads. Fusion remains off until enabled per thread.",
    component: FusionDefaultsSettings,
  });
  app.slots.experimental_tab({
    id: "fusion-setup",
    title: "Fusion setup",
    icon: "SlidersHorizontal",
    context: { kind: "thread" },
    availability: "action",
    params: {},
    component: FusionSetupPage,
  });
  app.composer.customize({
    id: "fusion-controls",
    scopes: ["thread"],
    actions: [{ id: "fusion-toggle", component: FusionComposerAction }],
  });
  app.slots.experimental_threadHeaderRow({
    id: "fusion-progress",
    component: FusionProgressRow,
  });
});
