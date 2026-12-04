import { z } from "zod";

export const fusionPatternSchema = z.enum(["single", "cascade", "critique"]);
export type FusionPattern = z.infer<typeof fusionPatternSchema>;
export const CASCADE_JUDGE_LIMIT = 3;
export const critiqueReviewers = [
  {
    label: "Correctness",
    instruction: "Check correctness, factual support, and internal consistency.",
  },
  {
    label: "Coverage",
    instruction:
      "Check whether the response fully addresses the request and handles important edge cases.",
  },
  {
    label: "Clarity",
    instruction: "Check clarity, assumptions, and whether a user could act on the response safely.",
  },
] as const;
export const fusionProgressModeSchema = z.enum(["compact", "flow"]);
export type FusionProgressMode = z.infer<typeof fusionProgressModeSchema>;

export const workerRoles = [
  "single",
  "cascadeDraft",
  "cascadeRepair",
  "critiquePrimary",
  "critiqueCritic",
] as const;
export const workerRoleSchema = z.enum(workerRoles);
export type WorkerRole = z.infer<typeof workerRoleSchema>;
export const workerHarnessSelectionSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().min(1),
  serviceTier: z.string().optional(),
});
export type WorkerHarnessSelection = z.infer<typeof workerHarnessSelectionSchema>;
export type WorkerHarnesses = Record<WorkerRole, WorkerHarnessSelection | null>;
export type LegacyTierChoices = Record<LegacyTierRole, string | null>;
type LegacyTierRole =
  | "route"
  | "single"
  | "cascadeDraft"
  | "cascadeJudge"
  | "cascadeRepair"
  | "critiquePrimary"
  | "critiqueCritic";
const legacyTierRoles = [
  "route",
  "single",
  "cascadeDraft",
  "cascadeJudge",
  "cascadeRepair",
  "critiquePrimary",
  "critiqueCritic",
] as const;
const legacyTierChoicesSchema = z.object(
  Object.fromEntries(legacyTierRoles.map((role) => [role, z.string().nullable()])) as Record<
    LegacyTierRole,
    z.ZodNullable<z.ZodString>
  >
);
export const legacyWorkerTierIdsSchema = z.object(
  Object.fromEntries(workerRoles.map((role) => [role, z.string().nullable()])) as Record<
    WorkerRole,
    z.ZodNullable<z.ZodString>
  >
);
export type LegacyWorkerTierIds = z.infer<typeof legacyWorkerTierIdsSchema>;

export const requiredWorkerRolesByPattern: Record<FusionPattern, readonly WorkerRole[]> = {
  single: ["single"],
  cascade: ["cascadeDraft", "cascadeRepair"],
  critique: ["critiquePrimary", "critiqueCritic"],
};

export function routableFusionPatterns(
  workerHarnesses: WorkerHarnesses,
  cascadeJudgeTierId: string | null,
  availableDecisionTierIds?: ReadonlySet<string>
): FusionPattern[] {
  return (["single", "cascade", "critique"] as const).filter((pattern) => {
    if (!requiredWorkerRolesByPattern[pattern].every((role) => workerHarnesses[role] !== null))
      return false;
    if (pattern !== "cascade") return true;
    return (
      cascadeJudgeTierId !== null &&
      (availableDecisionTierIds === undefined || availableDecisionTierIds.has(cascadeJudgeTierId))
    );
  });
}

export const childRoleSchema = z.enum([
  "single",
  "cascadeDraft",
  "cascadeRepair",
  "critiquePrimary",
  "critiqueCritic",
]);
export type ChildRole = z.infer<typeof childRoleSchema>;

export const fusionEventSchema = z.enum([
  "draft_started",
  "draft_completed",
  "judge_accepted",
  "judge_escalated",
  "judge_limit_reached",
  "repair_completed",
  "critiques_completed",
  "revision_completed",
  "cancel",
  "fail",
]);
export type FusionEvent = z.infer<typeof fusionEventSchema>;

export const childReceiptSchema = z.object({
  id: z.string().min(1),
  role: childRoleSchema,
  index: z.number().int().nonnegative(),
  childThreadId: z.string().min(1),
  summary: z.string().max(30_000),
  capturedAt: z.string().datetime(),
});
const routeDecisionSchema = z.object({
  role: z.literal("route"),
  choice: fusionPatternSchema,
  confidence: z.number().min(0).max(1),
});
const cascadeJudgeDecisionSchema = z.object({
  role: z.literal("cascadeJudge"),
  pass: z.number().int().min(1).max(CASCADE_JUDGE_LIMIT),
  choice: z.enum(["accept", "escalate"]),
  confidence: z.number().min(0).max(1),
});
export const fusionDecisionSchema = z.discriminatedUnion("role", [
  routeDecisionSchema,
  cascadeJudgeDecisionSchema,
]);
export type CascadeJudgeDecision = z.infer<typeof cascadeJudgeDecisionSchema>;

export const workerHarnessesSchema = z.object(
  Object.fromEntries(
    workerRoles.map((role) => [role, workerHarnessSelectionSchema.nullable()])
  ) as Record<WorkerRole, z.ZodNullable<typeof workerHarnessSelectionSchema>>
);

export const emptyWorkerHarnesses = (): WorkerHarnesses =>
  Object.fromEntries(workerRoles.map((role) => [role, null])) as WorkerHarnesses;

export const emptyLegacyWorkerTierIds = (): LegacyWorkerTierIds =>
  Object.fromEntries(workerRoles.map((role) => [role, null])) as LegacyWorkerTierIds;

const commonRunBase = {
  id: z.string().min(1),
  prompt: z.string().max(65_536),
  phase: z.string().min(1),
  startedAt: z.string().datetime(),
  childThreadIds: z.array(z.string()),
  childRoles: z.array(
    z.object({
      childThreadId: z.string(),
      role: childRoleSchema,
      index: z.number().int().nonnegative(),
      spawnedAt: z.string().datetime().optional(),
    })
  ),
  appliedEvents: z.array(z.string().min(1)),
  decisions: z.array(fusionDecisionSchema),
  receipts: z.array(childReceiptSchema),
  completionConfirmed: z.boolean(),
};

const currentRunBase = {
  ...commonRunBase,
  timing: z
    .object({
      enteredAt: z.number().int().nonnegative().nullable(),
      elapsedMs: z.record(z.string(), z.number().int().nonnegative()),
    })
    .optional(),
  replyDispatched: z.boolean().default(false),
  routeSelection: z
    .object({
      kind: z.enum(["manual", "only-eligible", "decisions", "fallback"]),
      eligible: z.array(fusionPatternSchema),
    })
    .optional(),
  automaticRouting: z.boolean(),
  routeDecisionTierId: z.string().nullable(),
  cascadeJudgeTierId: z.string().nullable(),
  workerHarnesses: workerHarnessesSchema,
  legacyTierChoices: legacyTierChoicesSchema.optional(),
};

export const fusionRunSchema = z.discriminatedUnion("pattern", [
  z.object({
    ...currentRunBase,
    pattern: z.literal("single"),
    phase: z.enum(["routing", "drafting", "ready", "cancelled", "failed"]),
  }),
  z.object({
    ...currentRunBase,
    pattern: z.literal("cascade"),
    phase: z.enum(["routing", "drafting", "judging", "repairing", "ready", "cancelled", "failed"]),
    cascadeJudgePass: z.number().int().min(0).max(CASCADE_JUDGE_LIMIT),
    cascadeOutcome: z.enum(["accepted", "limit"]).nullable(),
  }),
  z.object({
    ...currentRunBase,
    pattern: z.literal("critique"),
    phase: z.enum([
      "routing",
      "drafting",
      "critiquing",
      "revising",
      "ready",
      "cancelled",
      "failed",
    ]),
  }),
]);
export type FusionRun = z.infer<typeof fusionRunSchema>;

const legacyRunBase = { ...commonRunBase, tierChoices: legacyTierChoicesSchema };
export const legacyFusionRunSchema = z.discriminatedUnion("pattern", [
  z.object({
    ...legacyRunBase,
    pattern: z.literal("single"),
    phase: z.enum(["routing", "drafting", "ready", "cancelled", "failed"]),
  }),
  z.object({
    ...legacyRunBase,
    pattern: z.literal("cascade"),
    phase: z.enum(["routing", "drafting", "judging", "repairing", "ready", "cancelled", "failed"]),
    cascadeJudgePass: z.number().int().min(0).max(CASCADE_JUDGE_LIMIT),
    cascadeOutcome: z.enum(["accepted", "limit"]).nullable(),
  }),
  z.object({
    ...legacyRunBase,
    pattern: z.literal("critique"),
    phase: z.enum([
      "routing",
      "drafting",
      "critiquing",
      "revising",
      "ready",
      "cancelled",
      "failed",
    ]),
  }),
]);

const currentSettingsBase = {
  automaticRouting: z.boolean(),
  routeDecisionTierId: z.string().nullable(),
  cascadeJudgeTierId: z.string().nullable(),
  workerHarnesses: workerHarnessesSchema,
  legacyWorkerTierIds: legacyWorkerTierIdsSchema,
};

export const fusionThreadStateSchema = z.object({
  enabled: z.boolean(),
  nextPattern: fusionPatternSchema,
  progressMode: fusionProgressModeSchema.default("compact"),
  ...currentSettingsBase,
  run: fusionRunSchema.nullable(),
});
export type FusionThreadState = z.infer<typeof fusionThreadStateSchema>;
export const fusionDefaultsSchema = z.object({
  pattern: fusionPatternSchema,
  ...currentSettingsBase,
});
export type FusionDefaults = z.infer<typeof fusionDefaultsSchema>;

export const legacyFusionThreadStateSchema = z.object({
  enabled: z.boolean(),
  nextPattern: fusionPatternSchema,
  progressMode: fusionProgressModeSchema.default("compact"),
  tierChoices: legacyTierChoicesSchema,
  run: legacyFusionRunSchema.nullable(),
});
export const legacyFusionDefaultsSchema = z.object({
  pattern: fusionPatternSchema,
  tierChoices: legacyTierChoicesSchema,
});

function splitLegacyTierChoices(tierChoices: LegacyTierChoices) {
  return {
    automaticRouting: tierChoices.route !== null,
    routeDecisionTierId: tierChoices.route,
    cascadeJudgeTierId: tierChoices.cascadeJudge,
    workerHarnesses: emptyWorkerHarnesses(),
    legacyWorkerTierIds: {
      single: tierChoices.single,
      cascadeDraft: tierChoices.cascadeDraft,
      cascadeRepair: tierChoices.cascadeRepair,
      critiquePrimary: tierChoices.critiquePrimary,
      critiqueCritic: tierChoices.critiqueCritic,
    },
  };
}

export function migrateLegacyFusionDefaults(
  legacy: z.infer<typeof legacyFusionDefaultsSchema>
): FusionDefaults {
  return fusionDefaultsSchema.parse({
    pattern: legacy.pattern,
    ...splitLegacyTierChoices(legacy.tierChoices),
  });
}

function migrateLegacyRun(legacy: z.infer<typeof legacyFusionRunSchema>): FusionRun {
  return fusionRunSchema.parse({
    ...legacy,
    ...splitLegacyTierChoices(legacy.tierChoices),
    legacyTierChoices: legacy.tierChoices,
  });
}

export function migrateLegacyFusionThreadState(
  legacy: z.infer<typeof legacyFusionThreadStateSchema>
): FusionThreadState {
  return fusionThreadStateSchema.parse({
    enabled: legacy.enabled,
    nextPattern: legacy.nextPattern,
    progressMode: legacy.progressMode,
    ...splitLegacyTierChoices(legacy.tierChoices),
    run: legacy.run === null ? null : migrateLegacyRun(legacy.run),
  });
}

export const defaultFusionDefaults = (
  defaultHarness: WorkerHarnessSelection | null = null,
  decisionTierId: string | null = null
): FusionDefaults => ({
  pattern: "single",
  automaticRouting: true,
  routeDecisionTierId: decisionTierId,
  cascadeJudgeTierId: decisionTierId,
  workerHarnesses:
    defaultHarness === null
      ? emptyWorkerHarnesses()
      : (Object.fromEntries(
          workerRoles.map((role) => [role, { ...defaultHarness }])
        ) as WorkerHarnesses),
  legacyWorkerTierIds: emptyLegacyWorkerTierIds(),
});

export function effectiveDecisionTierId(
  selectedId: string | null,
  defaultedIds: readonly string[],
  liveTierIds: ReadonlySet<string>
): string | null {
  if (selectedId !== null) return selectedId;
  return defaultedIds.find((id) => liveTierIds.has(id)) ?? null;
}

export const defaultThreadState = (
  defaults: FusionDefaults = defaultFusionDefaults()
): FusionThreadState => ({
  enabled: false,
  nextPattern: defaults.pattern,
  progressMode: "compact",
  ...defaults,
  workerHarnesses: { ...defaults.workerHarnesses },
  legacyWorkerTierIds: { ...defaults.legacyWorkerTierIds },
  run: null,
});

export function createRun(
  pattern: FusionPattern,
  id: string,
  settings: Pick<
    FusionDefaults,
    "automaticRouting" | "routeDecisionTierId" | "cascadeJudgeTierId" | "workerHarnesses"
  >,
  prompt = "",
  startedAt = new Date().toISOString()
): FusionRun {
  const common = {
    id,
    prompt,
    phase: "routing" as const,
    startedAt,
    timing: { enteredAt: Date.parse(startedAt), elapsedMs: {} },
    ...settings,
    workerHarnesses: { ...settings.workerHarnesses },
    childThreadIds: [],
    childRoles: [],
    appliedEvents: [],
    decisions: [],
    receipts: [],
    completionConfirmed: false,
  };
  if (pattern === "cascade") {
    return fusionRunSchema.parse({
      ...common,
      pattern,
      cascadeJudgePass: 0,
      cascadeOutcome: null,
    });
  }
  return fusionRunSchema.parse({ ...common, pattern });
}

export function recordCascadeJudgeDecision(
  run: FusionRun,
  decision: CascadeJudgeDecision
): FusionRun {
  const parsed = cascadeJudgeDecisionSchema.parse(decision);
  if (run.pattern !== "cascade" || run.phase !== "judging") {
    throw new Error("Cascade judge decisions require an active judge stage.");
  }
  const existing = run.decisions.find(
    (item) => item.role === "cascadeJudge" && item.pass === parsed.pass
  );
  if (existing !== undefined) {
    if (existing.choice === parsed.choice) return run;
    throw new Error("Cascade judge pass already has a different decision.");
  }
  if (parsed.pass !== run.cascadeJudgePass + 1) {
    throw new Error("Cascade judge passes must be recorded in order.");
  }
  return fusionRunSchema.parse({
    ...run,
    cascadeJudgePass: parsed.pass,
    decisions: [...run.decisions, parsed],
  });
}

function endPhase(run: FusionRun, now: number, enteredAt: number | null): FusionRun["timing"] {
  const start =
    run.timing?.enteredAt ?? (run.phase === "routing" ? Date.parse(run.startedAt) : null);
  const elapsedMs = { ...run.timing?.elapsedMs };
  if (start !== null) {
    elapsedMs[run.phase] = (elapsedMs[run.phase] ?? 0) + Math.max(0, now - start);
  }
  return { enteredAt, elapsedMs };
}

export function transitionRun(
  run: FusionRun,
  event: FusionEvent,
  pass?: number,
  now = Date.now()
): FusionRun | null {
  const eventKey = pass === undefined ? event : `${event}:${pass}`;
  if (run.appliedEvents.includes(eventKey)) return run;
  if (isTerminalRun(run)) return null;
  if (!cascadeTransitionIsValid(run, event, pass)) return null;
  const nextPhase = nextPhaseForEvent(run, event);
  if (nextPhase === null) return null;
  return fusionRunSchema.parse({
    ...run,
    phase: nextPhase,
    timing: endPhase(run, now, nextPhase === "cancelled" || nextPhase === "failed" ? null : now),
    appliedEvents: [...run.appliedEvents, eventKey],
    ...cascadeOutcomeUpdate(run, event),
  });
}

export function confirmRun(run: FusionRun, now = Date.now()): FusionRun {
  if (run.completionConfirmed) return run;
  const finished =
    run.pattern === "critique" && run.phase === "revising"
      ? transitionRun(run, "revision_completed", undefined, now)
      : run;
  if (finished?.phase !== "ready") throw new Error("The Fusion run is not ready to complete.");
  return fusionRunSchema.parse({
    ...finished,
    timing: endPhase(finished, now, null),
    completionConfirmed: true,
  });
}

function nextPhaseForEvent(run: FusionRun, event: FusionEvent): string | null {
  if (event === "cancel") return "cancelled";
  if (event === "fail") return "failed";
  return phaseTransitions[run.pattern][`${run.phase}:${event}`] ?? null;
}

function cascadeOutcomeUpdate(run: FusionRun, event: FusionEvent) {
  if (run.pattern !== "cascade") return {};
  if (event === "judge_accepted") return { cascadeOutcome: "accepted" as const };
  if (event === "judge_limit_reached") return { cascadeOutcome: "limit" as const };
  return { cascadeOutcome: run.cascadeOutcome };
}

function cascadeTransitionIsValid(run: FusionRun, event: FusionEvent, pass?: number): boolean {
  if (
    event !== "judge_accepted" &&
    event !== "judge_escalated" &&
    event !== "judge_limit_reached" &&
    event !== "repair_completed"
  ) {
    return true;
  }
  if (run.pattern !== "cascade" || pass !== run.cascadeJudgePass) return false;
  const decision = run.decisions.find((item) => item.role === "cascadeJudge" && item.pass === pass);
  if (decision === undefined) return false;
  if (event === "judge_accepted") return decision.choice === "accept";
  if (event === "judge_escalated") {
    return decision.choice === "escalate" && pass < CASCADE_JUDGE_LIMIT;
  }
  if (event === "judge_limit_reached") {
    return decision.choice === "escalate" && pass === CASCADE_JUDGE_LIMIT;
  }
  return (
    decision.choice === "escalate" &&
    run.receipts.some((receipt) => receipt.role === "cascadeRepair" && receipt.index === pass)
  );
}

const phaseTransitions: Record<FusionPattern, Record<string, string>> = {
  single: {
    "routing:draft_started": "drafting",
    "drafting:draft_completed": "ready",
  },
  cascade: {
    "routing:draft_started": "drafting",
    "drafting:draft_completed": "judging",
    "judging:judge_accepted": "ready",
    "judging:judge_escalated": "repairing",
    "judging:judge_limit_reached": "ready",
    "repairing:repair_completed": "judging",
  },
  critique: {
    "routing:draft_started": "drafting",
    "drafting:draft_completed": "critiquing",
    "critiquing:critiques_completed": "revising",
    "revising:revision_completed": "ready",
  },
};

export function phaseLabel(run: FusionRun): string {
  switch (run.phase) {
    case "routing":
      return "Choosing a route";
    case "drafting":
      return "Drafting";
    case "judging":
      return "Cascade review";
    case "repairing":
      return "Repairing draft";
    case "critiquing":
      return "Collecting critiques";
    case "revising":
      return "Revising from feedback";
    case "ready":
      return "Ready for visible answer";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Stopped with an error";
  }
}

export type ProgressStepState =
  | "upcoming"
  | "active"
  | "complete"
  | "skipped"
  | "failed"
  | "cancelled";
export type FusionProgressStep = {
  id: string;
  label: string;
  state: ProgressStepState;
  visits: number;
};
export type FusionProgressModel = {
  stage: string;
  nextStep: string;
  cycleLabel: string | null;
  summary: string;
  terminal: boolean;
  loop: boolean;
  steps: FusionProgressStep[];
};

function isTerminalPhase(phase: FusionRun["phase"]): boolean {
  return phase === "ready" || phase === "cancelled" || phase === "failed";
}

export function isTerminalRun(run: FusionRun): boolean {
  return isTerminalPhase(run.phase);
}

function interruptedStage(run: FusionRun): string {
  const previous = run.appliedEvents.at(-2) ?? "";
  if (run.pattern === "single") return previous === "draft_started" ? "draft" : "route";
  if (run.pattern === "cascade") {
    if (previous === "draft_started") return "draft";
    if (previous === "draft_completed" || previous.startsWith("repair_completed:")) return "judge";
    if (previous.startsWith("judge_escalated:")) return "repair";
    return "route";
  }
  if (previous === "draft_started") return "draft";
  if (previous === "draft_completed") return "critique";
  if (previous === "critiques_completed") return "revision";
  return "route";
}

function stepState(
  id: string,
  current: string | null,
  completed: ReadonlySet<string>,
  terminal: "failed" | "cancelled" | null,
  skipped: ReadonlySet<string> = new Set()
): ProgressStepState {
  if (id === current && terminal !== null) return terminal;
  if (id === current) return "active";
  if (completed.has(id)) return "complete";
  if (skipped.has(id)) return "skipped";
  return "upcoming";
}

function makeProgressSteps(
  labels: readonly { id: string; label: string }[],
  current: string,
  completed: ReadonlySet<string>,
  run: FusionRun,
  skipped: ReadonlySet<string> = new Set()
): FusionProgressStep[] {
  const terminal = run.phase === "failed" || run.phase === "cancelled" ? run.phase : null;
  const visits: Record<string, number> = { routing: 1 };
  let phase = "routing";
  for (const event of run.appliedEvents) {
    const next = phaseTransitions[run.pattern][`${phase}:${event.split(":")[0]}`];
    if (next === undefined) break;
    phase = next;
    visits[phase] = (visits[phase] ?? 0) + 1;
  }
  return labels.map(({ id, label }) => ({
    id,
    label,
    state: stepState(id, run.completionConfirmed ? null : current, completed, terminal, skipped),
    visits: visits[phaseForStage[id] ?? ""] ?? 0,
  }));
}

type CascadeBranch = "repair" | "return" | "outcome";

export function cascadeFlowPath(run: Extract<FusionRun, { pattern: "cascade" }> | null) {
  const traversed = new Set<CascadeBranch>();
  let last: CascadeBranch | null = null;
  for (const event of run?.appliedEvents ?? []) {
    if (event.startsWith("judge_escalated:")) last = "repair";
    else if (event.startsWith("repair_completed:")) last = "return";
    else if (event.startsWith("judge_accepted:") || event.startsWith("judge_limit_reached:"))
      last = "outcome";
    else continue;
    traversed.add(last);
  }
  const state = (branch: CascadeBranch): ProgressStepState =>
    last === branch ? "active" : traversed.has(branch) ? "complete" : "upcoming";
  return { last, state };
}

function cascadeJudgeDecisions(
  run: Extract<FusionRun, { pattern: "cascade" }>
): CascadeJudgeDecision[] {
  return run.decisions.filter(
    (decision): decision is CascadeJudgeDecision => decision.role === "cascadeJudge"
  );
}

function latestCascadeDecision(
  run: Extract<FusionRun, { pattern: "cascade" }>
): CascadeJudgeDecision | undefined {
  return cascadeJudgeDecisions(run).reduce<CascadeJudgeDecision | undefined>(
    (latest, decision) => (latest === undefined || decision.pass > latest.pass ? decision : latest),
    undefined
  );
}

export function fusionProgressModel(run: FusionRun): FusionProgressModel {
  switch (run.pattern) {
    case "single":
      return singleProgressModel(run);
    case "cascade":
      return cascadeProgressModel(run);
    case "critique":
      return critiqueProgressModel(run);
  }
}

const phaseForStage: Readonly<Record<string, FusionRun["phase"]>> = {
  route: "routing",
  draft: "drafting",
  judge: "judging",
  repair: "repairing",
  critique: "critiquing",
  revision: "revising",
  outcome: "ready",
  answer: "ready",
};

export function fusionStageElapsedSeconds(
  run: FusionRun,
  step: FusionProgressStep,
  now: number
): number | null {
  const phase = phaseForStage[step.id];
  if (phase === undefined) return null;
  const recorded = run.timing?.elapsedMs[phase];
  const startedAt =
    step.state === "active"
      ? (run.timing?.enteredAt ?? (phase === "routing" ? Date.parse(run.startedAt) : null))
      : null;
  if (startedAt === null && recorded === undefined) return null;
  return Math.floor(
    ((recorded ?? 0) + (startedAt === null ? 0 : Math.max(0, now - startedAt))) / 1000
  );
}

function completedRoute(run: FusionRun): boolean {
  return run.appliedEvents.includes("draft_started");
}

function terminalNextStep(run: FusionRun): string {
  return run.phase === "ready" && !run.completionConfirmed
    ? "Visible agent answer"
    : "No next step";
}

function singleProgressModel(run: Extract<FusionRun, { pattern: "single" }>): FusionProgressModel {
  const terminal = isTerminalPhase(run.phase);
  const current = terminal
    ? run.phase === "ready"
      ? "answer"
      : interruptedStage(run)
    : run.phase === "routing"
      ? "route"
      : "draft";
  const completed = new Set<string>();
  if (completedRoute(run)) completed.add("route");
  if (run.appliedEvents.includes("draft_completed")) completed.add("draft");
  if (run.completionConfirmed) completed.add("answer");
  const stage = singleStage(run);
  const nextStep = singleNextStep(run);
  return makeProgressModel(
    "Single",
    stage,
    nextStep,
    null,
    terminal,
    false,
    makeProgressSteps(
      [
        { id: "route", label: "Route" },
        { id: "draft", label: "Draft" },
        { id: "answer", label: "Answer" },
      ],
      current,
      completed,
      run
    )
  );
}

function singleStage(run: Extract<FusionRun, { pattern: "single" }>): string {
  switch (run.phase) {
    case "routing":
      return "Choosing route";
    case "drafting":
      return "Draft";
    case "ready":
      return run.completionConfirmed ? "Complete" : "Ready";
    default:
      return phaseLabel(run);
  }
}

function singleNextStep(run: Extract<FusionRun, { pattern: "single" }>): string {
  if (run.phase === "routing") return "Draft";
  if (run.phase === "drafting") return "Visible answer";
  return terminalNextStep(run);
}

function cascadeJudgePass(run: Extract<FusionRun, { pattern: "cascade" }>): number {
  const decision = latestCascadeDecision(run);
  const applied =
    decision !== undefined && run.appliedEvents.includes(cascadeJudgeEventKey(decision));
  const repaired = run.receipts.some(
    (receipt) => receipt.role === "cascadeRepair" && receipt.index === decision?.pass
  );
  if (run.phase === "judging" && decision?.pass === run.cascadeJudgePass && !applied && !repaired) {
    return decision.pass;
  }
  return Math.min(run.cascadeJudgePass + (run.phase === "repairing" ? 0 : 1), CASCADE_JUDGE_LIMIT);
}

function cascadeJudgeEventKey(decision: CascadeJudgeDecision): string {
  const event =
    decision.choice === "accept"
      ? "judge_accepted"
      : decision.pass === CASCADE_JUDGE_LIMIT
        ? "judge_limit_reached"
        : "judge_escalated";
  return `${event}:${decision.pass}`;
}

function cascadeCurrentStage(run: Extract<FusionRun, { pattern: "cascade" }>): string {
  if (isTerminalPhase(run.phase)) return run.phase === "ready" ? "outcome" : interruptedStage(run);
  switch (run.phase) {
    case "routing":
      return "route";
    case "drafting":
      return "draft";
    case "judging":
      return "judge";
    case "repairing":
      return "repair";
    default:
      return interruptedStage(run);
  }
}

function cascadeStage(run: Extract<FusionRun, { pattern: "cascade" }>, pass: number): string {
  switch (run.phase) {
    case "routing":
      return "Choosing route";
    case "drafting":
      return "Draft";
    case "judging":
      return `Judge pass ${pass}/3`;
    case "repairing":
      return `Repair cycle ${run.cascadeJudgePass}`;
    case "ready":
      return run.cascadeOutcome === "limit" ? "Escalation limit" : "Accepted";
    default:
      return phaseLabel(run);
  }
}

function cascadeCycleLabel(run: Extract<FusionRun, { pattern: "cascade" }>, pass: number): string {
  if (run.phase === "repairing") {
    return `Repair cycle ${run.cascadeJudgePass}/2 · Judge pass ${run.cascadeJudgePass}/3`;
  }
  if (run.phase === "ready") {
    const outcome = run.cascadeOutcome === "limit" ? "Escalation limit" : "Accepted";
    return `${outcome} · ${run.cascadeJudgePass}/3 judge passes`;
  }
  return `Judge pass ${pass}/3`;
}

function cascadeNextStep(run: Extract<FusionRun, { pattern: "cascade" }>, pass: number): string {
  if (run.phase === "routing") return "Draft";
  if (run.phase === "drafting") return "Judge pass 1";
  if (run.phase === "repairing") return `Judge pass ${run.cascadeJudgePass + 1}`;
  if (run.phase !== "judging") return terminalNextStep(run);
  const decision = run.decisions.find(
    (item): item is CascadeJudgeDecision =>
      item.role === "cascadeJudge" && item.pass === run.cascadeJudgePass
  );
  const applied =
    decision !== undefined && run.appliedEvents.includes(cascadeJudgeEventKey(decision));
  if (applied || decision === undefined) return `Judge decision · pass ${pass}`;
  if (decision.choice === "accept") return "Visible answer";
  return decision.pass === CASCADE_JUDGE_LIMIT
    ? "Escalation limit"
    : `Repair cycle ${decision.pass}`;
}

function cascadeCompletedSteps(run: Extract<FusionRun, { pattern: "cascade" }>): Set<string> {
  const completed = new Set<string>();
  if (completedRoute(run)) completed.add("route");
  if (run.appliedEvents.includes("draft_completed")) completed.add("draft");
  if (
    run.decisions.some(
      (decision) =>
        decision.role === "cascadeJudge" &&
        run.appliedEvents.includes(cascadeJudgeEventKey(decision))
    )
  ) {
    completed.add("judge");
  }
  if (run.receipts.some((receipt) => receipt.role === "cascadeRepair")) completed.add("repair");
  if (run.completionConfirmed) completed.add("outcome");
  return completed;
}

function cascadeProgressModel(
  run: Extract<FusionRun, { pattern: "cascade" }>
): FusionProgressModel {
  const terminal = isTerminalPhase(run.phase);
  const pass = cascadeJudgePass(run);
  const stage = cascadeStage(run, pass);
  const cycleLabel = cascadeCycleLabel(run, pass);
  const nextStep = cascadeNextStep(run, pass);
  const skipped = new Set<string>();
  if (run.phase === "ready" && run.cascadeJudgePass === 1 && run.cascadeOutcome === "accepted") {
    skipped.add("repair");
  }
  return makeProgressModel(
    "Cascade",
    stage,
    nextStep,
    cycleLabel,
    terminal,
    true,
    makeProgressSteps(
      [
        { id: "route", label: "Route" },
        { id: "draft", label: "Draft" },
        { id: "judge", label: "Judge" },
        { id: "repair", label: "Repair" },
        { id: "outcome", label: "Outcome" },
      ],
      cascadeCurrentStage(run),
      cascadeCompletedSteps(run),
      run,
      skipped
    )
  );
}

function critiqueProgressModel(
  run: Extract<FusionRun, { pattern: "critique" }>
): FusionProgressModel {
  const terminal = isTerminalPhase(run.phase);
  const current = critiqueCurrentStage(run, terminal);
  const critiqueCount = run.receipts.filter((receipt) => receipt.role === "critiqueCritic").length;
  const completed = critiqueCompletedSteps(run);
  const stage = critiqueStage(run, critiqueCount);
  const nextStep = critiqueNextStep(run);
  const cycleLabel = run.phase === "critiquing" ? `${critiqueCount}/3 critiques` : null;
  return makeProgressModel(
    "Critique",
    stage,
    nextStep,
    cycleLabel,
    terminal,
    false,
    makeProgressSteps(
      [
        { id: "route", label: "Route" },
        { id: "draft", label: "Draft" },
        { id: "critique", label: "Critique" },
        { id: "revision", label: "Revise" },
        { id: "answer", label: "Answer" },
      ],
      current,
      completed,
      run
    )
  );
}

function critiqueCurrentStage(
  run: Extract<FusionRun, { pattern: "critique" }>,
  terminal: boolean
): string {
  if (terminal) return run.phase === "ready" ? "answer" : interruptedStage(run);
  switch (run.phase) {
    case "routing":
      return "route";
    case "drafting":
      return "draft";
    case "critiquing":
      return "critique";
    default:
      return "revision";
  }
}

function critiqueCompletedSteps(run: Extract<FusionRun, { pattern: "critique" }>): Set<string> {
  const completed = new Set<string>();
  if (completedRoute(run)) completed.add("route");
  if (run.appliedEvents.includes("draft_completed")) completed.add("draft");
  if (run.appliedEvents.includes("critiques_completed")) completed.add("critique");
  if (run.phase === "ready") completed.add("revision");
  if (run.completionConfirmed) completed.add("answer");
  return completed;
}

function critiqueStage(run: Extract<FusionRun, { pattern: "critique" }>, count: number): string {
  switch (run.phase) {
    case "routing":
      return "Choosing route";
    case "drafting":
      return "Draft";
    case "critiquing":
      return `Critiques ${count}/3`;
    case "revising":
      return "Revision";
    case "ready":
      return run.completionConfirmed ? "Complete" : "Ready";
    default:
      return phaseLabel(run);
  }
}

function critiqueNextStep(run: Extract<FusionRun, { pattern: "critique" }>): string {
  switch (run.phase) {
    case "routing":
      return "Draft";
    case "drafting":
      return "Three parallel critiques";
    case "critiquing":
      return "Revision";
    case "revising":
      return "Visible agent answer";
    default:
      return terminalNextStep(run);
  }
}

function makeProgressModel(
  pattern: "Single" | "Cascade" | "Critique",
  stage: string,
  nextStep: string,
  cycleLabel: string | null,
  terminal: boolean,
  loop: boolean,
  steps: FusionProgressStep[]
): FusionProgressModel {
  const cycleSummary = cycleLabel === null ? "" : ` · ${cycleLabel}`;
  return {
    stage,
    nextStep,
    cycleLabel,
    summary: `${pattern} · ${stage}${cycleSummary} · Next: ${nextStep}`,
    terminal,
    loop,
    steps,
  };
}

export function fusionProgressPreviewModel(
  pattern: FusionPattern,
  enabled: boolean
): FusionProgressModel {
  const patternTitle = (
    {
      single: "Single",
      cascade: "Cascade",
      critique: "Critique",
    } as const
  )[pattern];
  const stages = {
    single: [
      { id: "route", label: "Route" },
      { id: "draft", label: "Draft" },
      { id: "answer", label: "Answer" },
    ],
    cascade: [
      { id: "route", label: "Route" },
      { id: "draft", label: "Draft" },
      { id: "judge", label: "Judge" },
      { id: "repair", label: "Repair" },
      { id: "outcome", label: "Outcome" },
    ],
    critique: [
      { id: "route", label: "Route" },
      { id: "draft", label: "Draft" },
      { id: "critique", label: "Critique" },
      { id: "revision", label: "Revise" },
      { id: "answer", label: "Answer" },
    ],
  }[pattern];
  const nextStep = stages.map(({ label }) => label).join(" → ");
  return makeProgressModel(
    patternTitle,
    enabled ? "Ready" : "Fusion off",
    nextStep,
    null,
    true,
    pattern === "cascade",
    stages.map(({ id, label }) => ({ id, label, state: "upcoming" as const, visits: 0 }))
  );
}
