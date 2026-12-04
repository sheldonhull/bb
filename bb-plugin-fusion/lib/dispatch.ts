import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";

type QueueRow = MessageDispatchHookContext["queuedMessages"][number];
type Input = QueueRow["content"];
type DispatchRun = {
  runId: string;
  threadId: string;
  projectId: string;
  prompt: string;
  input: Input;
  signal: AbortSignal;
};
type DispatchJob = {
  rowId: string;
  runId: string | null;
  controller: AbortController;
  wakeAgain: boolean;
};

const handoffPrefix = "Private Fusion draft ";
const legacyHandoffPrefix = "Fusion completed the worker stages for ";
const wait = { action: "wait", reason: "Fusion is preparing this turn." } as const;
const failed = {
  action: "wait",
  reason: "Fusion failed to prepare this turn. Check Fusion progress or use Send now.",
} as const;
const proceed = { action: "proceed" } as const;
const isUserRow = (row: QueueRow) => row.initiator === "user" && row.payload.kind === "inline";
const isHandoff = (part: Input[number]) =>
  part.type === "text" &&
  part.visibility === "agent-only" &&
  (part.text.startsWith(handoffPrefix) || part.text.startsWith(legacyHandoffPrefix));

function originalInput(row: QueueRow): Input {
  return row.content.filter((part) => !isHandoff(part));
}

function runIdFor(row: QueueRow): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(originalInput(row)))
    .digest("hex");
  return `fusion-queue:${row.id}:${hash}`;
}

function handoffHeader(runId: string): string {
  return `${handoffPrefix}${createHash("sha256").update(runId).digest("hex").slice(0, 16)}\n`;
}

function hasHandoff(row: QueueRow): boolean {
  const runId = runIdFor(row);
  return row.content.some(
    (part) =>
      isHandoff(part) &&
      part.type === "text" &&
      (part.text.startsWith(handoffHeader(runId)) ||
        part.text.startsWith(`${legacyHandoffPrefix}${runId}.\n`))
  );
}

export function registerFusionDispatch(
  bb: BbPluginApi,
  options: {
    isEnabled(threadId: string): Promise<boolean>;
    hasFailed(threadId: string, runId: string): Promise<boolean>;
    run(request: DispatchRun): Promise<string>;
    markDispatched(threadId: string, runId: string): Promise<void>;
    completeReply(threadId: string): Promise<void>;
    cancel(threadId: string, runId: string): Promise<void>;
  }
): () => void {
  const active = new Map<string, DispatchJob>();
  let disposed = false;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined;

  function recheck() {
    if (disposed || recheckTimer !== undefined) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = undefined;
      void bb.experimental_hooks.recheck("message.dispatch").catch((error) => {
        bb.log.warn(`Fusion could not schedule queue dispatch: ${String(error)}`);
      });
    }, 1100);
  }

  async function releaseWithResult(
    row: QueueRow,
    runId: string,
    result: string | null,
    signal: AbortSignal
  ) {
    const { threadId, id: queuedMessageId } = row;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (signal.aborted || !(await options.isEnabled(threadId))) return;
      const latest = (await bb.sdk.threads.queue.list({ threadId })).find(
        (candidate) => candidate.id === queuedMessageId
      );
      if (latest === undefined || runIdFor(latest) !== runId) return;
      if (latest.waitingOn?.kind !== "plugin" || latest.waitingOn.pluginId !== bb.pluginId) return;
      try {
        const updated = await bb.sdk.threads.queuedMessages.update({
          threadId,
          queuedMessageId,
          expectedUpdatedAt: latest.updatedAt,
          sendAt: Date.now() + 5_000,
          ...(result === null || hasHandoff(latest)
            ? {}
            : {
                input: [
                  ...originalInput(latest),
                  {
                    type: "text",
                    visibility: "agent-only",
                    mentions: [],
                    text: `${handoffHeader(runId)}Use the draft and any reviews below as private working notes. Answer the original request and carry out any remaining requested work. Keep the wrapper out of your reply. Fusion has already run for this message.\n\n${result}`,
                  },
                ],
              }),
        });
        if (updated.waitingOn?.kind === "plugin") recheck();
        return;
      } catch (error) {
        if (attempt === 3) throw error;
        await delay(100, undefined, { signal });
      }
    }
  }

  async function drain(threadId: string) {
    if (disposed) return;
    const existing = active.get(threadId);
    if (existing !== undefined) {
      existing.wakeAgain = true;
      return;
    }
    const controller = new AbortController();
    const job: DispatchJob = { rowId: "", runId: null, controller, wakeAgain: false };
    active.set(threadId, job);
    try {
      if (!(await options.isEnabled(threadId))) return;
      const thread = await bb.sdk.threads.get({ threadId });
      if (!["idle", "pending", "error"].includes(thread.status)) return;
      while (!controller.signal.aborted && (await options.isEnabled(threadId))) {
        const rows = await bb.sdk.threads.queue.list({ threadId, waitHolder: "plugin:fusion" });
        const row = rows.find(
          (entry) => isUserRow(entry) && (entry.sendAt === null || !hasHandoff(entry))
        );
        if (row === undefined) break;
        job.rowId = row.id;
        const runId = runIdFor(row);
        job.runId = runId;
        if (hasHandoff(row)) {
          await releaseWithResult(row, runId, null, controller.signal);
          continue;
        }
        if (await options.hasFailed(threadId, runId)) break;
        const input = originalInput(row);
        const prompt = input
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n\n");
        const result = await options.run({
          runId,
          threadId,
          projectId: thread.projectId,
          prompt,
          input,
          signal: controller.signal,
        });
        await releaseWithResult(row, runId, result, controller.signal);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (job.runId !== null && (await options.hasFailed(threadId, job.runId))) recheck();
        throw error;
      }
    } finally {
      active.delete(threadId);
      if (job.wakeAgain) wake(threadId);
    }
  }

  function wake(threadId: string) {
    void drain(threadId).catch((error) => {
      bb.log.warn(`Fusion could not prepare a queued turn in ${threadId}: ${String(error)}`);
    });
  }

  bb.experimental_hooks.on("message.dispatch", async (context) => {
    if (context.initiator !== "user" && context.initiator !== "mixed") return proceed;
    const row = context.queuedMessages.find((entry) => isUserRow(entry) && !hasHandoff(entry));
    if (context.queuedMessages.length > 0 && row === undefined) return proceed;
    if (!(await options.isEnabled(context.thread.id))) return proceed;
    return row !== undefined && (await options.hasFailed(row.threadId, runIdFor(row)))
      ? failed
      : wait;
  });

  bb.events.on("message.queued", ({ entry }) => {
    if (entry.waitingOn?.kind === "plugin" && entry.waitingOn.pluginId === bb.pluginId) {
      wake(entry.threadId);
    }
  });
  bb.events.on("message.dispatched", ({ entry }) => {
    if (hasHandoff(entry)) {
      void options.markDispatched(entry.threadId, runIdFor(entry)).catch((error) => {
        bb.log.warn(`Fusion could not confirm the queued handoff: ${String(error)}`);
      });
    } else {
      cancel(entry);
    }
  });
  function cancel(entry: QueueRow) {
    const job = active.get(entry.threadId);
    if (job?.rowId === entry.id) job.controller.abort();
    if (!isUserRow(entry)) return;
    void options.cancel(entry.threadId, runIdFor(entry)).catch((error) => {
      bb.log.warn(`Fusion could not cancel the queued run: ${String(error)}`);
    });
  }
  bb.events.on("message.cancelled", ({ entry }) => cancel(entry));
  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    try {
      if (lastAssistantText !== null) await options.completeReply(thread.id);
    } finally {
      wake(thread.id);
    }
  });
  bb.events.on("thread.failed", ({ thread }) => wake(thread.id));
  bb.events.on("thread.archived", ({ thread }) => active.get(thread.id)?.controller.abort());
  bb.events.on("thread.deleted", ({ thread }) => active.get(thread.id)?.controller.abort());
  bb.onDispose(() => {
    disposed = true;
    clearTimeout(recheckTimer);
    for (const job of active.values()) job.controller.abort();
  });
  void Promise.resolve()
    .then(() => bb.sdk.threads.queue.list({ waitHolder: "plugin:fusion" }))
    .then((rows) => {
      for (const threadId of new Set(rows.map((row) => row.threadId))) wake(threadId);
      if (rows.length > 0) recheck();
    })
    .catch((error) => {
      bb.log.warn(`Fusion could not recover queued turns: ${String(error)}`);
    });
  return recheck;
}
