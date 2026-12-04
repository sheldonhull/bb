import { describe, expect, it } from "vitest";
import {
  CASCADE_JUDGE_LIMIT,
  type FusionEvent,
  type FusionPattern,
  createRun,
  defaultFusionDefaults,
  defaultThreadState,
  effectiveDecisionTierId,
  emptyWorkerHarnesses,
  fusionProgressModel,
  fusionProgressPreviewModel,
  fusionRunSchema,
  fusionThreadStateSchema,
  legacyFusionThreadStateSchema,
  migrateLegacyFusionDefaults,
  migrateLegacyFusionThreadState,
  recordCascadeJudgeDecision,
  routableFusionPatterns,
  transitionRun,
} from "./fusion.js";

const workerHarness = {
  providerId: "codex",
  model: "gpt-6.2-sol",
  reasoningLevel: "medium",
};

function runSettings() {
  return {
    automaticRouting: false,
    routeDecisionTierId: null,
    cascadeJudgeTierId: null,
    workerHarnesses: emptyWorkerHarnesses(),
  } as const;
}

function transitionOrThrow(run: ReturnType<typeof createRun>, event: FusionEvent, pass?: number) {
  const next = transitionRun(run, event, pass);
  if (next === null) throw new Error(`Unexpected invalid event ${event}.`);
  return next;
}

function addRepairReceipt(run: ReturnType<typeof createRun>, pass: number) {
  return fusionRunSchema.parse({
    ...run,
    receipts: [
      ...run.receipts,
      {
        id: `${run.id}:cascadeRepair:${pass}`,
        role: "cascadeRepair",
        index: pass,
        childThreadId: `worker-${pass}`,
        summary: `Repair ${pass}`,
        capturedAt: "2026-12-01T12:00:00.000Z",
      },
    ],
  });
}

describe("automatic route eligibility", () => {
  it("requires each worker role and a live Cascade judge profile", () => {
    const workerHarnesses = {
      ...emptyWorkerHarnesses(),
      single: workerHarness,
      cascadeDraft: workerHarness,
      cascadeRepair: null,
      critiquePrimary: workerHarness,
      critiqueCritic: workerHarness,
    };
    expect(
      routableFusionPatterns(workerHarnesses, "judge", new Set(["judge", "reviewer"]))
    ).toEqual(["single", "critique"]);
    expect(routableFusionPatterns(workerHarnesses, "removed", new Set(["judge"]))).toEqual([
      "single",
      "critique",
    ]);
  });
});

describe("Fusion thread and route state", () => {
  it("starts each thread disabled with no active run", () => {
    expect(defaultThreadState()).toMatchObject({
      enabled: false,
      nextPattern: "single",
      progressMode: "compact",
      run: null,
    });
    expect(fusionThreadStateSchema.parse(defaultThreadState()).progressMode).toBe("compact");
  });

  it("seeds new worker roles from the current BB execution and default Decisions profile", () => {
    const defaults = defaultFusionDefaults(workerHarness, "decisions");
    expect(defaults).toMatchObject({
      automaticRouting: true,
      routeDecisionTierId: "decisions",
      cascadeJudgeTierId: "decisions",
      workerHarnesses: {
        single: workerHarness,
        cascadeDraft: workerHarness,
        cascadeRepair: workerHarness,
        critiquePrimary: workerHarness,
        critiqueCritic: workerHarness,
      },
    });
  });

  it("uses the live Provider Hub default when no Decisions profile override is saved", () => {
    const liveTierIds = new Set(["default", "other"]);
    expect(effectiveDecisionTierId(null, ["missing", "default"], liveTierIds)).toBe("default");
    expect(effectiveDecisionTierId("other", ["default"], liveTierIds)).toBe("other");
    expect(effectiveDecisionTierId("removed", ["default"], liveTierIds)).toBe("removed");
    expect(effectiveDecisionTierId(null, ["missing"], liveTierIds)).toBeNull();
  });

  it("keeps legacy Hub worker tiers visible for replacement instead of relabeling them", () => {
    const tierChoices = {
      route: "routing",
      single: "fast",
      cascadeDraft: "fast",
      cascadeJudge: "judge",
      cascadeRepair: "strong",
      critiquePrimary: "fast",
      critiqueCritic: "reviewer",
    };
    const defaults = migrateLegacyFusionDefaults({ pattern: "cascade", tierChoices });
    expect(defaults).toMatchObject({
      automaticRouting: true,
      routeDecisionTierId: "routing",
      cascadeJudgeTierId: "judge",
      workerHarnesses: emptyWorkerHarnesses(),
      legacyWorkerTierIds: {
        single: "fast",
        cascadeDraft: "fast",
        cascadeRepair: "strong",
        critiquePrimary: "fast",
        critiqueCritic: "reviewer",
      },
    });

    const oldState = legacyFusionThreadStateSchema.parse({
      enabled: true,
      nextPattern: "cascade",
      progressMode: "flow",
      tierChoices,
      run: {
        id: "legacy-run",
        prompt: "Continue this prompt",
        pattern: "cascade",
        phase: "repairing",
        startedAt: "2026-12-01T12:00:00.000Z",
        tierChoices,
        cascadeJudgePass: 1,
        cascadeOutcome: null,
        childThreadIds: ["hidden-1"],
        childRoles: [{ childThreadId: "hidden-1", role: "cascadeDraft", index: 0 }],
        appliedEvents: ["draft_started", "draft_completed", "judge_escalated:1"],
        decisions: [{ role: "cascadeJudge", pass: 1, choice: "escalate", confidence: 0.9 }],
        receipts: [
          {
            id: "legacy-run:cascadeDraft:0",
            role: "cascadeDraft",
            index: 0,
            childThreadId: "hidden-1",
            summary: "Saved draft",
            capturedAt: "2026-12-01T12:01:00.000Z",
          },
        ],
        completionConfirmed: false,
      },
    });
    const migrated = migrateLegacyFusionThreadState(oldState);
    expect(migrated.run).toMatchObject({
      id: "legacy-run",
      phase: "repairing",
      childThreadIds: ["hidden-1"],
      receipts: [{ summary: "Saved draft" }],
      legacyTierChoices: tierChoices,
      workerHarnesses: emptyWorkerHarnesses(),
    });
    expect(migrated.legacyWorkerTierIds.cascadeRepair).toBe("strong");
  });

  it.each([
    ["single", ["draft_started", "draft_completed"]],
    ["critique", ["draft_started", "draft_completed", "critiques_completed", "revision_completed"]],
  ] as const)("follows the %s per-prompt path", (pattern, events) => {
    let run = createRun(pattern as FusionPattern, `${pattern}-run`, runSettings());
    for (const event of events as readonly FusionEvent[]) {
      const next = transitionRun(run, event);
      expect(next).not.toBeNull();
      if (next === null) throw new Error(`Unexpected invalid event ${event}.`);
      run = next;
    }
    expect(run.phase).toBe("ready");
    expect(run.pattern).toBe(pattern);
  });

  it("lets Cascade accept a draft without escalating", () => {
    let run = createRun("cascade", "accept-run", runSettings());
    run = transitionOrThrow(run, "draft_started");
    run = transitionOrThrow(run, "draft_completed");
    run = recordCascadeJudgeDecision(run, {
      role: "cascadeJudge",
      pass: 1,
      choice: "accept",
      confidence: 0.9,
    });
    run = transitionOrThrow(run, "judge_accepted", 1);
    expect(run.phase).toBe("ready");
    expect(run.pattern === "cascade" ? run.cascadeOutcome : null).toBe("accepted");
  });

  it("persists repair cycles and stops after three Cascade judge passes", () => {
    let run = createRun("cascade", "limit-run", runSettings());
    run = transitionOrThrow(run, "draft_started");
    run = transitionOrThrow(run, "draft_completed");
    const repairProgress: ReturnType<typeof fusionProgressModel>[] = [];
    const persistedJudgePasses: number[] = [];
    for (let pass = 1; pass <= CASCADE_JUDGE_LIMIT; pass += 1) {
      run = recordCascadeJudgeDecision(run, {
        role: "cascadeJudge",
        pass,
        choice: "escalate",
        confidence: 0.9,
      });
      if (pass < CASCADE_JUDGE_LIMIT) {
        run = transitionOrThrow(run, "judge_escalated", pass);
        repairProgress.push(fusionProgressModel(run));
        run = addRepairReceipt(run, pass);
        run = transitionOrThrow(run, "repair_completed", pass);
        run = fusionRunSchema.parse(JSON.parse(JSON.stringify(run)));
        persistedJudgePasses.push(run.pattern === "cascade" ? run.cascadeJudgePass : 0);
      } else {
        run = transitionOrThrow(run, "judge_limit_reached", pass);
      }
    }
    expect(
      repairProgress.map(({ stage, nextStep, cycleLabel, loop }) => ({
        stage,
        nextStep,
        cycleLabel,
        loop,
      }))
    ).toEqual([
      {
        stage: "Repair cycle 1",
        nextStep: "Judge pass 2",
        cycleLabel: "Repair cycle 1/2 · Judge pass 1/3",
        loop: true,
      },
      {
        stage: "Repair cycle 2",
        nextStep: "Judge pass 3",
        cycleLabel: "Repair cycle 2/2 · Judge pass 2/3",
        loop: true,
      },
    ]);
    expect(persistedJudgePasses).toEqual([1, 2]);
    expect(run).toMatchObject({
      phase: "ready",
      cascadeJudgePass: 3,
      cascadeOutcome: "limit",
      decisions: [
        { role: "cascadeJudge", pass: 1, choice: "escalate" },
        { role: "cascadeJudge", pass: 2, choice: "escalate" },
        { role: "cascadeJudge", pass: 3, choice: "escalate" },
      ],
      receipts: [
        { role: "cascadeRepair", index: 1 },
        { role: "cascadeRepair", index: 2 },
      ],
    });
    expect(fusionProgressModel(run)).toMatchObject({
      stage: "Escalation limit",
      cycleLabel: "Escalation limit · 3/3 judge passes",
      nextStep: "Visible agent answer",
      terminal: true,
    });
  });

  it("shows the distinct next stage for Single and Critique", () => {
    const single = createRun("single", "single-run", runSettings());
    expect(fusionProgressModel(single)).toMatchObject({
      stage: "Choosing route",
      nextStep: "Draft",
      steps: [{ id: "route", state: "active" }, { id: "draft" }, { id: "answer" }],
    });
    let critique = createRun("critique", "critique-run", runSettings());
    critique = transitionOrThrow(critique, "draft_started");
    critique = transitionOrThrow(critique, "draft_completed");
    const critiqueProgress = fusionProgressModel(critique);
    expect(critiqueProgress).toMatchObject({
      stage: "Critiques 0/3",
      nextStep: "Revision",
    });
    expect(critiqueProgress.steps.map(({ id, state }) => [id, state])).toEqual([
      ["route", "complete"],
      ["draft", "complete"],
      ["critique", "active"],
      ["revision", "upcoming"],
      ["answer", "upcoming"],
    ]);
  });

  it.each([
    ["single", "Route → Draft → Answer", false],
    ["cascade", "Route → Draft → Judge → Repair → Outcome", true],
    ["critique", "Route → Draft → Critique → Revise → Answer", false],
  ] as const)("shows an honest %s setup preview before a run", (pattern, path, loops) => {
    const off = fusionProgressPreviewModel(pattern, false);
    expect(off).toMatchObject({
      stage: "Fusion off",
      nextStep: path,
      terminal: true,
      loop: loops,
    });
    expect(off.steps.map(({ state }) => state)).toEqual(
      Array.from({ length: off.steps.length }, () => "upcoming")
    );
    expect(fusionProgressPreviewModel(pattern, true)).toMatchObject({
      stage: "Ready",
      nextStep: path,
    });
  });

  it("rejects out-of-order events and ignores terminal runs", () => {
    const run = createRun("critique", "critique-run", runSettings());
    expect(transitionRun(run, "revision_completed")).toBeNull();
    const failed = transitionRun(run, "fail");
    expect(failed?.phase).toBe("failed");
    if (failed === null) throw new Error("Expected failure transition.");
    expect(transitionRun(failed, "draft_started")).toBeNull();
  });

  it("treats a repeated route event as idempotent", () => {
    const run = createRun("single", "same-event", runSettings());
    const advanced = transitionOrThrow(run, "draft_started");
    expect(transitionRun(advanced, "draft_started")).toBe(advanced);
  });
});
