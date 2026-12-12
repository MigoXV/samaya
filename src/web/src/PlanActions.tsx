import { useEffect, useState } from "react";
import { api, type PendingOperation } from "./api";
import { useSharedPlanMode } from "./plan-mode-state";
import { readSavedPlan, writeSavedPlan, type SavedPlan } from "./saved-plan";
import type { Receipt } from "./types";

type Plan = SavedPlan & {
  execution?: "executed" | "pending" | "uncertain" | null;
};
type PlanHistory = { latestTurnId: string | null; plan: Plan | null };
type ModeSettings = { current: string; expectedTurnId: string | null };

export function PlanActions({
  tid,
  turnId,
  editable,
  connected,
  uncertain,
  active,
  run,
  open,
}: {
  tid: string;
  turnId?: string;
  editable: boolean;
  connected: boolean;
  uncertain: boolean;
  active: boolean;
  run: (
    action: string,
    body: Record<string, unknown>,
  ) => Promise<Receipt | null>;
  open: (id: string) => void;
}) {
  const mode = useSharedPlanMode(tid);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [verified, setVerified] = useState<
    (ModeSettings & { version: number }) | null
  >(null);
  const [checking, setChecking] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [inputAccepted, setInputAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const request = new AbortController();
    let currentRequest: AbortController | undefined;
    const verify = () => {
      currentRequest?.abort();
      setChecking(true);
      if (!connected) return;
      const attempt = new AbortController();
      currentRequest = attempt;
      const version = mode.version;
      const path = `/threads/${encodeURIComponent(tid)}`;
      const signal = attempt.signal;
      const history = api<PlanHistory>(`${path}/latest-plan`, { signal });
      void history.then(
        async ({ latestTurnId, plan: found }) => {
          if (signal.aborted) return;
          const saved = readSavedPlan(tid);
          const next = found && {
            ...found,
            deferred:
              saved?.turnId === found.turnId &&
              saved.planItemId === found.planItemId &&
              saved.deferred,
          };
          writeSavedPlan(
            tid,
            next && {
              turnId: next.turnId,
              planItemId: next.planItemId,
              deferred: next.deferred,
            },
          );
          setPlan(next);
          // The composer already reads the mode. Only recheck it here for a
          // plan that could actually be executed against the latest turn.
          const native =
            next && !next.execution && next.turnId === latestTurnId
              ? await api<ModeSettings>(`${path}/mode-settings`, {
                  signal,
                }).catch(() => null)
              : null;
          if (signal.aborted) return;
          setVerified(
            native && native.expectedTurnId === latestTurnId
              ? { ...native, version }
              : null,
          );
          setChecking(false);
        },
        () => {
          if (signal.aborted) return;
          setVerified(null);
          setChecking(false);
        },
      );
    };
    verify();
    const { signal } = request;
    const onAccepted = (event: Event) => {
      if ((event as CustomEvent<{ threadId: string }>).detail.threadId === tid)
        setInputAccepted(true);
    };
    const onTurn = (event: Event) => {
      if ((event as CustomEvent<{ threadId: string }>).detail.threadId !== tid)
        return;
      setInputAccepted(false);
      verify();
    };
    const onReceipt = (event: Event) => {
      const { entry, receipt } = (
        event as CustomEvent<{ entry: PendingOperation; receipt: Receipt }>
      ).detail;
      if (
        entry.threadId === tid &&
        (entry.action === "send" || entry.action === "steer") &&
        receipt.state === "failed"
      ) {
        setInputAccepted(false);
        verify();
      }
    };
    window.addEventListener("samaya:receipt-resolved", onReceipt, { signal });
    window.addEventListener("samaya:input-accepted", onAccepted, { signal });
    window.addEventListener("samaya:turn-started", onTurn, { signal });
    window.addEventListener("samaya:turn-completed", onTurn, { signal });
    window.addEventListener("samaya:plan-execution", onTurn, { signal });
    return () => {
      request.abort();
      currentRequest?.abort();
    };
  }, [tid, connected, turnId, active, refresh, mode.version]);

  const actionable =
    plan &&
    editable &&
    connected &&
    !uncertain &&
    !active &&
    !inputAccepted &&
    !checking &&
    !mode.target &&
    !plan.execution &&
    verified?.version === mode.version &&
    verified.current === "plan" &&
    verified.expectedTurnId === plan.turnId;
  if (!plan || !actionable) return null;

  const execute = async (clearContext: boolean) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await run("plan_execute", {
        threadId: tid,
        turnId: plan.turnId,
        planItemId: plan.planItemId,
        clearContext,
      });
      if (!result) {
        setError("执行未完成，请查看操作结果。");
        return;
      }
      setPlan((previous) =>
        previous?.turnId === plan.turnId &&
        previous.planItemId === plan.planItemId
          ? {
              ...previous,
              execution: result.result?.turn ? "executed" : "uncertain",
            }
          : previous,
      );
      const target = result.result?.threadId;
      if (typeof target === "string" && target !== tid) open(target);
    } finally {
      setBusy(false);
      setRefresh((value) => value + 1);
    }
  };

  return (
    <section className="plan-actions" aria-label="执行计划" aria-busy={busy}>
      <div className="plan-actions-buttons">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void execute(false)}
        >
          执行计划
        </button>
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => void execute(true)}
        >
          清空上下文执行
        </button>
        {!plan.deferred && (
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() => {
              writeSavedPlan(tid, {
                turnId: plan.turnId,
                planItemId: plan.planItemId,
                deferred: true,
              });
              setPlan({ ...plan, deferred: true });
            }}
          >
            留在计划模式
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
