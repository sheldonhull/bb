import { z } from "zod";

export const tierInfoSchema = z.object({
  provider: z.string(),
  model: z.string(),
  effort: z.string(),
});
export type TierInfo = z.infer<typeof tierInfoSchema>;

export const tierListResultSchema = z.object({
  tiers: z.record(z.string(), tierInfoSchema),
  defaultedIds: z.array(z.string()).default([]),
});

const completeUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  })
  .nullable()
  .optional();
export const completeResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    model: z.string(),
    value: z.record(z.string(), z.unknown()),
    usage: completeUsageSchema,
  }),
  z.object({
    ok: z.literal(true),
    model: z.string(),
    text: z.string(),
    usage: completeUsageSchema,
  }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);
export type CompleteResult = z.infer<typeof completeResultSchema>;

const inferenceErrorCodeSchema = z.enum([
  "timeout",
  "rate_limited",
  "service_unavailable",
  "auth_required",
  "request_failed",
  "invalid_response",
  "unsupported_operation",
]);
const decisionChoiceValueSchema = z.union([z.string(), z.boolean()]);
const decisionQuestionNameSchema = z
  .string()
  .min(1)
  .refine((name) => name.trim().length > 0, "Decision question names cannot be blank.");
export const decisionQuestionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("predicate"),
    name: decisionQuestionNameSchema,
    instructions: z.string(),
  }),
  z
    .strictObject({
      type: z.literal("choice"),
      name: decisionQuestionNameSchema,
      instructions: z.string(),
      choices: z
        .array(
          z.strictObject({
            value: decisionChoiceValueSchema,
            description: z.string().optional(),
          })
        )
        .min(2)
        .max(255),
    })
    .refine(
      (question) =>
        new Set(question.choices.map(({ value }) => `${typeof value}:${String(value)}`)).size ===
        question.choices.length,
      "Decision choice values must be unique."
    ),
  z.strictObject({
    type: z.literal("score"),
    name: decisionQuestionNameSchema,
    instructions: z.string(),
    levels: z
      .array(z.strictObject({ label: z.string(), description: z.string().optional() }))
      .min(2)
      .max(10),
  }),
]);
const decisionQuestionsSchema = z
  .array(decisionQuestionSchema)
  .min(1)
  .max(400)
  .superRefine((questions, context) => {
    const names = new Set<string>();
    questions.forEach((question, index) => {
      if (names.has(question.name)) {
        context.addIssue({
          code: "custom",
          message: "Decision question names must be unique.",
          path: [index, "name"],
        });
      }
      names.add(question.name);
    });
  });
const decisionInputSchema = z.string().max(1_048_576);
const decisionProbabilitySchema = z.strictObject({
  value: decisionChoiceValueSchema,
  probability: z.number().min(0).max(1),
});
const decisionScoreProbabilitySchema = z.strictObject({
  value: z.number().int(),
  label: z.string(),
  probability: z.number().min(0).max(1),
});
export const decisionAnswerSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("predicate"),
    name: decisionQuestionNameSchema,
    probability: z.number().min(0).max(1),
  }),
  z.strictObject({
    type: z.literal("choice"),
    name: decisionQuestionNameSchema,
    choice: decisionChoiceValueSchema,
    probabilities: z.array(decisionProbabilitySchema).min(2).max(255),
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({
    type: z.literal("score"),
    name: decisionQuestionNameSchema,
    score: z.number(),
    probabilities: z.array(decisionScoreProbabilitySchema).min(2).max(10),
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({ type: z.literal("refusal"), name: decisionQuestionNameSchema }),
]);
const decisionUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
export const decisionResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    model: z.string().min(1),
    answers: z.array(decisionAnswerSchema).max(400),
    usage: decisionUsageSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    code: inferenceErrorCodeSchema,
    message: z.string().min(1),
  }),
]);
export const decisionRequestSchema = z.strictObject({
  tier: z.string().min(1),
  input: decisionInputSchema,
  questions: decisionQuestionsSchema,
  timeoutMs: z.number().int().positive(),
  threadId: z.string().optional(),
  source: z.string().optional(),
});
export type DecisionQuestion = z.infer<typeof decisionQuestionSchema>;
export type DecisionAnswer = z.infer<typeof decisionAnswerSchema>;
export type DecisionResult = z.infer<typeof decisionResultSchema>;
export type InferenceErrorCode = z.infer<typeof inferenceErrorCodeSchema>;
export type DecisionRequest = z.infer<typeof decisionRequestSchema>;

export type TierProviderStatus = {
  installed: boolean;
  tiers: (TierInfo & { id: string })[];
  defaultedIds: string[];
  error: string | null;
};

export type DecisionsEndpointStatus = {
  detected: boolean | null;
  error: string | null;
};

export type DecisionsSetupStatus = TierProviderStatus & {
  endpoint: DecisionsEndpointStatus;
};
