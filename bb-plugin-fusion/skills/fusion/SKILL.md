---
name: fusion
description: Configure Fusion patterns, Provider Hub Decisions profiles, and BB worker provider/models from the BB composer controls or `bb fusion` CLI.
---

# Fusion

Use the Fusion composer action to enable the workflow for the current thread.
New threads start with Fusion off.
**New thread defaults** in Plugin Settings set automatic workflow selection, the Hub Decisions profile, and each worker role's BB provider/model.
Thread Setup can override those defaults for one thread.

Open **Setup** to choose Single, Cascade, or Critique and review the stage preview and execution path.

## Choose the execution path

- **Provider Hub Decisions profile.** The Hub uses its marked default unless the user chooses an override.
  It supplies the model and effort for direct `decide` API calls.
  Setup reports whether Provider Hub registered the Decisions endpoint.
  Fusion sends an inference request only when a run needs a decision.
  Automatic routing uses the route profile when several ready patterns need a choice.
  Cascade can use a separate judge profile.
- **BB worker provider/model:** the host-owned picker sets provider, model, and reasoning independently for each worker role.
  Choose Codex (OpenAI) for a draft and Claude Code (Anthropic) for reviewers, or assign providers differently.
  Fusion starts hidden workers with `bb.sdk.threads.spawn`.
  Setup shows every pattern's worker roles when automatic routing is on, so users can mix providers across the workflow.
- **Visible answer.** The current visible BB agent receives worker output and writes the answer shown in chat.

Automatic route selection starts on by default.
Manual pattern selection starts the chosen workflow directly.
It skips the routing API call.
Before routing, check that each candidate has its required worker selections.
Cascade also needs a live judge profile.
If one pattern qualifies, Fusion picks it directly without a route API call.
If several qualify, Provider Hub Decisions chooses among them with the route profile.
Cascade uses its judge profile to accept a draft or request a repair.

## Patterns

- **Single** starts one worker with its assigned BB provider/model.
- **Cascade** starts a draft worker.
  Provider Hub Decisions reviews each draft.
  When the judge requests another pass, Fusion starts a repair worker.
  The judge can request up to two repairs before the third pass returns the best available draft.
- **Critique** starts one draft worker and three independent hidden reviewers.
  Reviewers return read-only feedback.
  BB currently relies on the reviewer prompt to limit edits.
  Their notes go to the visible agent for the final answer.

## Recovery and progress

Run `bb fusion status --thread-id <id>` to inspect the thread.
Use `bb fusion on --thread-id <id>` or `bb fusion off --thread-id <id>` to toggle it.
Add `--json` for saved settings and details of the last run.

With Fusion enabled, send an ordinary message to start the workflow.
Fusion holds the original send until the workers finish.
It releases the message with their results as agent-only context.
The original visible agent uses the supplied results to write the answer.
Fusion resumes held messages by queue identity after a plugin reload.
Each new send starts a separate run.
The queue's **Send now** action skips the hold.
Use `fusion_run` with action `status` to inspect saved work.
Use action `resume` for explicit recovery of a run started through the tool.

Compact shows the stage path in one row.
Flow traces Cascade's repair loop and Critique's parallel reviews.
Scroll horizontally to inspect every node in a narrow thread header.
Find the selected workflow in the Route box.
Each stage timer counts up while the stage runs and keeps its duration when it ends.
The endpoint status and execution-path diagram help distinguish direct Provider Hub calls from hidden BB worker threads.
