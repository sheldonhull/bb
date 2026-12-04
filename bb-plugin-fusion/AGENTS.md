# Fusion

Fusion gives each BB turn a predictable execution path while allowing Provider Hub Decisions to choose a workflow for the task.
Keep routing and judging in Decisions, draft and review work in hidden BB threads, and the user-facing answer in the original thread.

## Execution contract

- Resolve eligibility from the configured worker roles and available Decisions profiles.
  Honor manual selection and use the only eligible pattern directly.
  With multiple patterns, ask Decisions to choose from the eligible set.
  When automatic routing fails, prefer the configured pattern if it can run independently.
  Otherwise use the first eligible independent pattern.
- A fresh inference may select a different workflow.
  Persist the choice, configuration, and phase before starting workers.
  Recovery must use that choice and reuse existing workers and receipts.
- Run Cascade with at most three judge passes and two repairs.
  At the pass limit, hand off the best available draft.
  Run Critique with one draft and three independent reviewers.
  Ask reviewers for read-only feedback and preserve the distinction between an instruction and a runtime restriction.
- Attach results as agent-only context to the original queued send.
  Dispatch that send once and keep completion tied to the visible thread.
  A later send starts a new run even when its prompt text matches.
- Render progress from persisted transitions.
  Compact uses one row.
  Flow traces the actual repair loop or parallel reviews, with timers and visits attached to stages.

## Verification

Exercise automatic selection, fallback, and recovery through the queued-send entry point.
Check that repeated events reuse receipts, preserve the route, and produce one handoff.
Test Cascade through the pass limit and Critique with reviewers that finish out of order.
