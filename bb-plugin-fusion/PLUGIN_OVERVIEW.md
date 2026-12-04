# Fusion plugin overview

Fusion brings Copilot-style Single, Cascade, and Critique workflows to BB threads.
See the [README](README.md) for setup, the workflow diagrams, and examples of the two progress views.

## Setup model

Setup treats two kinds of choices as separate settings:

- **Provider Hub Decisions profile:** a live Hub profile used by direct `decide` RPC calls for automatic route selection and Cascade judging.
  The status check confirms that Provider Hub registered its endpoint.
  A run sends the first inference request.
- **BB worker provider/model:** the BB host's provider/model picker configures each hidden worker thread.
  The SDK starts those threads with the selected provider, model, reasoning level, and optional service tier.
  Different roles can use different providers.

Automatic routing is the default for new settings.
When only one pattern has every required worker assignment and Cascade has a live judge profile, Fusion selects it directly.
When several patterns qualify, Provider Hub Decisions chooses with the Hub default profile or your override.
Every worker role can use a different BB provider and model.

The current visible agent receives hidden-worker output and writes the visible answer.
Fusion appends the worker output as agent-only context to the original queued message.

## Runtime

1. With Fusion on, the `message.dispatch` hook holds the ordinary user send.
2. A `message.queued` event wakes Fusion to prepare the run outside the hook.
   Fusion saves the route before starting any hidden workers.
3. The queue update attaches the draft and any reviews as agent-only input.
   BB dispatches the original message, and the existing agent writes its reply in the same chat.
4. Fusion marks the answer complete after BB reports the visible thread is idle with an assistant reply.

The queued message ID and original input identify the run.
The saved snapshot records the selected workflow, the routing decision and eligible alternatives, worker configurations, Decisions profiles, stage timings, and output receipts.
After a plugin reload, Fusion can continue with the saved route and reuse completed work.
**Send now** bypasses the queue hold.

The composer row shows an icon-only, default-off toggle and a Setup action while Fusion is off.
Enabling Fusion closes Setup and hides that action.
Setup opens a thread-scoped side panel with service status, a stage preview, and an execution-path diagram.
It also provides Decisions controls and independent BB worker pickers for each eligible role.
Plugin Settings sets new-thread defaults.
Thread Setup overrides those defaults for one thread.

The header shows routing first, then draws the selected path and tracks elapsed time.
It never exposes worker IDs or output.
Flow draws connected stages and Cascade's accept/escalate/repair loop within the header width.

Fusion asks Critique reviewers to return read-only feedback.
BB's current `threads.spawn` API cannot enforce that instruction.
