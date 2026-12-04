import { randomUUID } from "node:crypto";
import { type BbPluginApi, defineRpcContract, experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { providerHubClient } from "./vendor/bb-plugin-provider-hub-client/index.js";
import { z } from "zod";
import { registerFusionDispatch } from "./lib/dispatch.js";
import {
  CASCADE_JUDGE_LIMIT,
  type CascadeJudgeDecision,
  type ChildRole,
  type FusionDefaults,
  type FusionPattern,
  type FusionProgressMode,
  type FusionRun,
  type FusionThreadState,
  type WorkerHarnessSelection,
  type WorkerRole,
  cascadeFlowPath,
  confirmRun,
  createRun,
  critiqueReviewers,
  defaultFusionDefaults,
  defaultThreadState,
  effectiveDecisionTierId,
  fusionDecisionSchema,
  fusionDefaultsSchema,
  type fusionEventSchema,
  fusionPatternSchema,
  fusionProgressModel,
  fusionRunSchema,
  fusionStageElapsedSeconds,
  fusionThreadStateSchema,
  isTerminalRun,
  legacyFusionDefaultsSchema,
  legacyFusionThreadStateSchema,
  legacyWorkerTierIdsSchema,
  migrateLegacyFusionDefaults,
  migrateLegacyFusionThreadState,
  recordCascadeJudgeDecision,
  routableFusionPatterns,
  workerHarnessSelectionSchema,
  workerRoleSchema,
  transitionRun,
} from "./lib/fusion.js";

const threadInput = z.object({ threadId: z.string().min(1) });
const enabledStateSchema = z.object({ enabled: z.boolean() });
const workerInput = threadInput.extend({
  role: workerRoleSchema,
  harness: workerHarnessSelectionSchema.nullable(),
});
const changed = "fusion-thread-changed";
const defaultsChanged = "fusion-defaults-changed";
const defaultsKey = "settings:defaults";
const liveTierSchema = z.object({
  id: z.string(),
  provider: z.string(),
  model: z.string(),
  effort: z.string(),
});
const liveTierStatusSchema = z.object({
  installed: z.boolean(),
  tiers: z.array(liveTierSchema),
  defaultedIds: z.array(z.string()),
  error: z.string().nullable(),
});
const decisionsEndpointStatusSchema = z.object({
  detected: z.boolean().nullable(),
  error: z.string().nullable(),
});
const suggestedHarnessSchema = workerHarnessSelectionSchema.nullable();
const decisionSetupSchema = z.object({
  ...liveTierStatusSchema.shape,
  endpoint: decisionsEndpointStatusSchema,
});
const toolInput = z
  .object({
    action: z.enum(["run", "status", "resume", "complete"]),
    prompt: z.string().optional(),
    runId: z.string().optional(),
  })
  .strict();
const runInput = z
  .object({
    action: z.literal("run"),
    prompt: z.string().trim().min(1).max(65_536),
  })
  .strict();
const statusInput = z.object({ action: z.literal("status") }).strict();
const resumeInput = z.object({ action: z.literal("resume"), runId: z.string().min(1) }).strict();
const completeInput = z
  .object({ action: z.literal("complete"), runId: z.string().min(1) })
  .strict();
const childLimit = 30_000;
const routePatternDescriptions = {
  single: "One model answers.",
  cascade: "Draft, Decisions judge, then optional worker repair.",
  critique: "Primary draft followed by parallel read-only critiques and revision.",
} satisfies Record<FusionPattern, string>;

type ToolContext = { threadId: string; projectId: string; signal: AbortSignal };
type WorkerSpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
type ActiveExecution = {
  identity: string;
  runId: string | null;
  settled: boolean;
  promise: Promise<string>;
  controller: AbortController;
};
type ChildRequest = {
  threadId: string;
  projectId: string;
  runId: string;
  role: ChildRole;
  index: number;
  prompt: string;
  harness: WorkerHarnessSelection;
  signal: AbortSignal;
};

export const rpcContract = defineRpcContract({
  fusion_defaults_get: {
    input: z.object({}),
    output: z.object({
      defaults: fusionDefaultsSchema,
      decisions: decisionSetupSchema,
      suggestedHarness: suggestedHarnessSchema,
    }),
  },
  fusion_defaults_set: { input: fusionDefaultsSchema, output: fusionDefaultsSchema },
  fusion_state_get: { input: threadInput, output: fusionThreadStateSchema },
  fusion_set_enabled: {
    input: threadInput.extend({ enabled: z.boolean() }),
    output: fusionThreadStateSchema,
  },
  fusion_set_pattern: {
    input: threadInput.extend({ pattern: fusionPatternSchema }),
    output: fusionThreadStateSchema,
  },
  fusion_set_progress_mode: {
    input: threadInput.extend({ mode: z.enum(["compact", "flow"]) }),
    output: fusionThreadStateSchema,
  },
  fusion_set_worker_harness: { input: workerInput, output: fusionThreadStateSchema },
  fusion_set_decision_settings: {
    input: threadInput.extend({
      automaticRouting: z.boolean(),
      routeDecisionTierId: z.string().nullable(),
      cascadeJudgeTierId: z.string().nullable(),
    }),
    output: fusionThreadStateSchema,
  },
  fusion_decisions_get: {
    input: threadInput,
    output: z.object({
      decisions: decisionSetupSchema,
      selected: z.object({
        automaticRouting: z.boolean(),
        routeDecisionTierId: z.string().nullable(),
        cascadeJudgeTierId: z.string().nullable(),
      }),
      suggestedHarness: suggestedHarnessSchema,
      legacyWorkerTierIds: legacyWorkerTierIdsSchema,
    }),
  },
});

function stateKey(threadId: string): string {
  return `thread:${encodeURIComponent(threadId)}`;
}

type FusionCliCommand = "status" | "on" | "off";
type ParsedFusionCommand =
  | { kind: "help" }
  | { kind: "invalid" }
  | { kind: "command"; command: FusionCliCommand; threadId: string; json: boolean };

function parseFusionCommand(argv: string[]): ParsedFusionCommand {
  const args = argv.filter((arg) => arg !== "--json");
  const command = args[0];
  if (command === undefined || command === "help" || command === "--help") return { kind: "help" };
  if (command !== "status" && command !== "on" && command !== "off") return { kind: "invalid" };
  const threadIndex = args.indexOf("--thread-id");
  const threadId = threadIndex >= 0 ? args[threadIndex + 1] : undefined;
  if (threadId === undefined || args.length !== 3) return { kind: "invalid" };
  return { kind: "command", command, threadId, json: argv.includes("--json") };
}

export default async function plugin(bb: BbPluginApi) {
  const providerHub = providerHubClient(bb);
  const activeRuns = new Map<string, ActiveExecution>();
  const stateTails = new Map<string, Promise<void>>();
  const workerInputs = new Map<
    string,
    NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["input"]>
  >();
  let recheckDispatch: (() => void) | undefined;

  async function withThreadLock<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
    const previous = stateTails.get(threadId) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    stateTails.set(threadId, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (stateTails.get(threadId) === tail) stateTails.delete(threadId);
    }
  }

  async function readState(threadId: string): Promise<FusionThreadState> {
    const stored = await bb.storage.kv.get<unknown>(stateKey(threadId));
    if (stored !== undefined) {
      const current = fusionThreadStateSchema.safeParse(stored);
      if (current.success) return current.data;
      return migrateLegacyFusionThreadState(legacyFusionThreadStateSchema.parse(stored));
    }
    const defaults = await readDefaults();
    return defaultThreadState(defaults);
  }

  async function systemDefaultHarness(): Promise<WorkerHarnessSelection | null> {
    try {
      const config = await bb.sdk.system.config();
      const providerId = config.generalSettings.defaultProviderId;
      if (typeof providerId !== "string" || providerId.length === 0) return null;
      const options = await bb.sdk.system.executionOptions({ providerId });
      const model =
        options.models.find((candidate) => candidate.isDefault) ??
        options.selectedOnlyModels.find((candidate) => candidate.isDefault);
      if (model === undefined) return null;
      return {
        providerId,
        model: model.model,
        reasoningLevel: model.defaultReasoningEffort,
      };
    } catch {
      return null;
    }
  }

  async function readDefaults(): Promise<FusionDefaults> {
    const stored = await bb.storage.kv.get<unknown>(defaultsKey);
    if (stored !== undefined) {
      const current = fusionDefaultsSchema.safeParse(stored);
      if (current.success) return current.data;
      return migrateLegacyFusionDefaults(legacyFusionDefaultsSchema.parse(stored));
    }
    const [suggestedHarness, status] = await Promise.all([
      systemDefaultHarness(),
      providerHub.tierStatus(),
    ]);
    const decisionProfileId =
      status.defaultedIds.find((id) => status.tiers.some((tier) => tier.id === id)) ?? null;
    return defaultFusionDefaults(suggestedHarness, decisionProfileId);
  }

  async function decisionSetupStatus() {
    const [tiers, endpoint] = await Promise.all([
      providerHub.tierStatus(),
      providerHub.decisionsEndpointStatus(),
    ]);
    return decisionSetupSchema.parse({ ...tiers, endpoint });
  }

  async function writeDefaults(defaults: FusionDefaults): Promise<FusionDefaults> {
    const parsed = fusionDefaultsSchema.parse(defaults);
    return withThreadLock("fusion:plugin-defaults", async () => {
      await bb.storage.kv.set(defaultsKey, parsed);
      bb.realtime.publish(defaultsChanged, {});
      return parsed;
    });
  }

  async function writeState(
    threadId: string,
    state: FusionThreadState
  ): Promise<FusionThreadState> {
    const parsed = fusionThreadStateSchema.parse(state);
    await bb.storage.kv.set(stateKey(threadId), parsed);
    bb.realtime.publish(changed, { threadId });
    return parsed;
  }

  async function reconcileMetadataFailure(
    threadId: string,
    requestedEnabled: boolean,
    previousState: FusionThreadState
  ) {
    if (requestedEnabled) {
      try {
        await writeState(threadId, previousState);
      } catch {
        bb.log.error("Fusion could not restore thread state after a metadata failure.");
      }
    }
    const reconcileTo = requestedEnabled ? previousState.enabled : false;
    try {
      await bb.sdk.threads.updatePluginMetadata({
        threadId,
        set: { fusionEnabled: reconcileTo },
      });
    } catch {
      bb.log.warn(
        reconcileTo
          ? "Fusion could not reconcile enabled thread metadata."
          : "Fusion remains disabled in saved thread state; metadata retry failed."
      );
    }
  }

  async function synchronizePluginMetadata(
    threadId: string,
    enabled: boolean,
    previousState: FusionThreadState
  ) {
    try {
      await bb.sdk.threads.updatePluginMetadata({ threadId, set: { fusionEnabled: enabled } });
    } catch {
      await reconcileMetadataFailure(threadId, enabled, previousState);
      throw new Error("Fusion could not synchronize its enabled state for this thread.");
    }
  }

  async function cleanupDisabledRun(run: FusionRun | null) {
    if (run !== null && !isTerminalRun(run)) await cleanupRunChildren(run, true);
  }

  async function setEnabled(threadId: string, enabled: boolean) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      const priorRun = state.run;
      const run =
        !enabled && priorRun !== null ? (transitionRun(priorRun, "cancel") ?? priorRun) : priorRun;
      const updated = await writeState(threadId, { ...state, enabled, run });
      if (!enabled) activeRuns.get(threadId)?.controller.abort();
      try {
        await synchronizePluginMetadata(threadId, enabled, state);
        return updated;
      } finally {
        if (!enabled) {
          recheckDispatch?.();
          await cleanupDisabledRun(priorRun);
        }
      }
    });
  }

  async function setPattern(threadId: string, pattern: FusionThreadState["nextPattern"]) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      return writeState(threadId, { ...state, nextPattern: pattern });
    });
  }

  async function setProgressMode(threadId: string, mode: FusionProgressMode) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      return writeState(threadId, { ...state, progressMode: mode });
    });
  }

  async function setWorkerHarness(
    threadId: string,
    role: WorkerRole,
    harness: WorkerHarnessSelection | null
  ) {
    const parsed = harness === null ? null : workerHarnessSelectionSchema.parse(harness);
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      return writeState(threadId, {
        ...state,
        workerHarnesses: { ...state.workerHarnesses, [role]: parsed },
        legacyWorkerTierIds: { ...state.legacyWorkerTierIds, [role]: null },
      });
    });
  }

  async function setDecisionSettings(
    threadId: string,
    settings: {
      automaticRouting: boolean;
      routeDecisionTierId: string | null;
      cascadeJudgeTierId: string | null;
    }
  ) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      return writeState(threadId, { ...state, ...settings });
    });
  }

  function ownedChildIds(run: FusionRun) {
    const owned = new Set(run.childRoles.map((child) => child.childThreadId));
    return [...new Set(run.childThreadIds.filter((threadId) => owned.has(threadId)))];
  }

  async function cleanupChild(threadId: string, stop: boolean) {
    if (stop) {
      try {
        await bb.sdk.threads.stop({ threadId });
      } catch {
        bb.log.warn("Could not stop an owned Fusion worker.");
      }
    }
    try {
      await bb.sdk.threads.archive({ threadId });
    } catch {
      bb.log.warn("Could not archive an owned Fusion worker.");
    }
  }

  async function cleanupRunChildren(run: FusionRun, stop: boolean) {
    await Promise.all(ownedChildIds(run).map((threadId) => cleanupChild(threadId, stop)));
  }

  async function advance(
    threadId: string,
    run: FusionRun,
    event: z.infer<typeof fusionEventSchema>,
    pass?: number
  ) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      if (!state.enabled || state.run?.id !== run.id) {
        throw new Error("Fusion run was cancelled or replaced.");
      }
      const next = transitionRun(state.run, event, pass);
      if (next === null)
        throw new Error(`Event ${event} is invalid for Fusion phase ${state.run.phase}.`);
      if (next === state.run) return next;
      await writeState(threadId, { ...state, run: next });
      return next;
    });
  }

  async function recordDecision(
    threadId: string,
    run: FusionRun,
    decision: z.infer<typeof fusionDecisionSchema>
  ) {
    const parsed = fusionDecisionSchema.parse(decision);
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      if (!state.enabled || state.run?.id !== run.id) {
        throw new Error("Fusion run was cancelled or replaced.");
      }
      const next =
        parsed.role === "cascadeJudge"
          ? recordCascadeJudgeDecision(state.run, parsed)
          : state.run.decisions.some((item) => item.role === parsed.role)
            ? state.run
            : fusionRunSchema.parse({ ...state.run, decisions: [...state.run.decisions, parsed] });
      if (next === state.run) return next;
      await writeState(threadId, { ...state, run: next });
      return next;
    });
  }

  async function getDecision(
    threadId: string,
    purpose: "route" | "cascadeJudge",
    tierId: string | null,
    prompt: string,
    workerHarnesses?: FusionRun["workerHarnesses"],
    cascadeJudgeTierId?: string | null
  ) {
    const status = await providerHub.tierStatus();
    const liveDecisionTierIds = new Set(status.tiers.map((tier) => tier.id));
    const resolvedTierId = effectiveDecisionTierId(
      tierId,
      status.defaultedIds,
      liveDecisionTierIds
    );
    const resolvedCascadeJudgeTierId = effectiveDecisionTierId(
      cascadeJudgeTierId ?? null,
      status.defaultedIds,
      liveDecisionTierIds
    );
    const routeChoices =
      purpose === "route" && workerHarnesses !== undefined
        ? routableFusionPatterns(workerHarnesses, resolvedCascadeJudgeTierId, liveDecisionTierIds)
        : [];
    if (purpose === "route" && workerHarnesses === undefined) {
      throw new Error("Automatic routing requires the run's saved worker assignments.");
    }
    if (purpose === "route" && routeChoices.length === 0) {
      throw new Error(
        "Assign BB worker providers and models for at least one pattern before routing."
      );
    }
    if (purpose === "route" && routeChoices.length === 1) {
      const [pattern] = routeChoices;
      if (pattern === undefined) throw new Error("No Fusion pattern is ready for routing.");
      return { kind: "forced-route" as const, pattern, allowedRoutePatterns: routeChoices };
    }
    if (!status.installed) throw new Error("Provider Hub is not running.");
    if (status.error !== null)
      throw new Error(`Provider Hub tiers could not be loaded: ${status.error}`);
    if (resolvedTierId === null) {
      throw new Error(
        purpose === "route"
          ? "Choose a Provider Hub Decisions profile for automatic routing; Provider Hub has no live default."
          : "Choose a Provider Hub Decisions profile for Cascade judging; Provider Hub has no live default."
      );
    }
    if (!liveDecisionTierIds.has(resolvedTierId)) {
      throw new Error(
        `Provider Hub Decisions profile ${resolvedTierId} is not available in the live tier list.`
      );
    }
    const endpoint = await providerHub.decisionsEndpointStatus();
    if (endpoint.detected !== true) {
      throw new Error(
        endpoint.detected === false
          ? `Provider Hub's Decisions API is unavailable: ${endpoint.error ?? "endpoint not found"}`
          : `Provider Hub's Decisions API could not be verified: ${endpoint.error ?? "unknown status"}`
      );
    }
    const question =
      purpose === "route"
        ? {
            type: "choice" as const,
            name: "pattern",
            instructions:
              "Choose only from the listed workflows. An explicit request for an independent auditor, independent reviewers, or a challenge to assumptions calls for Critique, even for a small edit. Use Cascade for a draft with an acceptance gate, judge, or repair-and-recheck loop. Use Critique when several independent perspectives can uncover different flaws or tradeoffs. Use Single for straightforward work without those review or repair needs.",
            choices: routeChoices.map((pattern) => ({
              value: pattern,
              description: routePatternDescriptions[pattern],
            })),
          }
        : {
            type: "choice" as const,
            name: "decision",
            instructions: "Accept the draft if sufficient; otherwise escalate for stronger repair.",
            choices: [
              { value: "accept", description: "The draft is sufficient." },
              { value: "escalate", description: "Repair with the stronger tier." },
            ],
          };
    const result = await providerHub.decide({
      tier: resolvedTierId,
      input: prompt,
      questions: [question],
      timeoutMs: 30_000,
      threadId,
      source: `fusion.${purpose}`,
    });
    if (!result.ok) throw new Error(`Provider Hub decision failed: ${result.message}`);
    const answer = result.answers.find(
      (item) => item.type === "choice" && item.name === question.name
    );
    if (answer?.type !== "choice" || typeof answer.choice !== "string") {
      throw new Error(`Provider Hub did not return the ${purpose} choice.`);
    }
    return {
      kind: "decision" as const,
      role: purpose === "route" ? ("route" as const) : ("cascadeJudge" as const),
      choice: answer.choice,
      confidence: answer.confidence,
      allowedRoutePatterns: purpose === "route" ? routeChoices : null,
    };
  }

  async function liveTier(tierId: string) {
    const status = await providerHub.tierStatus();
    if (!status.installed) throw new Error("Provider Hub is not running.");
    const tier = status.tiers.find((item) => item.id === tierId);
    if (tier === undefined)
      throw new Error(`Provider Hub tier ${tierId} is not in the current tier list.`);
    return tier;
  }

  async function spawnChild(request: ChildRequest) {
    if (request.signal.aborted) throw new Error("Fusion run was cancelled.");
    const inputs = workerInputs.get(request.runId);
    const spawnArgs = {
      projectId: request.projectId,
      title: `Fusion ${request.role}`,
      visibility: "hidden",
      providerId: request.harness.providerId,
      model: request.harness.model,
      reasoningLevel: request.harness.reasoningLevel,
      ...(request.harness.serviceTier === undefined
        ? {}
        : { serviceTier: request.harness.serviceTier }),
      permissionMode: "auto",
      parentThreadId: request.threadId,
      origin: "sdk",
      originKind: "fork",
      startedOnBehalfOf: { initiator: "agent", senderThreadId: request.threadId },
      parentNotifications: "off",
      pluginMetadata: { fusionWorker: true },
    } satisfies Omit<WorkerSpawnArgs, "environment" | "input" | "prompt">;
    function spawn(environment: WorkerSpawnArgs["environment"], prompt: string) {
      if (request.signal.aborted) throw new Error("Fusion run was cancelled.");
      return bb.sdk.threads.spawn({
        ...spawnArgs,
        environment,
        ...(inputs === undefined
          ? { prompt }
          : { input: [{ type: "text", text: prompt, mentions: [] }, ...inputs] }),
      });
    }
    let result: Awaited<ReturnType<typeof spawn>>;
    try {
      result = await spawn({ type: "project-default" }, request.prompt);
    } catch (cause) {
      if (
        !(cause instanceof experimental_BbHttpError) ||
        cause.status !== 409 ||
        cause.code !== "environment_provider_rejected" ||
        cause.message !== "HTTP 409: This project checkout has no usable git branch."
      ) {
        throw cause;
      }
      const parent = await bb.sdk.threads.get({ threadId: request.threadId });
      if (parent.projectId !== request.projectId || parent.environmentId === null) throw cause;
      result = await spawn(
        { type: "reuse", environmentId: parent.environmentId },
        `Prepare a read-only draft in the existing workspace. You may inspect it, but leave files and external state untouched. The visible agent will perform any requested changes.\n\n${request.prompt}`
      );
    }
    const childThreadId = result.id;
    try {
      await withThreadLock(request.threadId, async () => {
        const state = await readState(request.threadId);
        if (
          request.signal.aborted ||
          !state.enabled ||
          state.run?.id !== request.runId ||
          state.run.phase === "cancelled" ||
          state.run.phase === "failed"
        ) {
          throw new Error("Fusion run was cancelled or replaced.");
        }
        const exists = state.run.childRoles.some(
          (child) => child.role === request.role && child.index === request.index
        );
        if (exists) throw new Error("Fusion worker stage was already recorded.");
        const run = fusionRunSchema.parse({
          ...state.run,
          childThreadIds: [...state.run.childThreadIds, childThreadId],
          childRoles: [
            ...state.run.childRoles,
            {
              childThreadId,
              role: request.role,
              index: request.index,
              spawnedAt: new Date().toISOString(),
            },
          ],
        });
        await writeState(request.threadId, { ...state, run });
      });
    } catch (error) {
      await cleanupChild(childThreadId, true);
      throw error instanceof Error && error.message === "Fusion run was cancelled or replaced."
        ? error
        : new Error("Fusion worker could not be recorded.");
    }
    return childThreadId;
  }

  async function waitForChild(threadId: string, signal: AbortSignal) {
    if (signal.aborted) throw new Error("Fusion run was cancelled.");
    const idleController = new AbortController();
    const errorController = new AbortController();
    const abortWait = () => {
      idleController.abort();
      errorController.abort();
    };
    signal.addEventListener("abort", abortWait, { once: true });
    try {
      const status = await Promise.race([
        bb.sdk.threads
          .wait({ threadId, status: "idle", timeoutMs: 300_000, signal: idleController.signal })
          .then(() => "idle" as const),
        bb.sdk.threads
          .wait({ threadId, status: "error", timeoutMs: 300_000, signal: errorController.signal })
          .then(() => "error" as const),
      ]);
      if (status === "error") throw new Error("A Fusion worker ended with an error.");
      if (signal.aborted) throw new Error("Fusion run was cancelled.");
      const result = await bb.sdk.threads.output({ threadId, signal });
      if (result.output === null) throw new Error("A Fusion worker returned no output.");
      return result.output.slice(0, childLimit);
    } finally {
      signal.removeEventListener("abort", abortWait);
      abortWait();
    }
  }

  async function prepareChild(
    threadId: string,
    projectId: string,
    run: FusionRun,
    role: ChildRole,
    index: number,
    prompt: string,
    signal: AbortSignal
  ) {
    const receipt = run.receipts.find((item) => item.role === role && item.index === index);
    if (receipt !== undefined)
      return { childThreadId: receipt.childThreadId, summary: receipt.summary };
    const existing = [...run.childRoles]
      .reverse()
      .find((item) => item.role === role && item.index === index);
    if (existing !== undefined) return { childThreadId: existing.childThreadId, summary: null };
    let harness = run.workerHarnesses[role];
    if (
      harness === null &&
      run.legacyTierChoices?.[role] !== null &&
      run.legacyTierChoices?.[role] !== undefined
    ) {
      const tier = await liveTier(run.legacyTierChoices[role]);
      harness = {
        providerId: tier.provider,
        model: tier.model,
        reasoningLevel: tier.effort,
      };
    }
    if (harness === null) {
      throw new Error(`Choose a BB provider and model for the ${role} worker in Fusion Setup.`);
    }
    const childThreadId = await spawnChild({
      threadId,
      projectId,
      runId: run.id,
      role,
      index,
      prompt,
      harness,
      signal,
    });
    return { childThreadId, summary: null };
  }

  async function storeReceipt(
    threadId: string,
    runId: string,
    childThreadId: string,
    summary: string
  ) {
    return withThreadLock(threadId, async () => {
      const latest = await readState(threadId);
      if (
        latest.run?.id !== runId ||
        !latest.enabled ||
        latest.run.phase === "failed" ||
        latest.run.phase === "cancelled"
      ) {
        throw new Error("Fusion run changed while reading worker output.");
      }
      const existing = latest.run.receipts.find((item) => item.childThreadId === childThreadId);
      if (existing !== undefined) return existing.summary;
      const child = latest.run.childRoles.find(
        (item) =>
          item.childThreadId === childThreadId && latest.run?.childThreadIds.includes(childThreadId)
      );
      if (child === undefined) throw new Error("Fusion worker was not recorded for this run.");
      const next = fusionRunSchema.parse({
        ...latest.run,
        receipts: [
          ...latest.run.receipts,
          {
            id: `${runId}:${child.role}:${child.index}`,
            role: child.role,
            index: child.index,
            childThreadId,
            summary,
            capturedAt: new Date().toISOString(),
          },
        ],
      });
      await writeState(threadId, { ...latest, run: next });
      return summary;
    });
  }

  async function collectChild(
    threadId: string,
    run: FusionRun,
    childThreadId: string,
    signal: AbortSignal
  ) {
    const receipt = run.receipts.find((item) => item.childThreadId === childThreadId);
    if (receipt !== undefined) return receipt.summary;
    const summary = await waitForChild(childThreadId, signal);
    return storeReceipt(threadId, run.id, childThreadId, summary);
  }

  function childPrompt(prompt: string, role: ChildRole, index = 0, draft = "", judgeChoice = "") {
    switch (role) {
      case "single":
        return `Answer the user's request directly and concisely. Return only the answer.\n\nUser request:\n${prompt}`;
      case "cascadeDraft":
        return `Draft a useful answer efficiently. Return only the draft.\n\nUser request:\n${prompt}`;
      case "cascadeRepair":
        return `Improve the draft into a strong answer for the original request. Return only the repaired answer.\n\nUser request:\n${prompt}\n\nDraft:\n${draft}\n\nCascade decision: ${judgeChoice}`;
      case "critiquePrimary":
        return `Draft an answer to the request. Return only the draft.\n\nUser request:\n${prompt}`;
      case "critiqueCritic":
        return `Give a concise, read-only critique of this draft. Identify concrete issues and suggestions; do not rewrite the answer or make edits. ${critiqueReviewers[index % critiqueReviewers.length].instruction}\n\nUser request:\n${prompt}\n\nDraft:\n${draft}`;
    }
  }

  async function completeChild(
    threadId: string,
    projectId: string,
    run: FusionRun,
    role: ChildRole,
    index: number,
    prompt: string,
    signal: AbortSignal
  ) {
    const prepared = await prepareChild(threadId, projectId, run, role, index, prompt, signal);
    const summary =
      prepared.summary ?? (await collectChild(threadId, run, prepared.childThreadId, signal));
    const state = await readState(threadId);
    if (state.run?.id !== run.id) throw new Error("Fusion run was cancelled or replaced.");
    return { run: state.run, summary };
  }

  async function advancePattern(
    threadId: string,
    run: FusionRun,
    event: z.infer<typeof fusionEventSchema>,
    pass?: number
  ) {
    return advance(threadId, run, event, pass);
  }

  async function runSingle(
    threadId: string,
    projectId: string,
    initialRun: FusionRun,
    signal: AbortSignal
  ) {
    let run = initialRun;
    if (run.phase === "routing") run = await advancePattern(threadId, run, "draft_started");
    if (run.phase !== "drafting") return run;
    const current = await completeChild(
      threadId,
      projectId,
      run,
      "single",
      0,
      childPrompt(run.prompt, "single"),
      signal
    );
    return advancePattern(threadId, current.run, "draft_completed");
  }

  async function runCascadeDraft(
    threadId: string,
    projectId: string,
    run: FusionRun,
    signal: AbortSignal
  ) {
    const completed = await completeChild(
      threadId,
      projectId,
      run,
      "cascadeDraft",
      0,
      childPrompt(run.prompt, "cascadeDraft"),
      signal
    );
    if (completed.run.pattern !== "cascade") throw new Error("Cascade run changed pattern.");
    return advancePattern(threadId, completed.run, "draft_completed");
  }

  function latestCascadeDraft(run: Extract<FusionRun, { pattern: "cascade" }>) {
    const repairs = run.receipts
      .filter((receipt) => receipt.role === "cascadeRepair")
      .sort((left, right) => right.index - left.index);
    return (
      repairs[0]?.summary ?? run.receipts.find((item) => item.role === "cascadeDraft")?.summary
    );
  }

  function unappliedCascadeDecision(
    run: Extract<FusionRun, { pattern: "cascade" }>
  ): CascadeJudgeDecision | undefined {
    return run.decisions.find(
      (item): item is CascadeJudgeDecision =>
        item.role === "cascadeJudge" &&
        item.pass === run.cascadeJudgePass &&
        !run.appliedEvents.includes(cascadeDecisionEventKey(item))
    );
  }

  function cascadeDecisionEventKey(decision: CascadeJudgeDecision): string {
    const event =
      decision.choice === "accept"
        ? "judge_accepted"
        : decision.pass === CASCADE_JUDGE_LIMIT
          ? "judge_limit_reached"
          : "judge_escalated";
    return `${event}:${decision.pass}`;
  }

  async function requestCascadeDecision(
    threadId: string,
    run: Extract<FusionRun, { pattern: "cascade" }>
  ) {
    const pass = run.cascadeJudgePass + 1;
    if (pass > CASCADE_JUDGE_LIMIT) throw new Error("Cascade judge pass limit was exceeded.");
    const draft = latestCascadeDraft(run);
    if (draft === undefined) throw new Error("Cascade judge requires a completed draft.");
    const tierId = run.cascadeJudgeTierId;
    const result = await getDecision(
      threadId,
      "cascadeJudge",
      tierId,
      `Cascade judge pass ${pass} of ${CASCADE_JUDGE_LIMIT}. Evaluate this latest draft only.\n\n${run.prompt}\n\nLatest draft:\n${draft}`
    );
    if (result.choice !== "accept" && result.choice !== "escalate") {
      throw new Error(`Provider Hub returned an invalid Cascade choice: ${result.choice}`);
    }
    const decision: CascadeJudgeDecision = {
      role: "cascadeJudge",
      pass,
      choice: result.choice,
      confidence: result.confidence,
    };
    const saved = await recordDecision(threadId, run, decision);
    if (saved.pattern !== "cascade") throw new Error("Cascade judge run changed pattern.");
    return { run: saved, decision };
  }

  async function runCascadeJudge(
    threadId: string,
    initialRun: Extract<FusionRun, { pattern: "cascade" }>
  ) {
    const existing = unappliedCascadeDecision(initialRun);
    const { run, decision } =
      existing === undefined
        ? await requestCascadeDecision(threadId, initialRun)
        : { run: initialRun, decision: existing };
    const event =
      decision.choice === "accept"
        ? "judge_accepted"
        : decision.pass === CASCADE_JUDGE_LIMIT
          ? "judge_limit_reached"
          : "judge_escalated";
    return advancePattern(threadId, run, event, decision.pass);
  }

  async function runCascadeRepair(
    threadId: string,
    projectId: string,
    run: FusionRun,
    signal: AbortSignal
  ) {
    if (run.pattern !== "cascade") throw new Error("Cascade repair received another pattern.");
    const pass = run.cascadeJudgePass;
    const draft = latestCascadeDraft(run);
    const decision = run.decisions.find(
      (item): item is CascadeJudgeDecision => item.role === "cascadeJudge" && item.pass === pass
    );
    if (draft === undefined || decision?.choice !== "escalate" || pass >= CASCADE_JUDGE_LIMIT) {
      throw new Error("Cascade repair requires the current escalation decision and latest draft.");
    }
    const completed = await completeChild(
      threadId,
      projectId,
      run,
      "cascadeRepair",
      pass,
      childPrompt(run.prompt, "cascadeRepair", pass, draft, decision.choice),
      signal
    );
    if (completed.run.pattern !== "cascade") throw new Error("Cascade repair run changed pattern.");
    return advancePattern(threadId, completed.run, "repair_completed", pass);
  }

  async function requireCascadeRun(run: Promise<FusionRun>) {
    const result = await run;
    if (result.pattern !== "cascade") throw new Error("Cascade run changed pattern unexpectedly.");
    return result;
  }

  async function advanceCascadeStage(
    threadId: string,
    projectId: string,
    run: Extract<FusionRun, { pattern: "cascade" }>,
    signal: AbortSignal
  ): Promise<Extract<FusionRun, { pattern: "cascade" }>> {
    switch (run.phase) {
      case "routing":
        return requireCascadeRun(advancePattern(threadId, run, "draft_started"));
      case "drafting":
        return requireCascadeRun(runCascadeDraft(threadId, projectId, run, signal));
      case "judging":
        return requireCascadeRun(runCascadeJudge(threadId, run));
      case "repairing":
        return requireCascadeRun(runCascadeRepair(threadId, projectId, run, signal));
      default:
        return run;
    }
  }

  async function runCascade(
    threadId: string,
    projectId: string,
    initialRun: Extract<FusionRun, { pattern: "cascade" }>,
    signal: AbortSignal
  ) {
    let run = initialRun;
    while (!isTerminalRun(run)) {
      if (signal.aborted) throw new Error("Fusion run was cancelled.");
      run = await advanceCascadeStage(threadId, projectId, run, signal);
    }
    return run;
  }

  async function runCritiqueDraft(
    threadId: string,
    projectId: string,
    run: FusionRun,
    signal: AbortSignal
  ) {
    const completed = await completeChild(
      threadId,
      projectId,
      run,
      "critiquePrimary",
      0,
      childPrompt(run.prompt, "critiquePrimary"),
      signal
    );
    if (completed.run.pattern !== "critique") throw new Error("Critique run changed pattern.");
    return advancePattern(threadId, completed.run, "draft_completed");
  }

  async function prepareCritiqueChildren(
    threadId: string,
    projectId: string,
    initialRun: FusionRun,
    draft: string,
    signal: AbortSignal
  ) {
    const children = [];
    let run = initialRun;
    for (let index = 0; index < critiqueReviewers.length; index += 1) {
      children.push(
        await prepareChild(
          threadId,
          projectId,
          run,
          "critiqueCritic",
          index,
          childPrompt(run.prompt, "critiqueCritic", index, draft),
          signal
        )
      );
      const state = await readState(threadId);
      if (state.run?.id !== initialRun.id) throw new Error("Fusion run was cancelled or replaced.");
      run = state.run;
    }
    return { run, children };
  }

  async function runCritiqueReviewers(
    threadId: string,
    projectId: string,
    initialRun: FusionRun,
    signal: AbortSignal
  ) {
    const draft = initialRun.receipts.find((item) => item.role === "critiquePrimary")?.summary;
    if (draft === undefined) throw new Error("Critique stage requires a primary draft.");
    const { run, children } = await prepareCritiqueChildren(
      threadId,
      projectId,
      initialRun,
      draft,
      signal
    );
    await Promise.all(
      children.map((child) => collectChild(threadId, run, child.childThreadId, signal))
    );
    return advancePattern(threadId, run, "critiques_completed");
  }

  async function runCritique(
    threadId: string,
    projectId: string,
    initialRun: FusionRun,
    signal: AbortSignal
  ) {
    let run = initialRun;
    if (run.phase === "routing") run = await advancePattern(threadId, run, "draft_started");
    if (run.phase === "drafting") run = await runCritiqueDraft(threadId, projectId, run, signal);
    if (run.phase === "critiquing")
      run = await runCritiqueReviewers(threadId, projectId, run, signal);
    return run;
  }

  async function runStages(
    threadId: string,
    projectId: string,
    run: FusionRun,
    signal: AbortSignal
  ) {
    switch (run.pattern) {
      case "single":
        return runSingle(threadId, projectId, run, signal);
      case "cascade":
        return runCascade(threadId, projectId, run, signal);
      case "critique":
        return runCritique(threadId, projectId, run, signal);
    }
  }

  function receiptText(run: FusionRun, role: ChildRole, index = 0) {
    return run.receipts.find((item) => item.role === role && item.index === index)?.summary ?? "";
  }

  function draftText(run: FusionRun) {
    switch (run.pattern) {
      case "single":
        return receiptText(run, "single");
      case "cascade":
        return receiptText(run, "cascadeDraft");
      case "critique":
        return receiptText(run, "critiquePrimary");
    }
  }

  function answerText(run: Extract<FusionRun, { pattern: "single" | "cascade" }>) {
    return run.pattern === "single" ? receiptText(run, "single") : (latestCascadeDraft(run) ?? "");
  }

  function toolResult(run: FusionRun) {
    const result: Record<string, unknown> = {
      runId: run.id,
      pattern: run.pattern,
      phase: run.phase,
      draft: draftText(run),
    };
    if (run.pattern === "critique") {
      result.critiques = critiqueReviewers.map((_, index) => ({
        index,
        text: receiptText(run, "critiqueCritic", index),
      }));
    } else {
      result.answer = answerText(run);
      if (run.pattern === "cascade") {
        result.cascadeJudgePass = run.cascadeJudgePass;
        result.cascadeOutcome = run.cascadeOutcome;
      }
    }
    return JSON.stringify(result);
  }

  function handoffDraft(run: FusionRun): string {
    if (run.pattern !== "critique") return answerText(run);
    return [
      `Draft:\n${draftText(run)}`,
      ...critiqueReviewers.map(
        (_, index) => `Review ${index + 1}:\n${receiptText(run, "critiqueCritic", index)}`
      ),
    ].join("\n\n");
  }

  async function routePrompt(
    threadId: string,
    run: FusionRun,
    signal: AbortSignal
  ): Promise<{
    pattern: FusionPattern;
    decision: Extract<FusionRun["decisions"][number], { role: "route" }> | null;
    selection: FusionRun["routeSelection"];
  }> {
    if (run.routeSelection !== undefined) {
      return { pattern: run.pattern, decision: null, selection: run.routeSelection };
    }
    const savedDecision = run.decisions.find((decision) => decision.role === "route");
    if (savedDecision !== undefined) {
      return {
        pattern: savedDecision.choice,
        decision: savedDecision,
        selection: undefined,
      };
    }
    if (!run.automaticRouting) {
      return {
        pattern: run.pattern,
        decision: null,
        selection: { kind: "manual", eligible: [] },
      };
    }
    if (signal.aborted) throw new Error("Fusion run was cancelled.");
    try {
      const result = await getDecision(
        threadId,
        "route",
        run.routeDecisionTierId,
        run.prompt,
        run.workerHarnesses,
        run.cascadeJudgeTierId
      );
      if (signal.aborted) throw new Error("Fusion run was cancelled.");
      if (result.kind === "forced-route") {
        return {
          pattern: result.pattern,
          decision: null,
          selection: { kind: "only-eligible", eligible: result.allowedRoutePatterns },
        };
      }
      const decision = fusionDecisionSchema.parse({
        role: "route",
        choice: result.choice,
        confidence: result.confidence,
      });
      const pattern = fusionPatternSchema.parse(decision.choice);
      if (decision.role !== "route" || !result.allowedRoutePatterns?.includes(pattern)) {
        throw new Error("Provider Hub selected a pattern without complete BB worker selections.");
      }
      return {
        pattern,
        decision,
        selection: { kind: "decisions", eligible: result.allowedRoutePatterns },
      };
    } catch (cause) {
      if (signal.aborted) throw cause;
      const fallback = independentRoute(run);
      if (fallback === undefined) throw cause;
      const detail = cause instanceof Error ? cause.message : "Unknown error.";
      bb.log.warn(`Fusion routing used ${fallback} in ${threadId}: ${detail.slice(0, 400)}`);
      return {
        pattern: fallback,
        decision: null,
        selection: {
          kind: "fallback",
          eligible: routableFusionPatterns(run.workerHarnesses, null),
        },
      };
    }
  }

  function independentRoute(run: FusionRun) {
    const choices = routableFusionPatterns(run.workerHarnesses, null);
    return choices.includes(run.pattern) ? run.pattern : choices[0];
  }

  function recoverFailedRoute(run: FusionRun) {
    if (
      !run.id.startsWith("fusion-queue:") ||
      run.phase !== "failed" ||
      !run.automaticRouting ||
      run.appliedEvents.length !== 1 ||
      run.appliedEvents[0] !== "fail"
    ) {
      return undefined;
    }
    return independentRoute(run);
  }

  async function applyRoute(
    threadId: string,
    configuredRun: FusionRun,
    route: Awaited<ReturnType<typeof routePrompt>>,
    signal: AbortSignal
  ) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      if (
        signal.aborted ||
        !state.enabled ||
        state.run?.id !== configuredRun.id ||
        state.run.phase !== "routing"
      ) {
        throw new Error("Fusion run was cancelled or replaced.");
      }
      const decisions =
        route.decision === null || state.run.decisions.some((item) => item.role === "route")
          ? state.run.decisions
          : [...state.run.decisions, route.decision];
      const run = routedRun(
        {
          ...state.run,
          routeDecisionTierId: configuredRun.routeDecisionTierId,
          cascadeJudgeTierId: configuredRun.cascadeJudgeTierId,
        },
        route.pattern,
        decisions,
        route.selection
      );
      await writeState(threadId, { ...state, run });
      return run;
    });
  }

  function routedRun(
    run: FusionRun,
    pattern: FusionRun["pattern"],
    decisions: FusionRun["decisions"],
    routeSelection: FusionRun["routeSelection"]
  ) {
    const cascadeFields =
      pattern === "cascade"
        ? {
            cascadeJudgePass: run.pattern === "cascade" ? run.cascadeJudgePass : 0,
            cascadeOutcome: run.pattern === "cascade" ? run.cascadeOutcome : null,
          }
        : {};
    return fusionRunSchema.parse({ ...run, ...cascadeFields, pattern, decisions, routeSelection });
  }

  async function beginRun(threadId: string, prompt: string, runId: string = randomUUID()) {
    const observedState = await readState(threadId);
    if (!observedState.enabled) throw new Error("Fusion is off for this thread.");
    if (observedState.run?.id === runId && recoverFailedRoute(observedState.run) === undefined) {
      return observedState.run;
    }
    const result = await withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      if (!state.enabled) throw new Error("Fusion is off for this thread.");
      const previousRun = state.run;
      if (previousRun?.id === runId) {
        const fallback = recoverFailedRoute(previousRun);
        if (fallback === undefined) return { run: previousRun, previousRun: null };
        const run = createRun(
          fallback,
          runId,
          {
            automaticRouting: false,
            workerHarnesses: previousRun.workerHarnesses,
            routeDecisionTierId: previousRun.routeDecisionTierId,
            cascadeJudgeTierId: previousRun.cascadeJudgeTierId,
          },
          previousRun.prompt,
          previousRun.startedAt
        );
        const recovered: FusionRun = {
          ...run,
          routeSelection: {
            kind: "fallback",
            eligible: routableFusionPatterns(previousRun.workerHarnesses, null),
          },
        };
        await writeState(threadId, { ...state, run: recovered });
        bb.log.warn(`Fusion resumed a queued routing failure with ${fallback} in ${threadId}.`);
        return { run: recovered, previousRun: null };
      }
      const run = createRun(
        state.nextPattern,
        runId,
        {
          automaticRouting: state.automaticRouting,
          routeDecisionTierId: state.routeDecisionTierId,
          cascadeJudgeTierId: state.cascadeJudgeTierId,
          workerHarnesses: state.workerHarnesses,
        },
        prompt
      );
      await writeState(threadId, { ...state, run });
      return { run, previousRun };
    });
    if (
      result.previousRun !== null &&
      !["ready", "cancelled", "failed"].includes(result.previousRun.phase)
    ) {
      await cleanupRunChildren(result.previousRun, true);
    }
    return result.run;
  }

  async function failRun(threadId: string, run: FusionRun, signal: AbortSignal) {
    const cleanupRun = await withThreadLock(threadId, async () => {
      const latest = await readState(threadId);
      if (latest.run?.id !== run.id) return run;
      const current = latest.run;
      if (["ready", "cancelled", "failed"].includes(current.phase)) return current;
      const terminal = transitionRun(
        current,
        signal.aborted || !latest.enabled ? "cancel" : "fail"
      );
      if (terminal === null) return current;
      await writeState(threadId, { ...latest, run: terminal });
      return terminal;
    });
    await cleanupRunChildren(cleanupRun, true);
  }

  async function routeIfNeeded(threadId: string, run: FusionRun, signal: AbortSignal) {
    if (run.phase !== "routing") return run;
    const needsDefaults =
      run.routeSelection === undefined &&
      ((run.automaticRouting &&
        (run.routeDecisionTierId === null || run.cascadeJudgeTierId === null)) ||
        (run.pattern === "cascade" && run.cascadeJudgeTierId === null));
    const status = needsDefaults ? await providerHub.tierStatus() : null;
    const profile =
      status === null || status.error !== null
        ? null
        : effectiveDecisionTierId(
            null,
            status.defaultedIds,
            new Set(status.tiers.map((tier) => tier.id))
          );
    const configuredRun = {
      ...run,
      routeDecisionTierId: run.routeDecisionTierId ?? profile,
      cascadeJudgeTierId: run.cascadeJudgeTierId ?? profile,
    };
    return applyRoute(
      threadId,
      configuredRun,
      await routePrompt(threadId, configuredRun, signal),
      signal
    );
  }

  async function throwRunFailure(
    threadId: string,
    run: FusionRun,
    signal: AbortSignal,
    cause: unknown
  ): Promise<never> {
    if (!signal.aborted) {
      const current = (await readState(threadId)).run;
      const detail = cause instanceof Error ? cause.message : "Unknown error.";
      const phase = current?.id === run.id ? current.phase : run.phase;
      bb.log.warn(`Fusion ${phase} failed in ${threadId}: ${detail.slice(0, 500)}`);
      await failRun(threadId, run, signal);
    }
    throw new Error(
      signal.aborted
        ? "Fusion was interrupted. Its saved run can be resumed."
        : "Fusion could not finish this run. Check Fusion progress and retry."
    );
  }

  async function driveRun(
    threadId: string,
    projectId: string,
    run: FusionRun,
    signal: AbortSignal
  ) {
    try {
      let current = run;
      if (current.phase === "ready") {
        if (!current.completionConfirmed) await cleanupRunChildren(current, false);
        return current;
      }
      if (current.phase === "cancelled" || current.phase === "failed") {
        throw new Error("Fusion run is no longer active.");
      }
      current = await routeIfNeeded(threadId, current, signal);
      if (signal.aborted) throw new Error("Fusion run was cancelled.");
      const completedRun = await runStages(threadId, projectId, current, signal);
      await cleanupRunChildren(completedRun, false);
      return completedRun;
    } catch (cause) {
      return throwRunFailure(threadId, run, signal, cause);
    }
  }

  async function executeRun(
    threadId: string,
    projectId: string,
    prompt: string,
    signal: AbortSignal,
    onRunId: (runId: string) => void
  ) {
    const run = await beginRun(threadId, prompt);
    onRunId(run.id);
    return toolResult(await driveRun(threadId, projectId, run, signal));
  }

  async function resumeRun(
    threadId: string,
    projectId: string,
    runId: string,
    signal: AbortSignal
  ) {
    const state = await readState(threadId);
    if (!state.enabled) throw new Error("Fusion is off for this thread.");
    if (state.run?.id !== runId || !isRecoverableRun(state.run)) {
      throw new Error("The saved Fusion run is unavailable or already finished.");
    }
    return toolResult(await driveRun(threadId, projectId, state.run, signal));
  }

  function isRecoverableRun(run: FusionRun): boolean {
    return !isTerminalRun(run) || (run.phase === "ready" && !run.completionConfirmed);
  }

  async function statusRun(threadId: string) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      const run = state.run !== null && isRecoverableRun(state.run) ? state.run : null;
      return {
        enabled: state.enabled,
        runId: run?.id ?? null,
        phase: run?.phase ?? null,
        pattern: run?.pattern ?? null,
      };
    });
  }

  function completedRunState(state: FusionThreadState, runId: string): FusionThreadState {
    if (state.run?.id !== runId) throw new Error("The Fusion run is unavailable.");
    const run = confirmRun(state.run);
    return run === state.run ? state : { ...state, run };
  }

  async function completeRun(threadId: string, runId: string) {
    return withThreadLock(threadId, async () => {
      const state = await readState(threadId);
      const completed = completedRunState(state, runId);
      return completed === state ? state : writeState(threadId, completed);
    });
  }

  function validateExecutionRequest(state: FusionThreadState, resumeRunId: string | null) {
    if (!state.enabled) throw new Error("Fusion is off for this thread.");
    if (resumeRunId === null) return;
    if (state.run?.id !== resumeRunId || !isRecoverableRun(state.run)) {
      throw new Error("The saved Fusion run is unavailable or already finished.");
    }
  }

  function canCoalesceExecution(
    active: ActiveExecution | undefined,
    identity: string,
    resumeRunId: string | null
  ): boolean {
    return (
      active !== undefined &&
      !active.settled &&
      (active.identity === identity || (resumeRunId !== null && active.runId === resumeRunId))
    );
  }

  function createActiveExecution(
    identity: string,
    resumeRunId: string | null,
    context: ToolContext,
    execute: (signal: AbortSignal, onRunId: (runId: string) => void) => Promise<string>
  ): ActiveExecution {
    const controller = new AbortController();
    const relayAbort = () => controller.abort();
    if (context.signal.aborted) controller.abort();
    else context.signal.addEventListener("abort", relayAbort, { once: true });
    const entry: ActiveExecution = {
      identity,
      runId: resumeRunId,
      settled: false,
      controller,
      promise: Promise.resolve(""),
    };
    entry.promise = Promise.resolve()
      .then(() =>
        execute(controller.signal, (runId) => {
          if (activeRuns.get(context.threadId) === entry) entry.runId = runId;
        })
      )
      .finally(() => {
        entry.settled = true;
        context.signal.removeEventListener("abort", relayAbort);
        if (activeRuns.get(context.threadId) === entry) activeRuns.delete(context.threadId);
      });
    return entry;
  }

  async function invokeExecution(
    identity: string,
    context: ToolContext,
    resumeRunId: string | null,
    execute: (signal: AbortSignal, onRunId: (runId: string) => void) => Promise<string>
  ) {
    const selected = await withThreadLock(context.threadId, async (): Promise<ActiveExecution> => {
      const state = await readState(context.threadId);
      validateExecutionRequest(state, resumeRunId);
      const active = activeRuns.get(context.threadId);
      if (active !== undefined && canCoalesceExecution(active, identity, resumeRunId))
        return active;
      active?.controller.abort();
      const entry = createActiveExecution(identity, resumeRunId, context, execute);
      activeRuns.set(context.threadId, entry);
      return entry;
    });
    return selected.promise;
  }

  function parseToolInput(input: unknown) {
    const envelope = toolInput.parse(input);
    switch (envelope.action) {
      case "run":
        return runInput.parse(envelope);
      case "resume":
        return resumeInput.parse(envelope);
      case "status":
        return statusInput.parse(envelope);
      case "complete":
        return completeInput.parse(envelope);
    }
  }

  async function invokeRun(input: unknown, context: ToolContext) {
    const action = parseToolInput(input);
    if (action.action === "complete") {
      const state = await completeRun(context.threadId, action.runId);
      return `Fusion run is ${state.run?.phase ?? "ready"}.`;
    }
    if (action.action === "status") return JSON.stringify(await statusRun(context.threadId));
    if (action.action === "resume") {
      return invokeExecution(`resume:${action.runId}`, context, action.runId, (signal) =>
        resumeRun(context.threadId, context.projectId, action.runId, signal)
      );
    }
    const saved = (await readState(context.threadId)).run;
    if (saved?.id.startsWith("fusion-queue:") && saved.prompt === action.prompt) {
      if (saved.phase === "ready" || (saved.pattern === "critique" && saved.phase === "revising")) {
        return toolResult(saved);
      }
      throw new Error("Fusion manages this run through the queued turn.");
    }
    return invokeExecution(`run:${action.prompt}`, context, null, (signal, onRunId) =>
      executeRun(context.threadId, context.projectId, action.prompt, signal, onRunId)
    );
  }

  function publicCliState(state: FusionThreadState) {
    const run = state.run !== null && isRecoverableRun(state.run) ? state.run : null;
    const lastRun = state.run;
    const now = Date.now();
    return {
      enabled: state.enabled,
      nextPattern: state.nextPattern,
      progressMode: state.progressMode,
      automaticRouting: state.automaticRouting,
      routeDecisionTierId: state.routeDecisionTierId,
      cascadeJudgeTierId: state.cascadeJudgeTierId,
      workerHarnesses: state.workerHarnesses,
      legacyWorkerTierIds: state.legacyWorkerTierIds,
      lastRoute:
        state.run?.routeSelection === undefined
          ? null
          : { pattern: state.run.pattern, ...state.run.routeSelection },
      lastCascadeBranch: lastRun?.pattern === "cascade" ? cascadeFlowPath(lastRun).last : null,
      lastRunStages:
        lastRun === null
          ? []
          : fusionProgressModel(lastRun).steps.map((step) => ({
              id: step.id,
              state: step.state,
              visits: step.visits,
              elapsedSeconds: fusionStageElapsedSeconds(lastRun, step, now),
            })),
      run:
        run === null
          ? null
          : {
              id: run.id,
              pattern: run.pattern,
              phase: run.phase,
              startedAt: run.startedAt,
              ...(run.pattern === "cascade"
                ? { cascadeJudgePass: run.cascadeJudgePass, cascadeOutcome: run.cascadeOutcome }
                : {}),
            },
    };
  }

  function cliStatusText(state: FusionThreadState) {
    const phase =
      state.run === null || !isRecoverableRun(state.run)
        ? ""
        : ` · ${state.run.pattern} ${state.run.phase}`;
    return `Fusion ${state.enabled ? "on" : "off"} · next pattern ${state.nextPattern}${phase}`;
  }

  async function runFusionCli(argv: string[]) {
    const parsed = parseFusionCommand(argv);
    if (parsed.kind === "help") return { exitCode: 0, stdout: usage };
    if (parsed.kind === "invalid") return { exitCode: 1, stderr: usage };
    const state =
      parsed.command === "status"
        ? await readState(parsed.threadId)
        : await setEnabled(parsed.threadId, parsed.command === "on");
    return {
      exitCode: 0,
      stdout: parsed.json ? JSON.stringify(publicCliState(state)) : cliStatusText(state),
    };
  }

  bb.rpc.register(rpcContract, {
    fusion_defaults_get: async () => {
      const [defaults, decisions, suggestedHarness] = await Promise.all([
        readDefaults(),
        decisionSetupStatus(),
        systemDefaultHarness(),
      ]);
      return { defaults, decisions, suggestedHarness };
    },
    fusion_defaults_set: (defaults) => writeDefaults(defaults),
    fusion_state_get: ({ threadId }) => readState(threadId),
    fusion_set_enabled: ({ threadId, enabled }) => setEnabled(threadId, enabled),
    fusion_set_pattern: ({ threadId, pattern }) => setPattern(threadId, pattern),
    fusion_set_progress_mode: ({ threadId, mode }) => setProgressMode(threadId, mode),
    fusion_set_worker_harness: ({ threadId, role, harness }) =>
      setWorkerHarness(threadId, role, harness),
    fusion_set_decision_settings: ({ threadId, ...settings }) =>
      setDecisionSettings(threadId, settings),
    fusion_decisions_get: async ({ threadId }) => {
      const [decisions, state, suggestedHarness] = await Promise.all([
        decisionSetupStatus(),
        readState(threadId),
        systemDefaultHarness(),
      ]);
      return {
        decisions,
        selected: {
          automaticRouting: state.automaticRouting,
          routeDecisionTierId: state.routeDecisionTierId,
          cascadeJudgeTierId: state.cascadeJudgeTierId,
        },
        suggestedHarness,
        legacyWorkerTierIds: state.legacyWorkerTierIds,
      };
    },
  });

  recheckDispatch = registerFusionDispatch(bb, {
    async isEnabled(threadId) {
      const stored = await bb.storage.kv.get<unknown>(stateKey(threadId));
      return stored !== undefined && enabledStateSchema.parse(stored).enabled;
    },
    async hasFailed(threadId, runId) {
      const run = (await readState(threadId)).run;
      return (
        run?.id === runId &&
        (run.phase === "cancelled" ||
          (run.phase === "failed" && recoverFailedRoute(run) === undefined))
      );
    },
    run(request) {
      return invokeExecution(request.runId, request, null, async (signal, onRunId) => {
        const run = await beginRun(
          request.threadId,
          request.prompt.slice(0, 65_536),
          request.runId
        );
        onRunId(run.id);
        const attachments = request.input.filter(
          (part) => part.type !== "text" || part.mentions.length > 0
        );
        if (attachments.length > 0) workerInputs.set(run.id, attachments);
        try {
          return handoffDraft(await driveRun(request.threadId, request.projectId, run, signal));
        } finally {
          workerInputs.delete(run.id);
        }
      });
    },
    async markDispatched(threadId, runId) {
      await withThreadLock(threadId, async () => {
        const state = await readState(threadId);
        if (state.run?.id !== runId || state.run.replyDispatched) return;
        await writeState(threadId, { ...state, run: { ...state.run, replyDispatched: true } });
      });
    },
    async completeReply(threadId) {
      if ((await bb.storage.kv.get(stateKey(threadId))) === undefined) return;
      await withThreadLock(threadId, async () => {
        const state = await readState(threadId);
        const run = state.run;
        if (!state.enabled || run === null || !run.replyDispatched || run.completionConfirmed) {
          return;
        }
        if (run.phase !== "ready" && run.phase !== "revising") return;
        await writeState(threadId, completedRunState(state, run.id));
      });
    },
    async cancel(threadId, runId) {
      const run = (await readState(threadId)).run;
      if (run?.id !== runId) return;
      const controller = new AbortController();
      controller.abort();
      await failRun(threadId, run, controller.signal);
    },
  });

  bb.agents.registerTool({
    name: "fusion_run",
    description:
      "Inspect, run, or explicitly resume one per-prompt Fusion workflow and return hidden worker output to the current visible agent.",
    parameters: toolInput,
    instructions:
      "Fusion runs worker stages before ordinary turns. Use the handoff provided with the current prompt. Use this tool to inspect runs and explicitly recover older runs when requested.",
    async execute(input, context) {
      return invokeRun(input, context);
    },
  });

  bb.agents.configure((context) => {
    const enabled =
      context.pluginMetadata.fusionEnabled === true && context.pluginMetadata.fusionWorker !== true;
    return enabled
      ? {
          tools: ["fusion_run"],
          skills: ["fusion"],
          instructions:
            "Fusion runs its per-prompt worker stages before ordinary turns. Use the handoff provided with the current prompt. Use fusion_run to inspect runs and explicitly recover older runs when requested.",
        }
      : { tools: [], skills: [] };
  });

  const usage = [
    "Usage:",
    "  bb fusion status --thread-id <id> [--json]",
    "  bb fusion on --thread-id <id> [--json]",
    "  bb fusion off --thread-id <id> [--json]",
  ].join("\n");
  bb.cli.register({
    name: "fusion",
    summary: "Inspect or toggle Fusion for a thread",
    commands: [
      {
        name: "status",
        summary: "Show Fusion settings and phase",
        usage: "bb fusion status --thread-id <id> [--json]",
      },
      {
        name: "on",
        summary: "Enable Fusion for a thread",
        usage: "bb fusion on --thread-id <id> [--json]",
      },
      {
        name: "off",
        summary: "Disable Fusion for a thread",
        usage: "bb fusion off --thread-id <id> [--json]",
      },
    ],
    async run(argv) {
      return runFusionCli(argv);
    },
  });
}
