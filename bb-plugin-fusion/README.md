# Fusion

Fusion runs Copilot-style Single, Cascade, and Critique workflows from a per-thread, default-off composer control.
Its Setup page separates **Provider Hub Decisions profiles** from **BB worker provider/model choices**.

## Execution

```text
Optional control call:
Fusion routing / judge ⇄ Provider Hub Decisions API profile
                      direct `decide` RPC; no worker thread

Worker execution:
Normal Send → Fusion holds the queued message → BB SDK starts hidden workers
            → Fusion adds worker output to the same message → visible BB agent answers
```

- **Provider Hub Decisions profile** selects a live Provider Hub profile for a direct `decide` API call.
  Setup verifies endpoint registration.
  The run sends its first inference request only when it needs a decision.
- **Worker provider/model** comes from BB's host-owned provider/model picker, once per worker role.
  Each hidden worker uses that selection through `bb.sdk.threads.spawn`.
  Assign different providers to different roles to mix harnesses.
  If the checkout has no usable Git branch for a worktree, Fusion asks the worker to draft in the existing workspace and leave it untouched.
- **Visible agent** receives worker output and writes the message shown to the user.
  Fusion holds the original send with `message.dispatch` and adds worker output as agent-only context before asking BB to dispatch it.
  The transcript shows the original user message and the visible agent's answer.

## Setup

Enable Fusion from the atom icon in the composer.
Turn Fusion off to open **Setup** for this thread.
Turning Fusion on closes the panel.
Automatic workflow selection is the default for new settings.
Assign a BB provider/model independently to each role in every pattern Fusion may choose.
The page shows which worker roles share a provider and which use another one.
A typical mix assigns Codex (OpenAI) to drafts and Claude Code (Anthropic) to reviews.
Manual pattern selection remains available as an override.

Provider Hub status separates "running" from "Decisions endpoint detected."
Provider Hub reports whether it registered the `decide` method.
That check confirms registration only.
Run a decision to verify that the selected profile can complete inference.

Fusion uses Provider Hub's marked default Decisions profile unless you choose another.
With one fully configured pattern, Fusion selects it directly and skips the routing API call.
With multiple configured patterns, Fusion calls Provider Hub Decisions using the Hub default or your override.
If routing fails, Fusion falls back to an eligible Single or Critique workflow.
Cascade uses the same Hub default for judging unless you select a different judge profile.

The **New thread defaults** Settings section sets starting patterns and per-role BB worker selections for new threads.
It also lets you override the Hub profile used by Decisions.
New threads still start with Fusion off.
Thread Setup overrides those defaults for that thread.

## Patterns

- **Single** starts one hidden worker thread with its configured BB provider/model.
- **Cascade** starts with a draft.
  Provider Hub Decisions accepts it or requests escalation.
  Fusion can then start a repair worker.
  It allows three judge passes and returns the best available draft if the third pass still escalates.
- **Critique** starts a primary draft worker and three hidden reviewer threads.
  Fusion asks reviewers for read-only feedback.
  The current thread API cannot enforce that instruction.
  The visible agent uses their notes to write the answer.

## Recovery and progress

Each run saves its pattern and phase.
It also records worker provider/model selections, Decisions profiles, child IDs, decisions, and output receipts.
An ordinary Send automatically starts the workflow while Fusion is on.
Fusion uses the queued message ID and its content to recover the run after a plugin reload.
Each send starts a new run, even when its prompt matches an earlier turn.
To bypass Fusion on a held message, choose **Send now**.
For older sessions, inspect the run with `fusion_run status`.

During automatic routing, the thread header waits for the selected workflow before drawing its stages.
Each stage keeps its elapsed time, including time accumulated across repeated Judge and Repair passes.
The images below show fixture runs rendered by the plugin.

**Compact** shows visits and timers in one row.

![Compact Cascade strip with Judge on its third pass](docs/images/compact.png)

**Flow** highlights the most recent path.
This Cascade run has returned from its second repair.

![Cascade Flow with the return arrow from Repair to Judge highlighted](docs/images/cascade-flow.png)

Critique shows each reviewer in a separate lane and joins their results at Revise.
Correctness and Coverage have finished while Clarity is still running.

![Critique Flow with two completed reviewers and the Clarity reviewer running](docs/images/critique-flow.png)

## CLI

```sh
bb fusion status --thread-id <id>
bb fusion on --thread-id <id>
bb fusion off --thread-id <id>
```

Add `--json` for saved settings and details of the last run.
The output includes saved worker provider/model selections and Decisions profiles.
It hides worker IDs and prompts.
The root repo registers the local `bb-plugin-fusion` source.
The coordinator installs and activates it.
