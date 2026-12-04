import * as React from "react";
import { BorderBeam } from "border-beam";
import { type ReactElement, type ReactNode, isValidElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  FusionComposerActionView,
  FusionDefaultsSettingsView,
  FusionProgressModeToggle,
  FusionProgressRail,
  FusionProgressRowView,
  FusionSetupLoadingView,
  FusionSetupPageView,
  closeFusionSetup,
  fusionComposerAvailability,
  fusionSetupLoadState,
  getThreadError,
  isCurrentMutation,
  openFusionSetup,
  updateThreadError,
} from "./app.js";
import {
  confirmRun,
  createRun,
  defaultFusionDefaults,
  defaultThreadState,
  emptyWorkerHarnesses,
  fusionRunSchema,
  recordCascadeJudgeDecision,
  transitionRun,
} from "./lib/fusion.js";

beforeAll(() => vi.stubGlobal("React", React));
afterAll(() => vi.unstubAllGlobals());

function childElements(node: ReactNode): ReactElement[] {
  const nodes = Array.isArray(node) ? node.flat(Number.POSITIVE_INFINITY) : [node];
  return nodes.filter(isValidElement) as ReactElement[];
}

function isProviderModelPicker(element: ReactElement): boolean {
  const props = element.props as {
    value?: { providerId?: unknown };
    onChange?: unknown;
    disabled?: unknown;
  };
  return (
    typeof props.value?.providerId === "string" &&
    typeof props.onChange === "function" &&
    "disabled" in props
  );
}

function renderedElements(node: ReactNode): ReactElement[] {
  return childElements(node).flatMap((element) => {
    const props = element.props as { children?: ReactNode };
    const children =
      !isProviderModelPicker(element) && typeof element.type === "function"
        ? (element.type as (props: typeof element.props) => ReactNode)(element.props)
        : props.children;
    return [element, ...renderedElements(children)];
  });
}

function renderedText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderedText).join("");
  if (!isValidElement(node)) return "";
  const props = node.props as { children?: ReactNode };
  const children =
    !isProviderModelPicker(node) && typeof node.type === "function"
      ? (node.type as (props: typeof node.props) => ReactNode)(node.props)
      : props.children;
  return renderedText(children);
}

function setupActionProps(overrides: Partial<Parameters<typeof FusionComposerActionView>[0]> = {}) {
  return {
    enabled: false,
    pending: false,
    error: null,
    setupError: null,
    hasWorkerAssignments: true,
    hasRunnablePattern: true,
    onEnabledChange: () => undefined,
    onSetupOpen: () => undefined,
    ...overrides,
  };
}

const testHarness = {
  providerId: "codex",
  model: "gpt-6.2-sol",
  reasoningLevel: "medium",
};
const decisionsStatus = {
  installed: true,
  tiers: [
    { id: "balanced", provider: "openai-compatible", model: "gpt-6-luna", effort: "medium" },
    { id: "strong", provider: "openai-compatible", model: "gpt-6.2-sol", effort: "high" },
  ],
  defaultedIds: ["balanced"],
  error: null,
  endpoint: { detected: true, error: null },
};

function setupState(
  pattern: "single" | "cascade" | "critique" = "single",
  overrides: Partial<ReturnType<typeof defaultThreadState>> = {}
) {
  const defaults = defaultFusionDefaults(testHarness, "balanced");
  return {
    ...defaultThreadState(defaults),
    nextPattern: pattern,
    ...overrides,
  };
}

function setupPageProps(overrides: Partial<Parameters<typeof FusionSetupPageView>[0]> = {}) {
  return {
    threadId: "thread-1",
    state: setupState(),
    decisions: decisionsStatus,
    suggestedHarness: testHarness,
    pending: false,
    error: null,
    onPatternChange: (_pattern: "single" | "cascade" | "critique") => undefined,
    onWorkerHarnessChange: (
      _role: "single" | "cascadeDraft" | "cascadeRepair" | "critiquePrimary" | "critiqueCritic",
      _harness: typeof testHarness | null
    ) => undefined,
    onDecisionSettingsChange: (
      _patch: Partial<
        Pick<
          ReturnType<typeof setupState>,
          "automaticRouting" | "routeDecisionTierId" | "cascadeJudgeTierId"
        >
      >
    ) => undefined,
    ...overrides,
  };
}

describe("Fusion progress controls", () => {
  it.each(["flow", "compact"] as const)("withholds %s boxes until routing resolves", (mode) => {
    const run = createRun("single", "new-send", defaultFusionDefaults(), "Review this design");
    const render = (current: typeof run | null) =>
      FusionProgressRowView({
        threadId: "thread-1",
        state: { ...defaultThreadState(), enabled: true, progressMode: mode, run: current },
        error: null,
        pending: false,
        onModeChange: () => undefined,
      });
    const boxes = (view: ReturnType<typeof render>) =>
      renderedElements(view).filter((element) => element.props["data-stage"] !== undefined);
    expect(boxes(render(null))).toHaveLength(0);
    expect(boxes(render(run))).toHaveLength(0);
    expect(renderedText(render(run))).toContain("Choosing workflow");
    const cancelled = transitionRun(run, "cancel");
    expect(boxes(render(cancelled))).toHaveLength(0);
    expect(renderedText(render(cancelled))).toContain("Routing cancelled");
    const failed = transitionRun(run, "fail");
    expect(boxes(render(failed))).toHaveLength(0);
    expect(renderedText(render(failed))).toContain("Routing failed");
    const chosen = createRun(
      "critique",
      run.id,
      defaultFusionDefaults(),
      run.prompt,
      run.startedAt
    );
    const routed = render({
      ...chosen,
      routeSelection: { kind: "decisions", eligible: ["single", "critique"] },
    });
    expect(boxes(routed).map((el) => el.props["data-stage"])).toContain("critique");
    expect(renderedText(routed)).not.toContain("Choosing workflow");
  });

  it.each(["compact", "flow"] as const)(
    "puts elapsed time and the chosen workflow inside %s boxes",
    (mode) => {
      const startedAt = "2026-12-01T00:00:00.000Z";
      const start = Date.parse(startedAt);
      const run = createRun("critique", "routed-run", defaultFusionDefaults(), "Prompt", startedAt);
      const drafting = transitionRun(
        {
          ...run,
          routeSelection: { kind: "decisions", eligible: ["single", "cascade", "critique"] },
        },
        "draft_started",
        undefined,
        start + 3000
      );
      if (drafting === null) throw new Error("Expected drafting.");
      const render = (now: number, reducedMotion = false) =>
        FusionProgressRail({
          run: drafting,
          pattern: "single",
          enabled: true,
          mode,
          now,
          reducedMotion,
        });
      const stage = (rail: React.ReactElement, id: string) =>
        renderedElements(rail).find((el) => el.props["data-stage"] === id);
      const rail = render(start + 74000);
      expect(renderedText(stage(rail, "route"))).toContain("Critique");
      expect(renderedText(stage(rail, "route"))).toContain("0:03");
      expect(renderedText(stage(render(start + 76000), "route"))).toContain("0:03");
      expect(renderedText(stage(rail, "draft"))).toContain("1:11");
      expect(renderedText(stage(render(start + 76000), "draft"))).toContain("1:13");
      expect(renderedText(rail)).not.toMatch(/Also eligible|Provider Hub pick/);
      expect(
        renderedElements(rail)
          .filter((element) => element.props["data-shimmer"] === true)
          .map((element) => element.props["data-stage"])
      ).toEqual(["draft"]);
      const beams = renderedElements(rail).filter((element) => element.type === BorderBeam);
      expect(beams).toHaveLength(1);
      expect(beams[0]?.props).toMatchObject({ active: true, colorVariant: "colorful", size: "md" });
      expect(renderedText(beams[0])).toContain("Draft");
      expect(
        renderedElements(render(start + 74000, true)).some((element) => element.type === BorderBeam)
      ).toBe(false);
    }
  );

  it.each(["compact", "flow"] as const)("shows finished steps with checkmarks in %s", (mode) => {
    const run = createRun("single", "completed-run", defaultFusionDefaults(), "Prompt");
    const drafting = transitionRun(run, "draft_started");
    const ready = drafting && transitionRun(drafting, "draft_completed");
    if (ready === null) throw new Error("Expected the draft to finish.");
    const rail = FusionProgressRail({
      run: confirmRun(ready),
      pattern: "single",
      enabled: true,
      mode,
    });
    expect(rail.props["aria-label"]).toContain("Complete");
    const elements = renderedElements(rail);
    expect(elements.filter((element) => element.props.children === "✓")).toHaveLength(3);
    expect(
      elements
        .filter((element) => element.props.children === "Complete")
        .every((element) => element.props.className === "sr-only")
    ).toBe(true);
    expect(renderedText(rail)).not.toContain("Next:");
    expect(elements.filter((element) => element.props.role === "timer")).toHaveLength(3);
    expect(elements.some((element) => element.props["data-shimmer"])).toBe(false);
  });

  it("renders an accessible Flow diagram with the current stage and cascade loop", () => {
    const run = {
      ...createRun("cascade", "run-1", defaultFusionDefaults(), "Prompt"),
      routeSelection: { kind: "manual" as const, eligible: [] },
    };
    const rail = FusionProgressRail({ run, pattern: "cascade", enabled: true, mode: "flow" });
    expect(rail.props).toMatchObject({
      "aria-live": "polite",
      "data-mode": "flow",
    });
    expect(rail.props["aria-label"]).toContain("Cascade");
    const [flow] = childElements(rail.props.children);
    expect(renderedText(flow)).not.toContain("Next:");
    const stages = renderedElements(flow).find(
      (element) =>
        element.type === "ol" && element.props["aria-label"] === "cascade workflow stages"
    );
    expect(stages?.props["aria-label"]).toBe("cascade workflow stages");
    expect(stages?.props["data-layout"]).toBe("cascade");
    const items = renderedElements(stages?.props.children);
    const nodeAt = (column: number, row: number) =>
      items.find(
        (element) =>
          element.type === "li" &&
          element.props.style?.gridColumn === column &&
          element.props.style?.gridRow === row
      );
    expect(renderedText(nodeAt(5, 2))).toContain("Judge");
    expect(renderedText(nodeAt(7, 1))).toContain("Outcome");
    expect(renderedText(nodeAt(7, 3))).toContain("Repair");
    expect(
      items.flatMap((element) =>
        element.props["data-connector"] ? [element.props["data-connector"]] : []
      )
    ).toEqual(["draft", "judge", "cascade-outcome", "cascade-repair", "cascade-return"]);
    expect(renderedText(flow)).toContain("repaired draft returns to Judge");

    const compact = FusionProgressRail({ run, pattern: "cascade", enabled: true, mode: "compact" });
    expect(renderedElements(compact).some((element) => element.props["data-connector"])).toBe(
      false
    );
  });

  it("keeps the latest Cascade branch and visit counts across two repairs and a reload", () => {
    const initial = createRun("cascade", "loop-run", defaultFusionDefaults(), "Draft and check");
    const advance = (
      run: typeof initial,
      event: Parameters<typeof transitionRun>[1],
      pass?: number
    ) => {
      const next = transitionRun(run, event, pass);
      if (next === null) throw new Error(`Unexpected transition: ${event}`);
      return next;
    };
    const connect = (run: typeof initial) => {
      const flow = FusionProgressRail({ run, pattern: "cascade", enabled: true, mode: "flow" });
      const edge = (id: string) =>
        renderedElements(flow).find(
          (element) => element.props["data-connector"] === `cascade-${id}`
        )?.props["data-state"];
      return { edges: [edge("repair"), edge("return"), edge("outcome")], text: renderedText(flow) };
    };
    const judging = advance(advance(initial, "draft_started"), "draft_completed");
    let retrying = judging;
    for (const pass of [1, 2]) {
      const repairing = advance(
        recordCascadeJudgeDecision(retrying, {
          role: "cascadeJudge",
          pass,
          choice: "escalate",
          confidence: 1,
        }),
        "judge_escalated",
        pass
      );
      expect(connect(repairing).edges).toEqual([
        "active",
        pass === 1 ? "upcoming" : "complete",
        "upcoming",
      ]);
      retrying = advance(
        {
          ...repairing,
          receipts: [
            ...repairing.receipts,
            {
              id: `repair-${pass}`,
              childThreadId: "worker",
              role: "cascadeRepair",
              index: pass,
              summary: "Revised draft",
              capturedAt: initial.startedAt,
            },
          ],
        },
        "repair_completed",
        pass
      );
      retrying = fusionRunSchema.parse(JSON.parse(JSON.stringify(retrying)));
      expect(connect(retrying).edges).toEqual(["complete", "active", "upcoming"]);
      expect(connect(retrying).text).toContain(`Judge×${pass + 1}`);
      expect(connect(retrying).text).toContain(`Repair×${pass}`);
    }
    const accepted = advance(
      recordCascadeJudgeDecision(retrying, {
        role: "cascadeJudge",
        pass: 3,
        choice: "accept",
        confidence: 1,
      }),
      "judge_accepted",
      3
    );
    expect(connect(accepted)).toMatchObject({
      edges: ["complete", "complete", "active"],
      text: expect.stringContaining("Accepted"),
    });
  });

  it("counts reviewer receipts separately from visits to the Critique box", () => {
    const run = createRun("critique", "reviews", defaultFusionDefaults());
    const draft = transitionRun(run, "draft_started");
    const reviewing = draft && transitionRun(draft, "draft_completed");
    if (reviewing === null) throw new Error("Expected the reviewers to start.");
    const flow = FusionProgressRail({
      run: {
        ...reviewing,
        childRoles: [0, 1, 2].map((index) => ({
          role: "critiqueCritic",
          childThreadId: `worker-${index}`,
          index,
          spawnedAt: run.startedAt,
        })),
        receipts: [0, 1].map((index) => ({
          id: `review-${index}`,
          childThreadId: `worker-${index}`,
          role: "critiqueCritic",
          index,
          summary: "Review",
          capturedAt: run.startedAt,
        })),
      },
      pattern: "critique",
      enabled: true,
      mode: "flow",
    });
    const box = renderedElements(flow).find((el) => el.props["data-stage"] === "critique");
    expect(renderedText(box)).toContain("Critique×1");
    expect(renderedText(box)).toContain("2/3 reviews");
    const elements = renderedElements(flow);
    const stage = (id: string) => elements.find((el) => el.props["data-stage"] === id);
    const edge = (id: string) =>
      elements.find((el) => el.props["data-connector"] === id)?.props["data-state"];
    expect(renderedText(stage("review-1"))).toContain("Correctness");
    expect(renderedText(stage("review-2"))).toContain("Coverage");
    expect(renderedText(stage("review-3"))).toContain("Clarity");
    expect(stage("review-1")?.props["data-shimmer"]).toBeUndefined();
    expect(stage("review-3")?.props["data-shimmer"]).toBe(true);
    expect(edge("review-2")).toBe("active");
    expect(edge("review-2-join")).toBe("upcoming");
  });

  it("hides the chat progress row while Fusion is off or settings are loading", () => {
    const onModeChange = vi.fn();
    const offRow = FusionProgressRowView({
      threadId: "thread-1",
      state: defaultThreadState(),
      error: "A stale refresh error",
      pending: true,
      onModeChange,
    });
    const loadingRow = FusionProgressRowView({
      threadId: "thread-1",
      state: null,
      error: null,
      pending: false,
      onModeChange,
    });

    expect(offRow).toBeNull();
    expect(loadingRow).toBeNull();
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("keeps the chat progress row and mode controls visible when Fusion is enabled", () => {
    const view = FusionProgressRowView({
      threadId: "thread-1",
      state: { ...defaultThreadState(), enabled: true },
      error: null,
      pending: false,
      onModeChange: () => undefined,
    });
    const elements = renderedElements(view);

    expect(elements.some((element) => element.props["data-stage"] !== undefined)).toBe(false);
    expect(elements.filter((element) => element.type === "button")).toHaveLength(2);
  });

  it("exposes keyboard-focusable Compact and Flow buttons and stops terminal motion", () => {
    let selected: string | null = null;
    const toggle = FusionProgressModeToggle({
      mode: "compact",
      disabled: false,
      onChange: (mode) => {
        selected = mode;
      },
    });
    expect(toggle.type).toBe("fieldset");
    const [legend, ...buttons] = childElements(toggle.props.children);
    expect(legend?.props.children).toBe("Progress display");
    expect(buttons.map((button) => button.props["aria-label"])).toEqual(["Compact", "Flow"]);
    expect(buttons.every((button) => childElements(button.props.children)[0]?.type === "svg")).toBe(
      true
    );
    expect(buttons.map((button) => button.props["aria-pressed"])).toEqual([true, false]);
    const flowButton = buttons[1];
    if (flowButton === undefined) throw new Error("Flow button is missing.");
    (flowButton.props.onClick as () => void)();
    expect(selected).toBe("flow");

    const route = createRun("single", "run-2", defaultFusionDefaults(), "Prompt");
    const drafting = transitionRun(route, "draft_started");
    if (drafting === null) throw new Error("Single run did not enter drafting.");
    const ready = transitionRun(drafting, "draft_completed");
    if (ready === null) throw new Error("Single run did not finish.");
    const compact = FusionProgressRail({
      run: ready,
      pattern: "single",
      enabled: true,
      mode: "compact",
    });
    expect(compact.props["data-mode"]).toBe("compact");
    expect(
      renderedElements(compact).some((element) => Boolean(element.props["data-shimmer"]))
    ).toBe(false);
    const answering = FusionProgressRail({
      run: { ...ready, replyDispatched: true },
      pattern: "single",
      enabled: true,
      mode: "compact",
    });
    expect(
      renderedElements(answering)
        .filter((element) => element.props["data-shimmer"] === true)
        .map((element) => element.props["data-stage"])
    ).toEqual(["answer"]);
  });

  it("shows honest off and ready previews before a run, then highlights the active stage", () => {
    const off = FusionProgressRail({
      run: null,
      pattern: "cascade",
      enabled: false,
      mode: "compact",
    });
    expect(off.props["data-preview-state"]).toBe("off");
    expect(off.props["aria-label"]).toContain("Cascade · Fusion off");
    expect(renderedText(off)).toContain("Cascade");
    expect(renderedElements(off).filter((element) => element.type === "li")).toHaveLength(5);
    expect(renderedElements(off).some((element) => element.props["aria-current"] === "step")).toBe(
      false
    );

    const ready = FusionProgressRail({
      run: null,
      pattern: "critique",
      enabled: true,
      mode: "compact",
    });
    expect(ready.props["data-preview-state"]).toBe("ready");
    expect(ready.props["aria-label"]).toContain("Critique · Ready");
    expect(renderedText(ready)).toContain("Critique");

    const route = createRun("cascade", "active-run", defaultFusionDefaults(), "Prompt");
    const drafting = transitionRun(route, "draft_started");
    if (drafting === null) throw new Error("Cascade did not enter drafting.");
    const active = FusionProgressRail({
      run: drafting,
      pattern: "single",
      enabled: false,
      mode: "compact",
    });
    const activeStep = renderedElements(active).find(
      (element) => element.type === "li" && element.props["aria-current"] === "step"
    );
    expect(activeStep?.props["data-state"]).toBe("active");
    expect(renderedText(activeStep)).toContain("Draft");
  });
});

describe("Fusion setup", () => {
  it("shows an initial load failure with a working retry action", () => {
    const onRetry = vi.fn();
    const view = FusionSetupLoadingView({
      error: "Provider Hub did not respond.",
      pending: false,
      onRetry,
    });
    const retryButton = renderedElements(view).find(
      (element) => element.type === "button" && element.props.children === "Retry loading setup"
    );
    expect(renderedText(view)).toContain("Could not load Fusion setup");
    expect(retryButton).toBeDefined();
    if (retryButton === undefined) throw new Error("Retry button is missing.");
    (retryButton.props.onClick as () => void)();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("turns failed thread-state and tier-list reads into a retryable setup error", () => {
    expect(fusionSetupLoadState(false, false, null)).toBe("loading");
    expect(fusionSetupLoadState(false, false, "Thread settings could not load.")).toBe("error");
    expect(fusionSetupLoadState(true, false, "Provider Hub tiers could not load.")).toBe("error");
    expect(fusionSetupLoadState(true, true, null)).toBe("ready");
  });

  it("keeps Setup disabled and hides Fusion before any worker harness is configured", () => {
    const view = FusionComposerActionView(
      setupActionProps({ hasWorkerAssignments: false, hasRunnablePattern: false })
    );
    const elements = renderedElements(view);
    const setupButton = elements.find(
      (element) =>
        element.type === "button" &&
        element.props["aria-label"]?.toString().startsWith("Open Fusion setup")
    );

    expect(elements.some((element) => element.props["aria-label"] === "Fusion off")).toBe(false);
    expect(setupButton?.props.disabled).toBe(true);
    expect(setupButton?.props.title).toContain("New thread defaults");
    expect(setupButton?.props["aria-describedby"]).toBe("fusion-setup-prerequisite");
    expect(renderedText(view)).toContain(
      "Configure at least one worker harness in New thread defaults"
    );
  });

  it("shows an icon-only Fusion toggle for a configured runnable pattern", () => {
    const view = FusionComposerActionView(setupActionProps());
    const elements = renderedElements(view);
    const fusionButton = elements.find(
      (element) => element.type === "button" && element.props["aria-label"] === "Fusion off"
    );
    const atomIcon = elements.find((element) => element.type === "svg");

    expect(fusionButton).toBeDefined();
    expect(atomIcon?.props["aria-hidden"]).toBe("true");
    expect(renderedText(fusionButton)).not.toContain("Fusion");
    expect(fusionButton?.props.className).toContain("text-muted-foreground");
  });

  it("shows the active icon-only Fusion toggle and hides Setup while enabled", () => {
    const elements = renderedElements(
      FusionComposerActionView(setupActionProps({ enabled: true }))
    );
    const fusionButton = elements.find(
      (element) => element.type === "button" && element.props["aria-label"] === "Fusion on"
    );
    const atomIcon = elements.find((element) => element.type === "svg");

    expect(fusionButton?.props["aria-pressed"]).toBe(true);
    expect(fusionButton?.props.className).toContain("text-primary");
    expect(atomIcon?.props.className).toContain("drop-shadow");
    expect(elements.some((element) => element.props["aria-label"] === "Open Fusion setup")).toBe(
      false
    );
  });

  it("shows Setup for partial harness configuration while Fusion stays hidden", () => {
    const state = {
      ...defaultThreadState(),
      nextPattern: "cascade" as const,
      automaticRouting: false,
      workerHarnesses: { ...emptyWorkerHarnesses(), single: testHarness },
    };

    expect(fusionComposerAvailability(state)).toEqual({
      hasWorkerAssignments: true,
      hasRunnablePattern: false,
    });
  });

  it("keeps the composer unavailable until thread settings finish loading", () => {
    expect(fusionComposerAvailability(null)).toEqual({
      hasWorkerAssignments: false,
      hasRunnablePattern: false,
    });
  });

  it("uses the Hub default automatically when routing among several ready patterns", () => {
    const state = setupState("single", { automaticRouting: true, routeDecisionTierId: null });
    expect(fusionComposerAvailability(state).hasRunnablePattern).toBe(false);
    expect(fusionComposerAvailability(state, decisionsStatus).hasRunnablePattern).toBe(true);
    expect(
      fusionComposerAvailability({ ...state, routeDecisionTierId: "balanced" }).hasRunnablePattern
    ).toBe(true);
  });

  it("opens the registered thread Setup tab from a compact composer action", () => {
    const openTab = vi.fn<() => boolean>(() => true);
    const setup = () => openFusionSetup({ openTab } as never);
    const view = FusionComposerActionView(setupActionProps({ onSetupOpen: setup }));
    const elements = renderedElements(view);
    const setupButton = elements.find(
      (element) => element.type === "button" && element.props["aria-label"] === "Open Fusion setup"
    );
    if (setupButton === undefined) throw new Error("Setup button is missing.");
    expect(
      elements.some((element) => element.props["aria-label"] === "Role-to-tier assignments")
    ).toBe(false);
    (setupButton.props.onClick as () => void)();
    expect(openTab).toHaveBeenCalledWith({
      tab: { id: "fusion-setup", context: { kind: "thread" }, availability: "action" },
      params: {},
      title: "Fusion setup",
    });
  });

  it("closes the open Fusion Setup tab by its live panel key", () => {
    const setupTab = {
      key: "live-panel-key",
      title: "Fusion setup",
      status: null,
      closable: true,
      detail: {
        kind: "plugin",
        pluginId: "fusion",
        tab: { id: "fusion-setup", context: { kind: "thread" }, availability: "action" },
        params: {},
      },
    };
    const getTabs = vi.fn(() => ({
      open: true,
      selectedKey: setupTab.key,
      tabs: [setupTab],
    }));
    const closeTab = vi.fn(() => true);

    expect(closeFusionSetup({ getTabs, closeTab } as never)).toBe(true);
    expect(closeTab).toHaveBeenCalledWith(setupTab.key);
  });

  it("labels direct Decisions calls separately from hidden BB worker threads", () => {
    const state = setupState("cascade", {
      automaticRouting: true,
      routeDecisionTierId: "balanced",
      cascadeJudgeTierId: "strong",
    });
    const page = FusionSetupPageView(setupPageProps({ state }));
    const text = renderedText(page);
    expect(text).toContain("Decisions API detected");
    expect(text).toContain("Provider Hub decision · direct API · no thread");
    expect(text).toContain("Worker execution · BB SDK threads");
    expect(text).toContain("Current visible agent");
    expect(text).toContain("Cascade judge profile · required");
    expect(text).toContain("Automatic routing profile");
    expect(text).toContain("direct decide calls");
    expect(text).toContain("codex · gpt-6.2-sol");
    expect(text).not.toContain("Role-to-tier assignments");
  });

  it("explains when routing is direct and when multiple configured patterns use Decisions", () => {
    const onePattern = setupState("single", {
      automaticRouting: true,
      workerHarnesses: { ...emptyWorkerHarnesses(), single: testHarness },
    });
    expect(renderedText(FusionSetupPageView(setupPageProps({ state: onePattern })))).toContain(
      "Only Single is ready, so Fusion selects it directly without calling Decisions."
    );

    const severalPatterns = setupState("critique", {
      automaticRouting: true,
      workerHarnesses: {
        single: testHarness,
        cascadeDraft: testHarness,
        cascadeRepair: testHarness,
        critiquePrimary: testHarness,
        critiqueCritic: testHarness,
      },
    });
    expect(renderedText(FusionSetupPageView(setupPageProps({ state: severalPatterns })))).toContain(
      "Provider Hub Decisions can choose among Single, Cascade, Critique"
    );
  });

  it("keeps the Provider Hub route profile visible while pattern selection is manual", () => {
    let selectedProfile: string | null = null;
    const page = FusionSetupPageView(
      setupPageProps({
        state: setupState("single", { automaticRouting: false, routeDecisionTierId: null }),
        onDecisionSettingsChange: (patch) => {
          selectedProfile = patch.routeDecisionTierId ?? null;
        },
      })
    );
    const text = renderedText(page);
    const profile = renderedElements(page).find(
      (element) => element.type === "input" && element.props.value === "strong"
    );
    const defaultProfile = renderedElements(page).find(
      (element) => element.type === "input" && element.props.value === "balanced"
    );
    expect(text).toContain("Automatic routing profile · Provider Hub default is automatic");
    expect(text).toContain("Automatic routing profile");
    expect(text).toContain("Manual pattern selection does not call the routing API");
    expect(defaultProfile?.props.checked).toBe(true);
    expect(profile).toBeDefined();
    if (profile === undefined) throw new Error("Route profile choice is missing.");
    (profile.props.onChange as () => void)();
    expect(selectedProfile).toBe("strong");
  });

  it("supports mixed per-role worker providers and preserves a clear new-thread defaults scope", () => {
    const defaults = {
      ...defaultFusionDefaults(testHarness, "balanced"),
      pattern: "critique" as const,
      workerHarnesses: {
        ...defaultFusionDefaults(testHarness, "balanced").workerHarnesses,
        critiqueCritic: {
          providerId: "claude-code",
          model: "claude-sonnet",
          reasoningLevel: "high",
        },
      },
    };
    const page = FusionDefaultsSettingsView({
      defaults,
      decisions: decisionsStatus,
      suggestedHarness: testHarness,
      pending: false,
      error: null,
      onPatternChange: () => undefined,
      onWorkerHarnessChange: () => undefined,
      onDecisionSettingsChange: () => undefined,
    });
    const text = renderedText(page);
    expect(text).toContain("New thread defaults");
    expect(text).toContain("Automatic workflow choice uses the Hub default profile");
    expect(text).toContain("Provider Hub Decisions API");
    expect(text).toContain("BB SDK worker assignments");
    expect(text).toContain("Codex (OpenAI)");
    expect(text).toContain("Claude Code (Anthropic) · claude-sonnet");
    expect(text).toContain("Provider mix");
    expect(text).toContain("Codex (OpenAI) + Claude Code (Anthropic)");
    expect(text).toContain("Single pattern");
    expect(text).toContain("Cascade pattern");
    expect(text).toContain("Critique pattern");
  });

  it("starts workers with the BB default and updates a role from the host picker", () => {
    let selected: { role: string; providerId: string } | null = null;
    const state = setupState("single", {
      workerHarnesses: { ...emptyWorkerHarnesses(), single: testHarness },
    });
    const page = FusionSetupPageView(
      setupPageProps({
        state,
        onWorkerHarnessChange: (role, harness) => {
          selected = { role, providerId: harness?.providerId ?? "" };
        },
      })
    );
    const elements = renderedElements(page);
    const picker = elements.find(
      (element) =>
        typeof element.props.value === "object" &&
        element.props.value?.providerId === "codex" &&
        typeof element.props.onChange === "function"
    );
    expect(picker).toBeDefined();
    if (picker === undefined) throw new Error("Host provider/model picker is missing.");
    (picker.props.onChange as (value: typeof testHarness) => void)({
      providerId: "anthropic",
      model: "claude-sonnet",
      reasoningLevel: "high",
    });
    expect(selected).toEqual({ role: "single", providerId: "anthropic" });
  });

  it("explains the direct Decisions API and BB SDK worker paths separately", () => {
    const page = FusionSetupPageView(
      setupPageProps({
        state: setupState("cascade", {
          automaticRouting: false,
          cascadeJudgeTierId: "balanced",
          workerHarnesses: emptyWorkerHarnesses(),
        }),
      })
    );
    const text = renderedText(page);
    expect(text).toContain("Provider Hub decision · direct API · no thread");
    expect(text).toContain("Manual pattern: Cascade; no routing call");
    expect(text).toContain("Cascade judge · profile balanced");
    expect(text).toContain("Worker execution · BB SDK threads");
    expect(text).toContain("threads.spawn");
    expect(text).toContain("Hidden BB worker threads");
    expect(text).toContain("Current visible agent");
    expect(text).toContain("Choose worker provider/model");
  });

  it("keeps new-thread defaults scoped and exposes a Decisions profile choice", () => {
    const page = FusionDefaultsSettingsView({
      defaults: defaultFusionDefaults(testHarness, "balanced"),
      decisions: decisionsStatus,
      suggestedHarness: testHarness,
      pending: false,
      error: null,
      onPatternChange: () => undefined,
      onWorkerHarnessChange: () => undefined,
      onDecisionSettingsChange: () => undefined,
    });
    const text = renderedText(page);
    expect(text).toContain("New thread defaults");
    expect(text).toContain("New threads start with Fusion off");
    expect(text).toContain("Automatic routing profile · Provider Hub default is automatic");
    expect(text).toContain("Provider Hub Decisions API");
    expect(text).toContain("BB SDK worker assignments");
  });
});

describe("Fusion mutation errors", () => {
  it("keeps a failed toggle visible through realtime and compensation refreshes", () => {
    let errors: Parameters<typeof updateThreadError>[0] = { refresh: {}, mutation: {} };
    errors = updateThreadError(errors, "refresh", "thread-1", null);
    errors = updateThreadError(errors, "mutation", "thread-1", "Metadata update failed");

    expect(getThreadError(errors, "thread-1")).toBe("Metadata update failed");

    errors = updateThreadError(errors, "refresh", "thread-1", null);
    expect(getThreadError(errors, "thread-1")).toBe("Metadata update failed");
  });

  it("rejects action results for a stale thread or action version", () => {
    expect(isCurrentMutation("thread-1", "thread-1", 3, 3)).toBe(true);
    expect(isCurrentMutation("thread-1", "thread-2", 3, 3)).toBe(false);
    expect(isCurrentMutation("thread-1", "thread-1", 2, 3)).toBe(false);
  });
});
