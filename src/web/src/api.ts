import { beginPlanMode, confirmPlanMode } from "./plan-mode-state";
import {
  beginInputDelivery,
  forgetInputAttachments,
  saveFailedInputAttachments,
  updateInputDelivery,
  type InputAttachments,
} from "./input-delivery";
import type { Receipt } from "./types";
import type { AsyncQuestionReply } from "./question-reply";
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
let csrf = "";
export function setCsrf(value: string) {
  csrf = value;
}
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Samaya-CSRF": csrf,
      ...init?.headers,
    },
  });
  const body = await response.json();
  if (response.status === 401)
    window.dispatchEvent(new Event("samaya:unauthorized"));
  if (!response.ok)
    throw new ApiError(
      typeof body.detail === "string"
        ? body.detail
        : `请求失败（${response.status}）`,
      response.status,
    );
  return body as T;
}
export type PendingOperation = {
  operationId: string;
  action: string;
  threadId?: string;
  scope: string;
  accepted?: boolean;
  uncertain?: boolean;
  asyncQuestionItemId?: string;
  attachmentCount?: number;
};

export function operationScope(body: Record<string, unknown>) {
  const question = body.asyncQuestionReply as AsyncQuestionReply | undefined;
  return question?.questionItemId
    ? `question:${body.threadId}:${question.questionItemId}`
    : String(body.requestKey || body.threadId || "create");
}
export function pendingOperations(): PendingOperation[] {
  const legacy = localStorage.getItem("samaya.pending");
  if (legacy) {
    try {
      const p = JSON.parse(legacy);
      if (p.operationId)
        localStorage.setItem(
          "samaya.operation." + p.operationId,
          JSON.stringify({ ...p, scope: p.threadId || "create" }),
        );
      localStorage.removeItem("samaya.pending");
    } catch {
      /* Keep unreadable legacy metadata for manual inspection. */
    }
  }

  return Object.keys(localStorage)
    .filter((k) => k.startsWith("samaya.operation."))
    .flatMap((k) => {
      try {
        return [JSON.parse(localStorage.getItem(k)!)];
      } catch {
        return [];
      }
    });
}
export function clearOperation(id: string) {
  forgetInputAttachments("samaya.pendingDraft." + id);
  localStorage.removeItem("samaya.operation." + id);
  window.dispatchEvent(new Event("samaya:receipts"));
}
const receiptWaiters = new Map<string, (receipt: Receipt) => void>();
export function acceptOperationReceipt(receipt: Receipt): boolean {
  if (
    receipt.state !== "succeeded" &&
    receipt.state !== "failed" &&
    receipt.state !== "uncertain"
  )
    return false;
  const entry = pendingOperations().find(
    (p) => p.operationId === receipt.operationId,
  );
  if (!entry) return false;
  if (entry.threadId && !entry.asyncQuestionItemId)
    updateInputDelivery(entry.threadId, receipt);
  if (receipt.state === "uncertain") {
    if (
      !entry.uncertain &&
      (entry.action === "send" || entry.action === "steer")
    ) {
      localStorage.setItem(
        "samaya.operation." + entry.operationId,
        JSON.stringify({ ...entry, uncertain: true }),
      );
      window.dispatchEvent(new Event("samaya:receipts"));
    }
    return false;
  }
  const draftKey = "samaya.pendingDraft." + receipt.operationId;
  const draft = sessionStorage.getItem(draftKey);
  if (receipt.state === "failed" && draft !== null && entry.threadId) {
    const failedKey =
      "samaya.failedDraft." + entry.threadId + "." + receipt.operationId;
    sessionStorage.setItem(failedKey, draft);
    saveFailedInputAttachments(draftKey, failedKey);
  }
  sessionStorage.removeItem(draftKey);
  receiptWaiters.get(receipt.operationId)?.(receipt);
  clearOperation(receipt.operationId);
  window.dispatchEvent(
    new CustomEvent("samaya:receipt-resolved", {
      detail: { entry, receipt, draft },
    }),
  );
  return true;
}
const receiptReads = new Map<string, Promise<void>>();
export async function reconcileOperations(
  entries: PendingOperation[],
): Promise<void> {
  await Promise.all(
    entries.map((entry) => {
      // An active submission already owns its SSE waiter and fallback polling.
      if (receiptWaiters.has(entry.operationId)) return;
      const existing = receiptReads.get(entry.operationId);
      if (existing) return existing;
      const read = api<Receipt>(
        "/operations/" + encodeURIComponent(entry.operationId),
        { signal: AbortSignal.timeout(5000) },
      )
        .then((receipt) => {
          if (receipt.operationId === entry.operationId)
            acceptOperationReceipt(receipt);
        })
        .catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 404) {
            acceptOperationReceipt({
              operationId: entry.operationId,
              state: "uncertain",
              result: null,
            });
          }
        })
        .finally(() => {
          receiptReads.delete(entry.operationId);
        });
      receiptReads.set(entry.operationId, read);
      return read;
    }),
  );
}
async function performOperation(
  action: string,
  body: Record<string, unknown>,
  onAccepted?: () => void,
  attachments?: InputAttachments,
): Promise<Receipt> {
  const scope = operationScope(body);
  const question = body.asyncQuestionReply as AsyncQuestionReply | undefined;
  const submit = async () => {
    const operationId =
      crypto.randomUUID?.() ||
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    const entry: PendingOperation = {
      operationId,
      action,
      threadId: body.threadId as string | undefined,
      scope,
      asyncQuestionItemId: question?.questionItemId,
      attachmentCount:
        attachments && attachments.images.length + attachments.files.length,
    };
    const inputThread =
      !question && (action === "send" || action === "steer")
        ? entry.threadId
        : undefined;
    localStorage.setItem(
      "samaya.operation." + operationId,
      JSON.stringify(entry),
    );
    const draftKey = "samaya.pendingDraft." + operationId;
    if (inputThread) {
      try {
        sessionStorage.setItem(
          draftKey,
          typeof body.text === "string" ? body.text : "",
        );
      } catch (error) {
        clearOperation(operationId);
        throw error;
      }
      beginInputDelivery(inputThread, operationId, body, attachments);
    }
    window.dispatchEvent(new Event("samaya:receipts"));
    let receipt: Receipt;
    let delivered: Receipt | undefined;
    try {
      const confirmed = new Promise<Receipt>((resolve) =>
        receiptWaiters.set(operationId, (result) => {
          delivered = result;
          resolve(result);
        }),
      );
      const submitUntilReceipt = async () => {
        const request = new AbortController();
        try {
          const post = api<Receipt>("/operations", {
            method: "POST",
            headers: { Prefer: "respond-async" },
            body: JSON.stringify({ operationId, action, body }),
            signal: AbortSignal.any([
              request.signal,
              AbortSignal.timeout(30000),
            ]),
          });
          const result = await Promise.race([confirmed, post]);
          if (result.operationId && result.operationId !== operationId)
            throw new Error("操作回执编号不匹配");
          return result.operationId ? result : { ...result, operationId };
        } finally {
          // A terminal SSE receipt already settles the write. Release the
          // browser lock even while the redundant HTTP response is in flight.
          request.abort();
        }
      };
      receipt = navigator.locks
        ? await navigator.locks.request(
            "samaya:" + scope,
            { ifAvailable: true },
            (lock) => {
              if (!lock)
                throw new ApiError("其它页面正在提交此对象，请稍后重试。", 409);
              return submitUntilReceipt();
            },
          )
        : await submitUntilReceipt();
      if (receipt.state === "pending" && delivered) receipt = delivered;
      if (receipt.state === "pending" && !inputThread) {
        if (!localStorage.getItem("samaya.operation." + operationId)) {
          try {
            receipt = await api<Receipt>(
              "/operations/" + encodeURIComponent(operationId),
              {
                signal: AbortSignal.timeout(5000),
              },
            );
          } catch {
            /* Keep the accepted state until a receipt becomes available. */
          }
        }
      }
      if (
        inputThread &&
        (receipt.state === "pending" || receipt.state === "succeeded")
      )
        window.dispatchEvent(
          new CustomEvent("samaya:input-accepted", {
            detail: { threadId: inputThread },
          }),
        );
      if (receipt.state === "pending") {
        const stored = localStorage.getItem("samaya.operation." + operationId);
        if (stored) {
          localStorage.setItem(
            "samaya.operation." + operationId,
            JSON.stringify({ ...JSON.parse(stored), accepted: true }),
          );
          window.dispatchEvent(new Event("samaya:receipts"));
        }
        onAccepted?.();
        if (inputThread) {
          updateInputDelivery(inputThread, receipt);
          return receipt;
        }
      }
      if (receipt.state === "pending") {
        while (receipt.state === "pending") {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const wait = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 1000);
          });
          const pushed = await Promise.race([confirmed, wait]);
          clearTimeout(timer);
          if (pushed) {
            receipt = pushed;
            break;
          }
          const poll = new AbortController();
          try {
            const result = await Promise.race([
              confirmed,
              api<Receipt>("/operations/" + encodeURIComponent(operationId), {
                signal: AbortSignal.any([
                  poll.signal,
                  AbortSignal.timeout(5000),
                ]),
              }),
            ]);
            if (result.operationId === operationId) receipt = result;
          } catch {
            /* The accepted operation continues while connectivity recovers. */
          } finally {
            poll.abort();
          }
        }
      }
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        if (inputThread) {
          acceptOperationReceipt({
            operationId,
            state: "failed",
            result: { message: error.message },
          });
        } else clearOperation(operationId);
        throw error;
      }
      if (inputThread || question)
        acceptOperationReceipt({
          operationId,
          state: "uncertain",
          result: null,
        });
      throw new Error(
        inputThread
          ? "发送结果待确认，消息已保留在暂存内容。"
          : "提交结果正在后台核对。",
        {
          cause: error,
        },
      );
    } finally {
      receiptWaiters.delete(operationId);
    }
    acceptOperationReceipt(receipt);
    if (receipt.state !== "succeeded")
      throw new Error(
        (receipt.state === "failed" ? "操作失败：" : "结果待确认：") +
          String(receipt.result?.message || "请查询回执"),
      );
    return receipt;
  };
  return submit();
}

export async function operation(
  action: string,
  body: Record<string, unknown>,
  onAccepted?: () => void,
  attachments?: InputAttachments,
): Promise<Receipt> {
  const target = (body.args as { value?: string })?.value;
  const changingMode =
    (target === "plan" || target === "default") &&
    action === "command" &&
    body.command === "plan" &&
    typeof body.threadId === "string";
  const tid = String(body.threadId || "");
  if (changingMode) beginPlanMode(tid, target);
  try {
    const receipt = await performOperation(
      action,
      body,
      onAccepted,
      attachments,
    );
    if (changingMode)
      confirmPlanMode(
        tid,
        typeof receipt.result?.mode === "string"
          ? receipt.result.mode
          : undefined,
        !!receipt.result?.settingsPending,
      );
    return receipt;
  } catch (error) {
    if (changingMode) confirmPlanMode(tid, undefined, true);
    throw error;
  }
}
