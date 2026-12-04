# Fusion

Fusion runs Copilot-style Single, Cascade, and Critique workflows from a per-thread, default-off composer control.
Its Setup page separates **Provider Hub Decisions profiles** from **BB worker provider/model choices**.

## Architecture

![Sequence from the original send through BB queue hold, Fusion orchestration, optional Provider Hub routing, hidden workers, and dispatch to the visible agent](docs/images/fusion-runtime.svg)

With Fusion on, a normal **Send** starts the workflow through BB's message queue.
Fusion holds the original message while the workers run.
The visible agent starts after Fusion attaches the results and releases the message.
For the queue and recovery details, see the [plugin overview](PLUGIN_OVERVIEW.md).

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

![Single hands off one draft, Cascade can loop from Repair back to Judge, and Critique joins three independent reviews before the visible answer](docs/images/fusion-patterns.svg)

- **Single** starts one hidden worker thread with its configured BB provider/model.
- **Cascade** starts with a draft.
  Provider Hub Decisions accepts it or sends it to a repair worker for revision and another judge pass.
  Each run allows up to three judge passes and two repairs.
  If the third pass escalates, Fusion hands off the latest draft.
- **Critique** starts a primary draft worker and three hidden reviewer threads.
  Fusion asks reviewers for read-only feedback, and the visible agent uses their notes to write the answer.
  The current thread API cannot enforce the read-only instruction.

## Recovery and progress

Fusion uses the queued message ID and content to recover a run after a reload.
The run keeps its chosen workflow and resumes from saved progress.
Each new send starts its own run, even when its prompt matches an earlier turn.
To bypass Fusion on a held message, choose **Send now**.
For older sessions, inspect the run with `fusion_run status`.

During automatic routing, the thread header waits for the selected workflow before drawing its stages.
It shows how Fusion selected that workflow and which alternatives qualified.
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

## Development

From this directory, run `mise exec -- aube install --frozen-lockfile` to install dependencies.
Run `mise exec -- aube run --no-install test` and `mise exec -- aube run --no-install typecheck` for verification.
Use `bb plugin build` to build the local plugin.
To load it in BB, run `bb plugin install path:./bb-plugin-fusion` from the checkout root.
