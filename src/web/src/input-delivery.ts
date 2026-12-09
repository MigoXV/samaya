import { useSyncExternalStore } from "react";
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
type Delivery = {
  operationId: string;
  state: DeliveryState;
  preview: string;
  attachments: number;
};

const deliveries = new Map<string, Delivery>();
const listeners = new Set<() => void>();
const attachments = new Map<string, InputAttachments>();
const notify = () => listeners.forEach((listen) => listen());
const subscribe = (listen: () => void) => {
  listeners.add(listen);
  return () => {
    listeners.delete(listen);
  };
};

export function useInputDelivery(threadId: string) {
  return useSyncExternalStore(subscribe, () => deliveries.get(threadId));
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
  deliveries.set(threadId, {
    operationId,
    state: "sending",
    preview:
      typeof body.text === "string"
        ? body.text.trim().replace(/\s+/g, " ").slice(0, 160)
        : "",
    attachments: [body.images, body.files].reduce<number>(
      (count, list) => count + (Array.isArray(list) ? list.length : 0),
      0,
    ),
  });
  notify();
}

export function updateInputDelivery(
  threadId: string,
  operationId: string,
  state: Exclude<DeliveryState, "sending">,
) {
  const previous = deliveries.get(threadId);
  if (previous?.operationId !== operationId || previous.state === state) return;
  if (previous.state === "succeeded" || previous.state === "failed") return;
  if (previous.state === "uncertain" && state === "pending") return;
  const delivery = { ...previous, state };
  deliveries.set(threadId, delivery);
  notify();
  if (state === "succeeded" || state === "failed")
    window.setTimeout(() => {
      if (deliveries.get(threadId) !== delivery) return;
      deliveries.delete(threadId);
      notify();
    }, 3000);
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
