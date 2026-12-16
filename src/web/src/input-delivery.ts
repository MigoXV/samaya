import { useSyncExternalStore } from "react";
import type { PendingOperation } from "./api";
import type { Item, Receipt } from "./types";
import type { FileDraft } from "./composer-files";
import type { InputImage } from "./composer-images";
import type { InputReference } from "./composer-model";

export type InputAttachments = {
  files: FileDraft[];
  images: InputImage[];
  references: InputReference[];
};
type DeliveryState =
  "sending" | "pending" | "succeeded" | "failed" | "uncertain";
export type Delivery = {
  operationId: string;
  state: DeliveryState;
  text: string;
  draft?: InputAttachments;
  attachmentCount: number;
  userMessageId?: string;
  turnId?: string;
  error?: string;
};

const empty: Delivery[] = [];
const deliveries = new Map<string, Delivery[]>();
const listeners = new Set<() => void>();
const attachments = new Map<string, InputAttachments>();
const notify = () => listeners.forEach((listen) => listen());
const subscribe = (listen: () => void) => {
  listeners.add(listen);
  return () => {
    listeners.delete(listen);
  };
};

export function useInputDeliveries(threadId: string) {
  return useSyncExternalStore(
    subscribe,
    () => deliveries.get(threadId) ?? empty,
  );
}

function save(tid: string, rows: Delivery[]) {
  if (rows.length) deliveries.set(tid, rows);
  else deliveries.delete(tid);
  notify();
}

export function recoverInputs(tid: string, operations: PendingOperation[]) {
  const rows = deliveries.get(tid) ?? empty;
  const recovered: Delivery[] = [];
  for (const op of operations) {
    if (
      op.threadId !== tid ||
      op.asyncQuestionItemId ||
      !["send", "steer"].includes(op.action) ||
      rows.some((row) => row.operationId === op.operationId)
    )
      continue;
    const key = "samaya.pendingDraft." + op.operationId;
    const text = sessionStorage.getItem(key);
    if (text === null) continue;
    recovered.push({
      operationId: op.operationId,
      state: op.accepted && !op.uncertain ? "pending" : "uncertain",
      text,
      draft: attachments.get(key),
      attachmentCount: op.attachmentCount ?? 0,
    });
  }
  if (recovered.length) save(tid, [...rows, ...recovered]);
}

export function beginInputDelivery(
  threadId: string,
  operationId: string,
  body: Record<string, unknown>,
  draft?: InputAttachments,
) {
  if (
    draft &&
    (draft.images.length || draft.files.length || draft.references.length)
  )
    attachments.set("samaya.pendingDraft." + operationId, draft);
  const rows = deliveries.get(threadId) ?? empty;
  save(threadId, [
    ...rows.filter((row) => row.state !== "failed"),
    {
      operationId,
      state: "sending",
      text: typeof body.text === "string" ? body.text : "",
      draft,
      attachmentCount: (draft?.images.length ?? 0) + (draft?.files.length ?? 0),
    },
  ]);
  window.dispatchEvent(
    new CustomEvent("samaya:input-queued", {
      detail: { threadId, operationId },
    }),
  );
}

export function updateInputDelivery(threadId: string, receipt: Receipt) {
  const rows = deliveries.get(threadId);
  const previous = rows?.find((row) => row.operationId === receipt.operationId);
  if (
    !rows ||
    !previous ||
    previous.state === receipt.state ||
    previous.state === "succeeded" ||
    previous.state === "failed" ||
    (previous.state === "uncertain" && receipt.state === "pending")
  )
    return;
  const messageId = receipt.result?.userMessageId;
  const turnId =
    (receipt.result?.turn as { id?: string } | undefined)?.id ??
    receipt.result?.turnId;
  const delivery: Delivery = {
    ...previous,
    state: receipt.state,
    turnId: typeof turnId === "string" ? turnId : undefined,
    userMessageId: typeof messageId === "string" ? messageId : undefined,
    error:
      receipt.state === "failed"
        ? String(receipt.result?.message ?? "发送失败")
        : undefined,
  };
  save(
    threadId,
    rows.map((row) => (row === previous ? delivery : row)),
  );
}

export function dismissInput(operationId: string) {
  for (const [tid, rows] of deliveries) {
    if (rows.some((row) => row.operationId === operationId))
      save(
        tid,
        rows.filter((row) => row.operationId !== operationId),
      );
  }
}

// Match exact native identity only. Two consecutive prompts can be identical.
export function reconcileInputs(tid: string, items: Item[]) {
  const rows = deliveries.get(tid);
  if (!rows?.length) return;
  const remaining = rows.filter((row) => {
    const native = items.find(
      (item) =>
        item.type === "userMessage" &&
        (item.clientId === row.operationId || item.id === row.userMessageId),
    );
    if (!native) return true;
    window.dispatchEvent(
      new CustomEvent("samaya:input-matched", {
        detail: {
          threadId: tid,
          operationId: row.operationId,
          itemId: native.id,
        },
      }),
    );
    return false;
  });
  if (remaining.length !== rows.length) save(tid, remaining);
}

export function getInputAttachments(key: string) {
  return attachments.get(key);
}

export function forgetInputAttachments(key: string) {
  attachments.delete(key);
}

export function saveFailedInputAttachments(
  pendingKey: string,
  failedKey: string,
) {
  const draft = attachments.get(pendingKey);
  if (draft) attachments.set(failedKey, draft);
}
