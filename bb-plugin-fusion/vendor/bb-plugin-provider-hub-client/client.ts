import {
  experimental_PluginRpcCallError,
  type BbPluginApi,
  type JsonValue,
} from "@get-bb/plugin-sdk";
import {
  type CompleteResult,
  type DecisionsEndpointStatus,
  type DecisionAnswer,
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResult,
  type TierProviderStatus,
  completeResultSchema,
  decisionRequestSchema,
  decisionResultSchema,
  tierListResultSchema,
} from "./contract.js";
import { z } from "zod";

const PLUGIN_ID = "provider-hub";

type Bb = Pick<BbPluginApi, "sdk" | "log" | "pluginId">;

async function isInstalled(bb: Bb): Promise<boolean> {
  const plugins = await bb.sdk.plugins.list({});
  return plugins.plugins.some((p) => p.id === PLUGIN_ID && p.status === "running");
}

export interface ProviderHubClient {
  installed(): Promise<boolean>;
  tierStatus(): Promise<TierProviderStatus>;
  decisionsEndpointStatus(): Promise<DecisionsEndpointStatus>;
  complete(input: {
    tier: string;
    prompt: string;
    outputSchema?: JsonValue;
    timeoutMs: number;
    threadId?: string;
    source?: string;
  }): Promise<CompleteResult>;
  decide(input: DecisionRequest): Promise<DecisionResult>;
}

function decisionChoiceKey(value: string | boolean): string {
  return `${typeof value}:${String(value)}`;
}

function answerMatchesChoice(
  answer: Extract<DecisionAnswer, { type: "choice" }>,
  question: Extract<DecisionQuestion, { type: "choice" }>
): boolean {
  const expectedValues = new Set(question.choices.map(({ value }) => decisionChoiceKey(value)));
  const answerValues = new Set(answer.probabilities.map(({ value }) => decisionChoiceKey(value)));
  return (
    expectedValues.has(decisionChoiceKey(answer.choice)) &&
    answer.probabilities.length === question.choices.length &&
    answerValues.size === answer.probabilities.length &&
    [...expectedValues].every((value) => answerValues.has(value))
  );
}

function answerMatchesScore(
  answer: Extract<DecisionAnswer, { type: "score" }>,
  question: Extract<DecisionQuestion, { type: "score" }>
): boolean {
  const probabilityByValue = new Map<number, (typeof answer.probabilities)[number]>();
  for (const probability of answer.probabilities) {
    if (
      probability.value < 0 ||
      probability.value >= question.levels.length ||
      probabilityByValue.has(probability.value)
    ) {
      return false;
    }
    probabilityByValue.set(probability.value, probability);
  }
  return (
    answer.score >= 0 &&
    answer.score <= question.levels.length - 1 &&
    probabilityByValue.size === question.levels.length &&
    question.levels.every((level, index) => probabilityByValue.get(index)?.label === level.label)
  );
}

function answerMatchesQuestion(answer: DecisionAnswer, question: DecisionQuestion): boolean {
  if (answer.name !== question.name) return false;
  if (answer.type === "refusal") return true;
  switch (question.type) {
    case "predicate":
      return answer.type === "predicate";
    case "choice":
      return answer.type === "choice" && answerMatchesChoice(answer, question);
    case "score":
      return answer.type === "score" && answerMatchesScore(answer, question);
  }
}

function answersMatchQuestions(result: DecisionResult, request: DecisionRequest): boolean {
  return (
    !result.ok ||
    (result.answers.length === request.questions.length &&
      request.questions.every((question, index) => {
        const answer = result.answers[index];
        return answer !== undefined && answerMatchesQuestion(answer, question);
      }))
  );
}

export function providerHubClient(bb: Bb): ProviderHubClient {
  return {
    installed: () => isInstalled(bb),
    async tierStatus() {
      if (!(await isInstalled(bb))) {
        return { installed: false, tiers: [], defaultedIds: [], error: null };
      }
      try {
        const result = await bb.sdk.plugins.callRpc({
          pluginId: PLUGIN_ID,
          method: "tier_list",
          input: null,
          outputSchema: tierListResultSchema,
        });
        return {
          installed: true,
          tiers: Object.entries(result.tiers).map(([id, tier]) => ({ id, ...tier })),
          defaultedIds: result.defaultedIds,
          error: null,
        };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        bb.log.warn(`Could not list Provider Hub tiers: ${error}`);
        return { installed: true, tiers: [], defaultedIds: [], error };
      }
    },
    async decisionsEndpointStatus() {
      if (!(await isInstalled(bb))) {
        return { detected: false, error: "Provider Hub is not running." };
      }
      try {
        await bb.sdk.plugins.callRpc({
          pluginId: PLUGIN_ID,
          method: "decide",
          input: null,
          outputSchema: z.unknown(),
        });
        return { detected: true, error: null };
      } catch (cause) {
        const error = experimental_PluginRpcCallError.from(cause);
        if (error.code === "invalid_input") return { detected: true, error: null };
        if (error.code === "unknown_method") return { detected: false, error: error.message };
        if (error.code === "plugin_not_found" || error.code === "plugin_not_running") {
          return { detected: false, error: error.message };
        }
        return { detected: null, error: error.message };
      }
    },
    complete: (input) =>
      bb.sdk.plugins.callRpc({
        pluginId: PLUGIN_ID,
        method: "complete",
        input: { ...input, callerPluginId: bb.pluginId },
        outputSchema: completeResultSchema,
      }),
    decide: async (input) => {
      const request = decisionRequestSchema.parse(input);
      const result = await bb.sdk.plugins.callRpc({
        pluginId: PLUGIN_ID,
        method: "decide",
        input: { ...request, callerPluginId: bb.pluginId },
        outputSchema: decisionResultSchema,
      });
      if (!answersMatchQuestions(result, request)) {
        return {
          ok: false,
          code: "invalid_response",
          message:
            "Provider Hub returned Decisions answers that did not match the submitted questions.",
        };
      }
      return result;
    },
  };
}
