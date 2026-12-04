import { createHash } from "node:crypto";
import {
  experimental_BbHttpError,
  experimental_PluginRpcCallError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeQueueEntry,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createRun,
  defaultFusionDefaults,
  emptyWorkerHarnesses,
  fusionProgressModel,
  fusionThreadStateSchema,
  transitionRun,
  type WorkerRole,
} from "./lib/fusion.js";
import plugin from "./server.js";

type RunContext = { threadId: string; projectId: string; signal: AbortSignal };
type CapturedTool = {
  name: string;
  parameters: unknown;
  execute: (input: unknown, context: RunContext) => Promise<string>;
};
type AgentConfig = (context: { pluginMetadata: Record<string, unknown> }) => {
  tools?: string[];
  skills?: string[];
  instructions?: string;
};
type RouteChoice = "single" | "cascade" | "critique" | null;
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
type Gate = { started: Deferred<void>; release: Deferred<void> };
type ProviderRequest = {
  method: string;
  input: {
    tier?: string;
    input?: string;
    questions?: { name: string; choices?: { value: string }[] }[];
  } | null;
};

function deferred<T>(): Deferred<T> {
  let resolve = (_value: T) => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeGate(): Gate {
  return { started: deferred<void>(), release: deferred<void>() };
}

async function providerDecision(
  request: ProviderRequest,
  decisionTiers: string[],
  decisionInputs: string[],
  decisionChoices: string[][],
  takeGate: () => Gate | null,
  routeChoice: RouteChoice,
  judgeChoices: ("accept" | "escalate")[]
) {
  if (request.input === null) {
    throw new experimental_PluginRpcCallError({
      code: "invalid_input",
      message: "Decisions input is required.",
    });
  }
  if (request.input.tier !== undefined) decisionTiers.push(request.input.tier);
  if (request.input.input !== undefined) decisionInputs.push(request.input.input);
  const gate = takeGate();
  if (gate !== null) {
    gate.started.resolve();
    await gate.release.promise;
  }
  const question = request.input.questions?.[0];
  const routeOptions = question?.choices?.map(({ value }) => value) ?? [];
  if (question?.name === "pattern") decisionChoices.push(routeOptions);
  if (question?.name === "pattern" && routeChoice === null) {
    return { ok: true, model: "decision-model", answers: [{ type: "refusal", name: "pattern" }] };
  }
  const choice =
    question?.name === "pattern"
      ? routeChoice !== null && routeOptions.includes(routeChoice)
        ? routeChoice
        : (routeOptions[0] ?? routeChoice)
      : (judgeChoices.shift() ?? "escalate");
  const probabilities =
    question?.choices?.map(({ value }) => ({
      value,
      probability: value === choice ? 0.9 : 0.1,
    })) ?? [];
  return {
    ok: true,
    model: "decision-model",
    answers: [{ type: "choice", name: question?.name, choice, probabilities, confidence: 0.9 }],
    usage: { inputTokens: 1, outputTokens: 1 },
  };
}

async function providerRpc(
  request: ProviderRequest,
  tiers: Record<string, unknown>,
  rpcMethods: string[],
  decisionTiers: string[],
  decisionInputs: string[],
  decisionChoices: string[][],
  takeGate: () => Gate | null,
  routeChoice: RouteChoice,
  judgeChoices: ("accept" | "escalate")[]
) {
  rpcMethods.push(request.method);
  if (request.method === "tier_list") return { tiers, defaultedIds: ["judge"] };
  if (request.method !== "decide") throw new Error("Unknown Provider Hub method.");
  return providerDecision(
    request,
    decisionTiers,
    decisionInputs,
    decisionChoices,
    takeGate,
    routeChoice,
    judgeChoices
  );
}

function instrumentHost(bb: BbPluginApi, outputByThread = new Map<string, string>()) {
  let tool: CapturedTool | undefined;
  let configure: AgentConfig | undefined;
  let nextWorkerId = 0;
  let nextSpawnGate: Gate | null = null;
  let nextSpawnFailure: Error | undefined;
  let nextDecisionGate: Gate | null = null;
  let nextWaitGate: (Gate & { threadId?: string }) | null = null;
  let nextMetadataGate: Gate | null = null;
  let routeChoice: RouteChoice = "critique";
  const judgeChoices: ("accept" | "escalate")[] = [];
  let nextReceiptReadGate: { key: string; gate: Gate } | null = null;
  const receiptPersistedKeys = new Set<string>();
  let metadataFailures = 0;
  const spawned: Record<string, unknown>[] = [];
  const archived: string[] = [];
  const stopped: string[] = [];
  const rpcMethods: string[] = [];
  const decisionTiers: string[] = [];
  const decisionInputs: string[] = [];
  const decisionChoices: string[][] = [];
  const metadataCalls: boolean[] = [];
  const tiers = {
    fast: { provider: "provider-a", model: "model-fast", effort: "low" },
    judge: { provider: "provider-b", model: "model-judge", effort: "medium" },
    strong: { provider: "provider-c", model: "model-strong", effort: "high" },
    reviewer: { provider: "provider-d", model: "model-review", effort: "medium" },
  };
  const agents = new Proxy(bb.agents, {
    get(target, property) {
      if (property === "registerTool") {
        return (registration: unknown) => {
          tool = registration as CapturedTool;
        };
      }
      if (property === "configure") {
        return (registration: unknown) => {
          configure = registration as AgentConfig;
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const plugins = new Proxy(bb.sdk.plugins, {
    get(target, property) {
      if (property === "list") {
        return async () => ({ plugins: [{ id: "provider-hub", status: "running" }] });
      }
      if (property === "callRpc") {
        return (request: ProviderRequest) =>
          providerRpc(
            request,
            tiers,
            rpcMethods,
            decisionTiers,
            decisionInputs,
            decisionChoices,
            () => {
              const gate = nextDecisionGate;
              nextDecisionGate = null;
              return gate;
            },
            routeChoice,
            judgeChoices
          );
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const threads = new Proxy(bb.sdk.threads, {
    get(target, property) {
      if (property === "get" || property === "queue" || property === "queuedMessages") {
        return Reflect.get(target, property);
      }
      if (property === "spawn") {
        return async (request: Record<string, unknown>) => {
          if (nextSpawnFailure !== undefined) {
            const failure = nextSpawnFailure;
            nextSpawnFailure = undefined;
            throw failure;
          }
          const threadId = `hidden-${++nextWorkerId}`;
          spawned.push(request);
          outputByThread.set(threadId, `${String(request.title)} output ${threadId}`);
          const gate = nextSpawnGate;
          nextSpawnGate = null;
          if (gate !== null) {
            gate.started.resolve();
            await gate.release.promise;
          }
          return { id: threadId };
        };
      }
      if (property === "wait") {
        return async (request: {
          threadId: string;
          status: "idle" | "error";
          signal: AbortSignal;
        }) => {
          if (request.status === "error") {
            return new Promise((_, reject) => {
              request.signal.addEventListener("abort", () => reject(new Error("wait cancelled")), {
                once: true,
              });
            });
          }
          const gate =
            nextWaitGate?.threadId === undefined || nextWaitGate.threadId === request.threadId
              ? nextWaitGate
              : null;
          if (gate !== null) {
            nextWaitGate = null;
            gate.started.resolve();
            await new Promise<void>((resolve, reject) => {
              if (request.signal.aborted) {
                reject(new Error("wait cancelled"));
                return;
              }
              const aborted = () => reject(new Error("wait cancelled"));
              request.signal.addEventListener("abort", aborted, { once: true });
              void gate.release.promise.then(() => {
                request.signal.removeEventListener("abort", aborted);
                resolve();
              });
            });
          }
          if (request.signal.aborted) throw new Error("wait cancelled");
          return { status: "idle" };
        };
      }
      if (property === "output") {
        return async ({ threadId }: { threadId: string }) => ({
          output: outputByThread.get(threadId) ?? null,
        });
      }
      if (property === "archive") {
        return async ({ threadId }: { threadId: string }) => {
          archived.push(threadId);
        };
      }
      if (property === "stop") {
        return async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
        };
      }
      if (property === "updatePluginMetadata") {
        return async (request: { set?: { fusionEnabled?: boolean } }) => {
          const enabled = request.set?.fusionEnabled;
          if (enabled !== undefined) metadataCalls.push(enabled);
          const gate = nextMetadataGate;
          nextMetadataGate = null;
          if (gate !== null) {
            gate.started.resolve();
            await gate.release.promise;
          }
          if (metadataFailures > 0) {
            metadataFailures -= 1;
            throw new Error("synthetic metadata failure");
          }
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const sdk = new Proxy(bb.sdk, {
    get(target, property) {
      if (property === "plugins") return plugins;
      if (property === "threads") return threads;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const storage = new Proxy(bb.storage, {
    get(target, property, receiver) {
      if (property !== "kv") return Reflect.get(target, property, receiver);
      const kv = Reflect.get(target, property, receiver);
      return new Proxy(kv, {
        get(kvTarget, kvProperty, kvReceiver) {
          if (kvProperty === "set") {
            const set = Reflect.get(kvTarget, kvProperty, kvReceiver) as (
              key: string,
              value: unknown
            ) => Promise<unknown>;
            return async (key: string, value: unknown) => {
              const result = await set.call(kvTarget, key, value);
              const state = fusionThreadStateSchema.safeParse(value);
              if (state.success && (state.data.run?.receipts.length ?? 0) > 0) {
                receiptPersistedKeys.add(key);
              }
              return result;
            };
          }
          if (kvProperty === "get") {
            const get = Reflect.get(kvTarget, kvProperty, kvReceiver) as (
              key: string
            ) => Promise<unknown>;
            return async (key: string) => {
              const pending = nextReceiptReadGate;
              if (pending?.key === key && receiptPersistedKeys.has(key)) {
                nextReceiptReadGate = null;
                pending.gate.started.resolve();
                await pending.gate.release.promise;
              }
              return get.call(kvTarget, key);
            };
          }
          const value = Reflect.get(kvTarget, kvProperty, kvReceiver);
          return typeof value === "function" ? value.bind(kvTarget) : value;
        },
      });
    },
  }) as BbPluginApi["storage"];
  const api = new Proxy(bb, {
    get(target, property, receiver) {
      if (property === "agents") return agents;
      if (property === "sdk") return sdk;
      if (property === "storage") return storage;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as BbPluginApi;
  return {
    api,
    get tool() {
      return tool;
    },
    get configure() {
      return configure;
    },
    spawned,
    archived,
    stopped,
    rpcMethods,
    decisionTiers,
    decisionInputs,
    decisionChoices,
    metadataCalls,
    outputByThread,
    failNextSpawn(error = new Error("synthetic spawn failure")) {
      nextSpawnFailure = error;
    },
    deferNextSpawn() {
      const gate = makeGate();
      nextSpawnGate = gate;
      return { started: gate.started.promise, release: () => gate.release.resolve() };
    },
    deferNextDecision() {
      const gate = makeGate();
      nextDecisionGate = gate;
      return { started: gate.started.promise, release: () => gate.release.resolve() };
    },
    deferNextWait(threadId?: string) {
      const gate = { ...makeGate(), threadId };
      nextWaitGate = gate;
      return { started: gate.started.promise, release: () => gate.release.resolve() };
    },
    deferNextMetadataUpdate() {
      const gate = makeGate();
      nextMetadataGate = gate;
      return { started: gate.started.promise, release: () => gate.release.resolve() };
    },
    failNextMetadataUpdate() {
      metadataFailures += 1;
    },
    deferNextReadAfterReceipt(threadId: string) {
      const gate = makeGate();
      nextReceiptReadGate = { key: `thread:${encodeURIComponent(threadId)}`, gate };
      return { started: gate.started.promise, release: () => gate.release.resolve() };
    },
    setRouteChoice(choice: RouteChoice) {
      routeChoice = choice;
    },
    setJudgeChoices(...choices: ("accept" | "escalate")[]) {
      judgeChoices.splice(0, judgeChoices.length, ...choices);
    },
  };
}

function context(threadId: string, controller = new AbortController()): RunContext {
  return { threadId, projectId: "project-a", signal: controller.signal };
}

function readState(harness: ReturnType<typeof createFakePluginHost>["harness"], threadId: string) {
  return harness.behavior
    .callRpc("fusion_state_get", { threadId })
    .then((value) => fusionThreadStateSchema.parse(value));
}

async function assignLegacyTier(
  harness: ReturnType<typeof createFakePluginHost>["harness"],
  input: { threadId: string; role: string; tierId: string | null }
) {
  const state = await readState(harness, input.threadId);
  if (input.role === "route" || input.role === "cascadeJudge") {
    return harness.behavior.callRpc("fusion_set_decision_settings", {
      threadId: input.threadId,
      automaticRouting: input.role === "route" ? input.tierId !== null : state.automaticRouting,
      routeDecisionTierId: input.role === "route" ? input.tierId : state.routeDecisionTierId,
      cascadeJudgeTierId: input.role === "cascadeJudge" ? input.tierId : state.cascadeJudgeTierId,
    });
  }
  const role = input.role as WorkerRole;
  const response = await harness.behavior.callRpc("fusion_decisions_get", {
    threadId: input.threadId,
  });
  const decisions = response as {
    decisions: { tiers: { id: string; provider: string; model: string; effort: string }[] };
  };
  const profile = decisions.decisions.tiers.find(({ id }) => id === input.tierId);
  if (input.tierId !== null && profile === undefined) {
    throw new Error(`Test Provider Hub profile ${input.tierId} is missing.`);
  }
  return harness.behavior.callRpc("fusion_set_worker_harness", {
    threadId: input.threadId,
    role,
    harness:
      profile === undefined
        ? null
        : {
            providerId: profile.provider,
            model: profile.model,
            reasoningLevel: profile.effort,
          },
  });
}

async function runToolWithDiagnostics(
  tool: CapturedTool,
  input: unknown,
  threadId: string,
  host: ReturnType<typeof instrumentHost>,
  harness: ReturnType<typeof createFakePluginHost>["harness"]
) {
  try {
    return await tool.execute(input, context(threadId));
  } catch (cause) {
    const state = await readState(harness, threadId);
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `${message}; route choices ${JSON.stringify(host.decisionChoices)}, run ${state.run?.pattern ?? "none"}/${state.run?.phase ?? "none"}, workers ${JSON.stringify(state.run?.workerHarnesses)}, spawned ${host.spawned.length}`
    );
  }
}

describe("Fusion plugin state", () => {
  it.each(["normal", "unborn checkout", "previous route failure", "cascade", "critique"])(
    "hands a private draft to the original queued send (%s)",
    async (scenario) => {
      const unborn = scenario === "unborn checkout";
      const route = scenario === "cascade" || scenario === "critique" ? scenario : "single";
      const workerCount = { single: 1, cascade: 2, critique: 4 }[route];
      const threadId = "normal-send";
      const thread = makeThreadResponse({
        id: threadId,
        projectId: "project-a",
        environmentId: "env-working-checkout",
        status: "idle",
      });
      const input = [{ type: "text" as const, text: "Explain the flow.", mentions: [] }];
      let row = makeQueueEntry({
        id: "queue-normal-send",
        threadId,
        initiator: "user",
        content: input,
        waitingOn: { kind: "plugin", pluginId: "fusion", reason: "Fusion is preparing this turn." },
      });
      let queued = false;
      const schedules: (number | null | undefined)[] = [];
      const { bb, harness } = createFakePluginHost({
        pluginId: "fusion",
        sdk: {
          threads: {
            get: async () => thread,
            queue: {
              list: async (args) =>
                queued && (args?.waitHolder === undefined || row.waitingOn?.kind === "plugin")
                  ? [row]
                  : [],
            },
            queuedMessages: {
              update: async ({ queuedMessageId, input, expectedUpdatedAt, sendAt }) => {
                expect(queuedMessageId).toBe(row.id);
                expect(expectedUpdatedAt).toBe(row.updatedAt);
                schedules.push(sendAt);
                row = {
                  ...row,
                  content: input ?? row.content,
                  sendAt: sendAt ?? null,
                  updatedAt: row.updatedAt + 1,
                };
                return row;
              },
            },
          },
        },
      });
      const host = instrumentHost(bb);
      try {
        await plugin(host.api);
        await assignLegacyTier(harness, { threadId, role: "single", tierId: "fast" });
        await assignLegacyTier(harness, {
          threadId,
          role: "route",
          tierId: route === "single" ? null : "judge",
        });
        if (route !== "single") {
          host.setRouteChoice(route);
          if (route === "cascade") host.setJudgeChoices("escalate", "accept");
          for (const role of route === "cascade"
            ? ["cascadeDraft", "cascadeJudge", "cascadeRepair"]
            : ["critiquePrimary", "critiqueCritic"]) {
            await assignLegacyTier(harness, { threadId, role, tierId: "fast" });
          }
        }
        const hook = harness.inspection.registrations.hooks["message.dispatch"];
        if (hook === null) throw new Error("Fusion did not register a dispatch hook.");
        const attempt = makeMessageDispatchHookContext({
          thread,
          initiator: "user",
          input: { blocks: input },
        });
        expect(await hook(attempt)).toEqual({ action: "proceed" });
        await harness.behavior.callRpc("fusion_set_enabled", { threadId, enabled: true });
        expect(await hook(attempt)).toMatchObject({ action: "wait" });
        expect(await hook({ ...attempt, initiator: "system" })).toEqual({ action: "proceed" });
        if (scenario === "previous route failure") {
          const state = await readState(harness, threadId);
          const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
          const run = createRun(
            "single",
            `fusion-queue:${row.id}:${hash}`,
            { ...state, automaticRouting: true },
            input[0]?.text
          );
          await bb.storage.kv.set(`thread:${threadId}`, {
            ...state,
            run: transitionRun(run, "fail"),
          });
          expect(await hook({ ...attempt, queuedMessages: [row] })).toMatchObject({
            action: "wait",
            reason: "Fusion is preparing this turn.",
          });
        }
        if (unborn) {
          host.failNextSpawn(
            new experimental_BbHttpError({
              status: 409,
              code: "environment_provider_rejected",
              message: "This project checkout has no usable git branch.",
              body: null,
            })
          );
        }
        queued = true;
        await harness.behavior.emitThreadEvent("message.queued", { entry: row });
        await expect.poll(() => row.content.length).toBe(2);
        expect(row.content[0]).toEqual(input[0]);
        const handoff = row.content[1];
        expect(handoff).toMatchObject({ type: "text", visibility: "agent-only" });
        if (handoff?.type !== "text") throw new Error("Expected a private draft.");
        expect(handoff.text).toContain(
          {
            single: "Fusion single output hidden-1",
            cascade: "Fusion cascadeRepair output hidden-2",
            critique: "Fusion critiqueCritic output hidden-4",
          }[route]
        );
        if (route !== "single") {
          expect((await readState(harness, threadId)).run).toMatchObject({
            pattern: route,
            routeSelection: { kind: "decisions", eligible: ["single", route] },
          });
        }
        expect(handoff.text).not.toMatch(/fusion-queue:|"runId"|"draft":/);
        expect(await hook({ ...attempt, queuedMessages: [row] })).toEqual({ action: "proceed" });
        await expect.poll(() => harness.inspection.recheckCount, { timeout: 2000 }).toBe(1);
        expect(schedules).toEqual([expect.any(Number)]);
        await harness.behavior.emitThreadEvent("message.queued", { entry: row });
        expect(host.spawned).toHaveLength(workerCount);
        expect(host.spawned[0]).toMatchObject(
          unborn
            ? {
                environment: { type: "reuse", environmentId: "env-working-checkout" },
                prompt: expect.stringContaining("Prepare a read-only draft"),
              }
            : { environment: { type: "project-default" } }
        );
        queued = false;
        await harness.behavior.emitThreadEvent("thread.idle", {
          thread,
          lastAssistantText: "Earlier reply",
        });
        expect((await readState(harness, threadId)).run?.completionConfirmed).toBe(false);
        await harness.behavior.emitThreadEvent("message.dispatched", { entry: row });
        await expect
          .poll(async () => (await readState(harness, threadId)).run?.replyDispatched)
          .toBe(true);
        const answering = (await readState(harness, threadId)).run;
        if (answering === null) throw new Error("Expected the dispatched Fusion run.");
        expect(answering.completionConfirmed).toBe(false);
        const finalStage = route === "cascade" ? "outcome" : "answer";
        const answeringStage = route === "critique" ? "revision" : finalStage;
        expect(
          fusionProgressModel(answering).steps.find(({ id }) => id === answeringStage)
        ).toMatchObject({
          state: "active",
        });
        await harness.behavior.emitThreadEvent("thread.idle", {
          thread,
          lastAssistantText: "Final reply",
        });
        const completed = (await readState(harness, threadId)).run;
        if (completed === null) throw new Error("Expected the completed Fusion run.");
        expect(
          fusionProgressModel(completed).steps.find(({ id }) => id === finalStage)
        ).toMatchObject({
          state: "complete",
        });
      } finally {
        await harness.lifecycle.dispose();
      }
    }
  );

  it("detects Provider Hub Decisions without sending an inference request", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);

    const status = await harness.behavior.callRpc("fusion_decisions_get", {
      threadId: "detected-thread",
    });
    expect(status).toMatchObject({
      decisions: {
        installed: true,
        endpoint: { detected: true },
        defaultedIds: ["judge"],
      },
    });
    expect(host.rpcMethods).toContain("decide");
    expect(host.decisionTiers).toEqual([]);
    expect(host.decisionInputs).toEqual([]);
  });

  it("uses the live Hub default for automatic routing without a saved profile override", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const threadId = "default-route-thread";
    await harness.behavior.callRpc("fusion_set_enabled", { threadId, enabled: true });
    await harness.behavior.callRpc("fusion_set_decision_settings", {
      threadId,
      automaticRouting: true,
      routeDecisionTierId: null,
      cascadeJudgeTierId: null,
    });
    await assignLegacyTier(harness, { threadId, role: "single", tierId: "fast" });
    await assignLegacyTier(harness, { threadId, role: "critiquePrimary", tierId: "fast" });
    await assignLegacyTier(harness, { threadId, role: "critiqueCritic", tierId: "reviewer" });

    const result = await runToolWithDiagnostics(
      host.tool as CapturedTool,
      { action: "run", prompt: "Route this prompt" },
      threadId,
      host,
      harness
    );

    expect(JSON.parse(result)).toMatchObject({ pattern: "critique" });
    expect(host.decisionTiers).toEqual(["judge"]);
    expect((await readState(harness, threadId)).run).toMatchObject({
      automaticRouting: true,
      routeDecisionTierId: "judge",
      cascadeJudgeTierId: "judge",
    });
  });

  it("defaults off, isolates threads, persists settings across reload, and supports CLI toggles", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);

    expect((await readState(harness, "thread-a")).enabled).toBe(false);
    const enableResult = await harness.behavior.runCli(["on", "--thread-id", "thread-a"]);
    expect(enableResult.exitCode).toBe(0);
    expect((await readState(harness, "thread-a")).enabled).toBe(true);
    await Promise.all([
      harness.behavior.callRpc("fusion_set_pattern", {
        threadId: "thread-a",
        pattern: "critique",
      }),
      harness.behavior.callRpc("fusion_set_progress_mode", {
        threadId: "thread-a",
        mode: "flow",
      }),
      assignLegacyTier(harness, {
        threadId: "thread-a",
        role: "route",
        tierId: null,
      }),
    ]);

    expect((await readState(harness, "thread-b")).enabled).toBe(false);
    const reloaded = await harness.lifecycle.reload((reloadedBb) =>
      plugin(instrumentHost(reloadedBb).api)
    );
    const persisted = await readState(reloaded.harness, "thread-a");
    expect(persisted).toMatchObject({
      enabled: true,
      nextPattern: "critique",
      progressMode: "flow",
      automaticRouting: false,
      routeDecisionTierId: null,
      run: null,
    });

    const disableResult = await reloaded.harness.behavior.runCli([
      "off",
      "--thread-id",
      "thread-a",
    ]);
    expect(disableResult.exitCode).toBe(0);
    const status = await reloaded.harness.behavior.runCli([
      "status",
      "--thread-id",
      "thread-a",
      "--json",
    ]);
    expect(JSON.parse(status.stdout)).toMatchObject({ enabled: false, nextPattern: "critique" });
  });

  it("uses global harness defaults for new threads and preserves thread overrides", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    await plugin(instrumentHost(bb).api);
    const defaults = { ...defaultFusionDefaults(), pattern: "cascade" as const };
    await harness.behavior.callRpc("fusion_defaults_set", defaults);

    expect(await readState(harness, "fresh-thread")).toMatchObject({
      enabled: false,
      nextPattern: "cascade",
      workerHarnesses: emptyWorkerHarnesses(),
      legacyWorkerTierIds: {
        single: null,
        cascadeDraft: null,
        cascadeRepair: null,
        critiquePrimary: null,
        critiqueCritic: null,
      },
    });
    await harness.behavior.callRpc("fusion_set_pattern", {
      threadId: "existing-thread",
      pattern: "critique",
    });
    await harness.behavior.callRpc("fusion_defaults_set", {
      ...defaults,
      pattern: "single",
    });

    expect(await readState(harness, "existing-thread")).toMatchObject({
      enabled: false,
      nextPattern: "critique",
    });
    expect(await readState(harness, "another-fresh-thread")).toMatchObject({
      enabled: false,
      nextPattern: "single",
    });
    expect(await harness.behavior.callRpc("fusion_defaults_get", {})).toMatchObject({
      defaults: { pattern: "single" },
    });
  });

  it("conditionally registers an object-schema tool and validates each action", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);

    const configure = host.configure;
    if (configure === undefined) throw new Error("Fusion did not register agent configuration.");
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    expect(tool.name).toBe("fusion_run");
    expect((tool.parameters as { shape?: Record<string, unknown> }).shape?.action).toBeDefined();
    expect(configure({ pluginMetadata: {} }).tools).toEqual([]);
    expect(configure({ pluginMetadata: { fusionEnabled: true } }).tools).toEqual(["fusion_run"]);
    expect(
      configure({ pluginMetadata: { fusionEnabled: true, fusionWorker: true } }).tools
    ).toEqual([]);
    expect(configure({ pluginMetadata: { fusionEnabled: true } }).instructions).toContain(
      "per-prompt"
    );

    await expect(tool.execute({ action: "unknown" }, context("thread-a"))).rejects.toThrow(/.+/);
    await expect(tool.execute({ action: "run" }, context("thread-a"))).rejects.toThrow(/.+/);
    await expect(
      tool.execute({ action: "complete", prompt: "invalid" }, context("thread-a"))
    ).rejects.toThrow(/.+/);

    const callRpc = harness.behavior.callRpc as unknown as (
      method: string,
      input: unknown
    ) => Promise<unknown>;
    for (const method of [
      "fusion_run_start",
      "fusion_run_advance",
      "fusion_run_add_child",
      "fusion_run_record_receipt",
      "fusion_decide",
    ]) {
      await expect(callRpc(method, {})).rejects.toThrow(/.+/);
    }
  });

  it("routes from Single to Cascade, repairs once, and accepts on the second judge pass", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    host.setRouteChoice("cascade");
    host.setJudgeChoices("escalate", "accept");
    const setTier = async (role: string, tierId: string) =>
      assignLegacyTier(harness, { threadId: "single-to-cascade", role, tierId });
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "single-to-cascade",
      enabled: true,
    });
    await harness.behavior.callRpc("fusion_set_pattern", {
      threadId: "single-to-cascade",
      pattern: "single",
    });
    await setTier("route", "judge");
    await setTier("single", "fast");
    await setTier("cascadeDraft", "fast");
    await setTier("cascadeJudge", "judge");
    await setTier("cascadeRepair", "strong");

    const result = JSON.parse(
      await runToolWithDiagnostics(
        tool,
        { action: "run", prompt: "Route to Cascade" },
        "single-to-cascade",
        host,
        harness
      )
    );

    expect(result).toMatchObject({
      pattern: "cascade",
      phase: "ready",
      cascadeJudgePass: 2,
      cascadeOutcome: "accepted",
    });
    expect(host.decisionChoices).toEqual([["single", "cascade"]]);
    expect((await readState(harness, "single-to-cascade")).run).toMatchObject({
      pattern: "cascade",
      cascadeJudgePass: 2,
      cascadeOutcome: "accepted",
      appliedEvents: [
        "draft_started",
        "draft_completed",
        "judge_escalated:1",
        "repair_completed:1",
        "judge_accepted:2",
      ],
      routeSelection: { kind: "decisions" },
      timing: {
        elapsedMs: {
          routing: expect.any(Number),
          judging: expect.any(Number),
          repairing: expect.any(Number),
        },
      },
    });
  });

  it("fails closed when route decisions have no fully configured pattern", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "no-route-pattern-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "no-route-pattern-thread",
      role: "route",
      tierId: "judge",
    });

    await expect(
      tool.execute(
        { action: "run", prompt: "Route without configured pattern tiers" },
        context("no-route-pattern-thread")
      )
    ).rejects.toThrow("Fusion could not finish this run");

    expect(host.decisionChoices).toEqual([]);
    expect(host.spawned).toHaveLength(0);
    expect((await readState(harness, "no-route-pattern-thread")).run?.phase).toBe("failed");
  });

  it("uses the sole routable pattern without a Decisions request", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "routed-pattern-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "routed-pattern-thread",
      role: "route",
      tierId: "judge",
    });
    await assignLegacyTier(harness, {
      threadId: "routed-pattern-thread",
      role: "single",
      tierId: "fast",
    });
    host.setRouteChoice("critique");

    const result = JSON.parse(
      await runToolWithDiagnostics(
        tool,
        { action: "run", prompt: "Choose a configured pattern" },
        "routed-pattern-thread",
        host,
        harness
      )
    );

    expect(result.pattern).toBe("single");
    expect(host.decisionChoices).toEqual([]);
    expect(host.spawned).toHaveLength(1);
    expect((await readState(harness, "routed-pattern-thread")).run).toMatchObject({
      pattern: "single",
      workerHarnesses: {
        single: { providerId: "provider-a", model: "model-fast", reasoningLevel: "low" },
        cascadeDraft: null,
        critiquePrimary: null,
      },
    });
  });

  it("offers only patterns with complete live role tiers to route Decisions", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "routed-pattern-thread",
      enabled: true,
    });
    const setTier = async (role: string, tierId: string) =>
      assignLegacyTier(harness, {
        threadId: "routed-pattern-thread",
        role,
        tierId,
      });
    await setTier("route", "judge");
    await setTier("single", "fast");
    await setTier("cascadeDraft", "fast");
    await setTier("cascadeJudge", "judge");
    await setTier("cascadeRepair", "strong");
    await setTier("critiquePrimary", "fast");
    host.setRouteChoice("critique");

    const result = JSON.parse(
      await tool.execute(
        { action: "run", prompt: "Choose among fully configured patterns" },
        context("routed-pattern-thread")
      )
    );

    expect(result.pattern).toBe("single");
    expect(host.decisionChoices).toEqual([["single", "cascade"]]);
    expect((await readState(harness, "routed-pattern-thread")).run?.routeSelection).toEqual({
      kind: "decisions",
      eligible: ["single", "cascade"],
    });
  });

  it("uses the configured Single workflow when the route API returns no choice", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    const threadId = "route-no-choice";
    await harness.behavior.callRpc("fusion_set_enabled", { threadId, enabled: true });
    for (const role of ["single", "critiquePrimary", "critiqueCritic"]) {
      await assignLegacyTier(harness, { threadId, role, tierId: "fast" });
    }
    await assignLegacyTier(harness, { threadId, role: "route", tierId: "judge" });
    host.setRouteChoice(null);
    const result = JSON.parse(
      await tool.execute(
        { action: "run", prompt: "Remove a redundant status label." },
        context(threadId)
      )
    );
    expect(host.decisionChoices).toEqual([["single", "critique"]]);
    expect(result).toMatchObject({ pattern: "single", phase: "ready" });
    expect(host.spawned).toHaveLength(1);
    expect((await readState(harness, threadId)).run?.routeSelection).toEqual({
      kind: "fallback",
      eligible: ["single", "critique"],
    });
  });

  it("runs Single, Cascade, and Critique with snapshotted tiers and returns hidden output", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    const setTier = async (threadId: string, role: string, tierId: string | null) => {
      await assignLegacyTier(harness, { threadId, role, tierId });
    };
    const enable = async (threadId: string) => {
      await harness.behavior.callRpc("fusion_set_enabled", { threadId, enabled: true });
    };

    await enable("single-thread");
    await setTier("single-thread", "single", "fast");
    const singleText = await tool.execute(
      { action: "run", prompt: "Answer once" },
      context("single-thread")
    );
    const single = JSON.parse(singleText);
    expect(single).toMatchObject({
      pattern: "single",
      phase: "ready",
      answer: "Fusion single output hidden-1",
    });
    expect(single).not.toHaveProperty("childThreadIds");
    expect(host.spawned[0]).toMatchObject({
      visibility: "hidden",
      providerId: "provider-a",
      model: "model-fast",
      reasoningLevel: "low",
    });
    expect(host.archived).toContain("hidden-1");

    await enable("cascade-thread");
    await harness.behavior.callRpc("fusion_set_pattern", {
      threadId: "cascade-thread",
      pattern: "cascade",
    });
    await setTier("cascade-thread", "cascadeDraft", "fast");
    await setTier("cascade-thread", "cascadeJudge", "judge");
    await setTier("cascade-thread", "cascadeRepair", "strong");
    const cascadeSpawn = host.deferNextSpawn();
    const cascadePromise = tool.execute(
      { action: "run", prompt: "Answer with repair" },
      context("cascade-thread")
    );
    await cascadeSpawn.started;
    await setTier("cascade-thread", "cascadeJudge", "strong");
    cascadeSpawn.release();
    const cascade = JSON.parse(await cascadePromise);
    expect(cascade).toMatchObject({
      pattern: "cascade",
      phase: "ready",
      cascadeJudgePass: 3,
      cascadeOutcome: "limit",
      answer: "Fusion cascadeRepair output hidden-4",
    });
    const cascadeState = await readState(harness, "cascade-thread");
    expect(cascadeState.run).toMatchObject({
      cascadeJudgeTierId: "judge",
      decisions: [
        { role: "cascadeJudge", pass: 1, choice: "escalate", confidence: 0.9 },
        { role: "cascadeJudge", pass: 2, choice: "escalate", confidence: 0.9 },
        { role: "cascadeJudge", pass: 3, choice: "escalate", confidence: 0.9 },
      ],
      childRoles: [
        { role: "cascadeDraft", index: 0 },
        { role: "cascadeRepair", index: 1 },
        { role: "cascadeRepair", index: 2 },
      ],
    });
    expect(host.decisionTiers).toEqual(["judge", "judge", "judge"]);
    expect(host.decisionInputs.filter((input) => input.includes("Latest draft:"))).toEqual([
      expect.stringContaining("Fusion cascadeDraft output hidden-2"),
      expect.stringContaining("Fusion cascadeRepair output hidden-3"),
      expect.stringContaining("Fusion cascadeRepair output hidden-4"),
    ]);
    await tool.execute({ action: "complete", runId: cascade.runId }, context("cascade-thread"));
    const cliStatus = await harness.behavior.runCli([
      "status",
      "--thread-id",
      "cascade-thread",
      "--json",
    ]);
    expect(cliStatus.exitCode).toBe(0);
    expect(cliStatus.stdout).not.toContain("hidden-");
    expect(JSON.parse(cliStatus.stdout)).toMatchObject({
      run: null,
      progressMode: "compact",
      lastCascadeBranch: "outcome",
      lastRunStages: Object.entries({ route: 1, draft: 1, judge: 3, repair: 2, outcome: 1 }).map(
        ([id, visits]) => ({
          id,
          visits,
          state: "complete",
          elapsedSeconds: expect.any(Number),
        })
      ),
    });
    expect(
      JSON.parse(await tool.execute({ action: "status" }, context("cascade-thread")))
    ).toMatchObject({ enabled: true, runId: null, phase: null, pattern: null });
    expect(host.rpcMethods).toContain("decide");
    expect(host.rpcMethods).not.toContain("complete");

    await enable("critique-thread");
    await setTier("critique-thread", "route", "judge");
    await setTier("critique-thread", "single", "fast");
    await setTier("critique-thread", "critiquePrimary", "fast");
    await setTier("critique-thread", "critiqueCritic", "reviewer");
    host.setRouteChoice("critique");
    const routeDecision = host.deferNextDecision();
    const firstReview = host.deferNextWait("hidden-6");
    const critiquePromise = runToolWithDiagnostics(
      tool,
      { action: "run", prompt: "Answer with critique" },
      "critique-thread",
      host,
      harness
    );
    const routeStarted = await Promise.race([
      routeDecision.started.then(() => true),
      critiquePromise.then(
        () => false,
        () => false
      ),
    ]);
    if (!routeStarted) {
      await critiquePromise;
      throw new Error("Critique run completed before its route decision started.");
    }
    await setTier("critique-thread", "route", "strong");
    routeDecision.release();
    try {
      await firstReview.started;
      await vi.waitFor(async () => {
        const { run } = await readState(harness, "critique-thread");
        expect(run?.phase).toBe("critiquing");
        expect(
          run?.receipts
            .filter(({ role }) => role === "critiqueCritic")
            .map(({ index }) => index)
            .sort()
        ).toEqual([1, 2]);
      });
    } finally {
      firstReview.release();
    }
    const critiqueText = await critiquePromise;
    const critique = JSON.parse(critiqueText);
    expect(critique).toMatchObject({
      pattern: "critique",
      phase: "revising",
      draft: "Fusion critiquePrimary output hidden-5",
      critiques: [
        { index: 0, text: "Fusion critiqueCritic output hidden-6" },
        { index: 1, text: "Fusion critiqueCritic output hidden-7" },
        { index: 2, text: "Fusion critiqueCritic output hidden-8" },
      ],
    });
    const critiqueState = await readState(harness, "critique-thread");
    expect(critiqueState.run).toMatchObject({
      phase: "revising",
      automaticRouting: true,
      routeSelection: { kind: "decisions" },
      routeDecisionTierId: "judge",
      workerHarnesses: {
        critiqueCritic: {
          providerId: "provider-d",
          model: "model-review",
          reasoningLevel: "medium",
        },
      },
      childThreadIds: ["hidden-5", "hidden-6", "hidden-7", "hidden-8"],
    });
    expect(host.decisionTiers).toEqual(["judge", "judge", "judge", "judge"]);
    await setTier("critique-thread", "route", null);
    expect(await readState(harness, "critique-thread")).toMatchObject({
      automaticRouting: false,
      routeDecisionTierId: null,
      run: { automaticRouting: true, routeDecisionTierId: "judge" },
    });

    const reloadedHost = { value: undefined as ReturnType<typeof instrumentHost> | undefined };
    const reloaded = await harness.lifecycle.reload((reloadedBb) => {
      reloadedHost.value = instrumentHost(reloadedBb, new Map());
      return plugin(reloadedHost.value.api);
    });
    const resumedTool = reloadedHost.value?.tool;
    if (resumedTool === undefined) throw new Error("Fusion did not register after reload.");
    const resumed = await resumedTool.execute(
      { action: "resume", runId: critique.runId },
      context("critique-thread")
    );
    expect(resumed).toBe(critiqueText);
    expect(reloadedHost.value?.spawned).toHaveLength(0);
    await resumedTool.execute(
      { action: "complete", runId: critique.runId },
      context("critique-thread")
    );
    expect((await readState(reloaded.harness, "critique-thread")).run).toMatchObject({
      phase: "ready",
      completionConfirmed: true,
      timing: {
        enteredAt: null,
        elapsedMs: { critiquing: expect.any(Number), revising: expect.any(Number) },
      },
    });
  });

  it("spawns mixed-provider Critique workers through the BB SDK without routing through Provider Hub", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "mixed-workers",
      enabled: true,
    });
    await harness.behavior.callRpc("fusion_set_pattern", {
      threadId: "mixed-workers",
      pattern: "critique",
    });
    await harness.behavior.callRpc("fusion_set_worker_harness", {
      threadId: "mixed-workers",
      role: "critiquePrimary",
      harness: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "medium" },
    });
    await harness.behavior.callRpc("fusion_set_worker_harness", {
      threadId: "mixed-workers",
      role: "critiqueCritic",
      harness: { providerId: "anthropic", model: "claude-sonnet", reasoningLevel: "high" },
    });

    await tool.execute({ action: "run", prompt: "Mix worker providers" }, context("mixed-workers"));

    expect(host.spawned).toHaveLength(4);
    expect(host.spawned[0]).toMatchObject({
      providerId: "codex",
      model: "gpt-6.2-sol",
      reasoningLevel: "medium",
    });
    expect(host.spawned.slice(1)).toEqual(
      expect.arrayContaining(
        Array.from({ length: 3 }, () =>
          expect.objectContaining({
            providerId: "anthropic",
            model: "claude-sonnet",
            reasoningLevel: "high",
          })
        )
      )
    );
    expect(host.decisionTiers).toEqual([]);
  });

  it("starts a fresh run for a later identical prompt and coalesces concurrent duplicates", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "same-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "same-thread",
      role: "single",
      tierId: "fast",
    });
    const input = { action: "run", prompt: "Same words twice" };
    const first = JSON.parse(await tool.execute(input, context("same-thread")));
    const second = JSON.parse(await tool.execute(input, context("same-thread")));
    expect(second.runId).not.toBe(first.runId);
    expect(host.spawned).toHaveLength(2);

    const gate = host.deferNextSpawn();
    const firstConcurrent = tool.execute(input, context("same-thread"));
    const secondConcurrent = tool.execute(input, context("same-thread"));
    await gate.started;
    gate.release();
    const [firstResult, secondResult] = await Promise.all([firstConcurrent, secondConcurrent]);
    expect(firstResult).toBe(secondResult);
    expect(host.spawned).toHaveLength(3);
  });

  it("serializes overlapping enabled toggles across state and plugin metadata", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const gate = host.deferNextMetadataUpdate();
    const enabling = harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "toggle-thread",
      enabled: true,
    });
    await gate.started;
    const disabling = harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "toggle-thread",
      enabled: false,
    });
    expect((await readState(harness, "toggle-thread")).enabled).toBe(true);
    gate.release();
    await Promise.all([enabling, disabling]);
    expect(host.metadataCalls).toEqual([true, false]);
    expect((await readState(harness, "toggle-thread")).enabled).toBe(false);
  });

  it("fails closed when metadata updates fail and still cleans workers on disable", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    host.failNextMetadataUpdate();
    await expect(
      harness.behavior.callRpc("fusion_set_enabled", {
        threadId: "metadata-thread",
        enabled: true,
      })
    ).rejects.toThrow("could not synchronize");
    expect(host.metadataCalls).toEqual([true, false]);
    expect((await readState(harness, "metadata-thread")).enabled).toBe(false);

    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "metadata-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "metadata-thread",
      role: "single",
      tierId: "fast",
    });
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    const waitGate = host.deferNextWait();
    const running = tool
      .execute({ action: "run", prompt: "Disable with worker active" }, context("metadata-thread"))
      .then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    await waitGate.started;
    host.failNextMetadataUpdate();
    await expect(
      harness.behavior.callRpc("fusion_set_enabled", {
        threadId: "metadata-thread",
        enabled: false,
      })
    ).rejects.toThrow("could not synchronize");
    expect((await readState(harness, "metadata-thread")).enabled).toBe(false);
    expect(host.stopped).toContain("hidden-1");
    expect(host.archived).toContain("hidden-1");
    expect(await running).not.toContain("hidden-1");
  });

  it("cleans a child spawned after Fusion is disabled and keeps its ID out of the tool error", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "cancel-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "cancel-thread",
      role: "single",
      tierId: "fast",
    });
    const gate = host.deferNextSpawn();
    const pending = tool
      .execute({ action: "run", prompt: "Cancel during spawn" }, context("cancel-thread"))
      .then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    await gate.started;
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "cancel-thread",
      enabled: false,
    });
    gate.release();
    const message = await pending;
    expect(message).not.toContain("hidden-1");
    expect(host.stopped).toContain("hidden-1");
    expect(host.archived).toContain("hidden-1");
    expect((await readState(harness, "cancel-thread")).run).toMatchObject({
      phase: "cancelled",
      childThreadIds: [],
    });
  });

  it("cancels route selection without spawning when Fusion is disabled", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "route-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "route-thread",
      role: "route",
      tierId: "judge",
    });
    await assignLegacyTier(harness, {
      threadId: "route-thread",
      role: "single",
      tierId: "fast",
    });
    await assignLegacyTier(harness, {
      threadId: "route-thread",
      role: "cascadeDraft",
      tierId: "fast",
    });
    await assignLegacyTier(harness, {
      threadId: "route-thread",
      role: "cascadeJudge",
      tierId: "judge",
    });
    await assignLegacyTier(harness, {
      threadId: "route-thread",
      role: "cascadeRepair",
      tierId: "strong",
    });
    const gate = host.deferNextDecision();
    const pending = tool
      .execute({ action: "run", prompt: "Cancel during route" }, context("route-thread"))
      .then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    await gate.started;
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "route-thread",
      enabled: false,
    });
    gate.release();
    const message = await pending;
    expect(message).not.toContain("hidden-");
    expect(host.spawned).toHaveLength(0);
    const cancelled = await readState(harness, "route-thread");
    expect(cancelled.run?.phase).toBe("cancelled");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "route-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "route-thread",
      role: "route",
      tierId: null,
    });
    await assignLegacyTier(harness, {
      threadId: "route-thread",
      role: "single",
      tierId: "fast",
    });
    const restarted = JSON.parse(
      await tool.execute({ action: "run", prompt: "Cancel during route" }, context("route-thread"))
    );
    expect(restarted.runId).not.toBe(cancelled.run?.id);
    expect((await readState(harness, "route-thread")).run).toMatchObject({
      id: restarted.runId,
      automaticRouting: false,
      routeDecisionTierId: null,
    });
  });

  it("starts fresh with current tiers after a matching run fails", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "failed-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "failed-thread",
      role: "single",
      tierId: "fast",
    });
    host.failNextSpawn();
    const input = { action: "run", prompt: "Retry this failed prompt" };
    await expect(tool.execute(input, context("failed-thread"))).rejects.toThrow(
      "Fusion could not finish this run"
    );
    const failed = await readState(harness, "failed-thread");
    expect(failed.run?.phase).toBe("failed");
    expect(harness.inspection.logEntries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "Fusion drafting failed in failed-thread: synthetic spawn failure",
      })
    );
    await assignLegacyTier(harness, {
      threadId: "failed-thread",
      role: "single",
      tierId: "strong",
    });
    const retry = JSON.parse(await tool.execute(input, context("failed-thread")));
    expect(retry.runId).not.toBe(failed.run?.id);
    expect((await readState(harness, "failed-thread")).run).toMatchObject({
      id: retry.runId,
      workerHarnesses: {
        single: { providerId: "provider-c", model: "model-strong", reasoningLevel: "high" },
      },
    });
  });

  it("recovers persisted child output after tool cancellation and plugin reload", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "recovery-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "recovery-thread",
      role: "single",
      tierId: "fast",
    });
    const waitGate = host.deferNextWait();
    const controller = new AbortController();
    const originalCall = tool
      .execute(
        { action: "run", prompt: "Recover after reload" },
        context("recovery-thread", controller)
      )
      .then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    await waitGate.started;
    const saved = await readState(harness, "recovery-thread");
    const runId = saved.run?.id;
    expect(saved.run).toMatchObject({ phase: "drafting", childThreadIds: ["hidden-1"] });
    if (runId === undefined) throw new Error("Fusion did not persist the active run.");

    controller.abort();
    const interruptedMessage = await originalCall;
    expect(interruptedMessage).not.toContain("hidden-1");
    const reloadedHost = { value: undefined as ReturnType<typeof instrumentHost> | undefined };
    const reloaded = await harness.lifecycle.reload((reloadedBb) => {
      reloadedHost.value = instrumentHost(reloadedBb, host.outputByThread);
      return plugin(reloadedHost.value.api);
    });
    const recoveredTool = reloadedHost.value?.tool;
    if (recoveredTool === undefined) throw new Error("Fusion did not register after reload.");
    const status = JSON.parse(
      await recoveredTool.execute({ action: "status" }, context("recovery-thread"))
    );
    expect(status).toMatchObject({ runId, phase: "drafting", pattern: "single" });
    expect(status).not.toHaveProperty("childThreadIds");
    const result = JSON.parse(
      await recoveredTool.execute({ action: "resume", runId }, context("recovery-thread"))
    );
    expect(result).toMatchObject({
      runId,
      phase: "ready",
      answer: "Fusion single output hidden-1",
    });
    expect(reloadedHost.value?.spawned).toHaveLength(0);
    expect(reloadedHost.value?.archived).toContain("hidden-1");
    expect((await readState(reloaded.harness, "recovery-thread")).run).toMatchObject({
      phase: "ready",
      receipts: [{ childThreadId: "hidden-1" }],
    });
  });

  it("resumes a ready result awaiting delivery after reload, then starts later work fresh", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "ready-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "ready-thread",
      role: "single",
      tierId: "fast",
    });
    const first = JSON.parse(
      await tool.execute({ action: "run", prompt: "Deliver this answer" }, context("ready-thread"))
    );
    expect(first.phase).toBe("ready");

    const reloadedHost = { value: undefined as ReturnType<typeof instrumentHost> | undefined };
    await harness.lifecycle.reload((reloadedBb) => {
      reloadedHost.value = instrumentHost(reloadedBb, host.outputByThread);
      return plugin(reloadedHost.value.api);
    });
    const recoveredTool = reloadedHost.value?.tool;
    if (recoveredTool === undefined) throw new Error("Fusion did not register after reload.");
    const status = JSON.parse(
      await recoveredTool.execute({ action: "status" }, context("ready-thread"))
    );
    expect(status).toMatchObject({ runId: first.runId, phase: "ready", pattern: "single" });

    const recovered = JSON.parse(
      await recoveredTool.execute({ action: "resume", runId: first.runId }, context("ready-thread"))
    );
    expect(recovered).toEqual(first);
    expect(reloadedHost.value?.spawned).toHaveLength(0);
    await recoveredTool.execute(
      { action: "complete", runId: first.runId },
      context("ready-thread")
    );
    expect(
      JSON.parse(await recoveredTool.execute({ action: "status" }, context("ready-thread")))
    ).toMatchObject({
      runId: null,
      phase: null,
    });

    const later = JSON.parse(
      await recoveredTool.execute(
        { action: "run", prompt: "Deliver this answer" },
        context("ready-thread")
      )
    );
    expect(later.runId).not.toBe(first.runId);
    expect(later.phase).toBe("ready");
    expect(reloadedHost.value?.spawned).toHaveLength(1);
  });

  it("starts fresh for identical text after interruption and snapshots current tiers", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "interrupted-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "interrupted-thread",
      role: "single",
      tierId: "fast",
    });
    const waitGate = host.deferNextWait();
    const controller = new AbortController();
    const interrupted = tool
      .execute(
        { action: "run", prompt: "Same prompt after interruption" },
        context("interrupted-thread", controller)
      )
      .then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    await waitGate.started;
    const status = JSON.parse(
      await tool.execute({ action: "status" }, context("interrupted-thread"))
    );
    expect(status).toMatchObject({ phase: "drafting", pattern: "single" });
    controller.abort();
    expect(await interrupted).not.toContain("hidden-1");
    const interruptedRunId = status.runId as string;
    await assignLegacyTier(harness, {
      threadId: "interrupted-thread",
      role: "single",
      tierId: "strong",
    });
    const replacement = JSON.parse(
      await tool.execute(
        { action: "run", prompt: "Same prompt after interruption" },
        context("interrupted-thread")
      )
    );
    expect(replacement.runId).not.toBe(interruptedRunId);
    expect((await readState(harness, "interrupted-thread")).run).toMatchObject({
      id: replacement.runId,
      workerHarnesses: {
        single: { providerId: "provider-c", model: "model-strong", reasoningLevel: "high" },
      },
    });
    expect(host.stopped).toContain("hidden-1");
    expect(host.archived).toContain("hidden-1");
  });

  it("rejects an invalid resume ID without aborting the current run", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "resume-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "resume-thread",
      role: "single",
      tierId: "fast",
    });
    const waitGate = host.deferNextWait();
    const current = tool.execute(
      { action: "run", prompt: "Keep this run active" },
      context("resume-thread")
    );
    await waitGate.started;
    const status = JSON.parse(await tool.execute({ action: "status" }, context("resume-thread")));
    await expect(
      tool.execute({ action: "resume", runId: "not-the-current-run" }, context("resume-thread"))
    ).rejects.toThrow("unavailable");
    expect(host.stopped).not.toContain("hidden-1");
    waitGate.release();
    expect(JSON.parse(await current)).toMatchObject({ runId: status.runId, phase: "ready" });
    expect(host.archived).toContain("hidden-1");
  });

  it("replaces an active prompt and cleans the worker that returns from a pending spawn", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "replace-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "replace-thread",
      role: "single",
      tierId: "fast",
    });
    const gate = host.deferNextSpawn();
    const oldCall = tool
      .execute({ action: "run", prompt: "Old prompt" }, context("replace-thread"))
      .then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    await gate.started;
    const replacement = JSON.parse(
      await tool.execute({ action: "run", prompt: "Replacement prompt" }, context("replace-thread"))
    );
    gate.release();
    const oldMessage = await oldCall;
    expect(oldMessage).not.toContain("hidden-1");
    expect(replacement).toMatchObject({ pattern: "single", phase: "ready" });
    expect((await readState(harness, "replace-thread")).run).toMatchObject({
      prompt: "Replacement prompt",
      phase: "ready",
    });
    expect(host.stopped).toContain("hidden-1");
    expect(host.archived).toContain("hidden-1");
  });

  it("does not advance a replacement run after the old receipt is persisted", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "fusion" });
    const host = instrumentHost(bb);
    await plugin(host.api);
    const tool = host.tool;
    if (tool === undefined) throw new Error("Fusion did not register its run tool.");
    await harness.behavior.callRpc("fusion_set_enabled", {
      threadId: "receipt-boundary-thread",
      enabled: true,
    });
    await assignLegacyTier(harness, {
      threadId: "receipt-boundary-thread",
      role: "single",
      tierId: "fast",
    });
    const receiptGate = host.deferNextReadAfterReceipt("receipt-boundary-thread");
    const oldCall = tool
      .execute({ action: "run", prompt: "Original request" }, context("receipt-boundary-thread"))
      .then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    await receiptGate.started;
    expect((await readState(harness, "receipt-boundary-thread")).run?.receipts).toHaveLength(1);

    const replacementWait = host.deferNextWait();
    const replacementCall = tool.execute(
      { action: "run", prompt: "Replacement request" },
      context("receipt-boundary-thread")
    );
    await replacementWait.started;
    const replacementState = await readState(harness, "receipt-boundary-thread");
    expect(replacementState.run).toMatchObject({
      prompt: "Replacement request",
      phase: "drafting",
    });
    const replacementRunId = replacementState.run?.id;

    receiptGate.release();
    expect(await oldCall).not.toContain("hidden-");
    expect((await readState(harness, "receipt-boundary-thread")).run).toMatchObject({
      id: replacementRunId,
      prompt: "Replacement request",
      phase: "drafting",
      receipts: [],
    });

    replacementWait.release();
    expect(JSON.parse(await replacementCall)).toMatchObject({
      runId: replacementRunId,
      phase: "ready",
    });
  });
});
