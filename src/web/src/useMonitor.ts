import { confirmPlanMode } from "./plan-mode-state";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, acceptOperationReceipt } from "./api";
import type { TurnActivity } from "./types";
import type {
  MonitorPatch,
  MonitorSnapshot,
  Observation,
  ObservationFields,
} from "./monitor";

function updateRecord(
  record: Observation,
  fields: ObservationFields,
): Observation {
  const { thread, turn, ...rest } = fields;
  return {
    ...record,
    ...rest,
    thread: thread ? { ...record.thread, ...thread } : record.thread,
    turn: turn && record.turn ? { ...record.turn, ...turn } : record.turn,
  };
}

function requestsChanged(
  snapshot: MonitorSnapshot | null,
  patch: MonitorPatch,
) {
  const keys =
    patch.requestStates ?? patch.requestKeys?.map((key) => key + ":");
  if (!keys) return false;
  const known =
    snapshot?.pendingRequests.map(
      (request) => request.key + ":" + (request.responseState || ""),
    ) ?? [];
  return JSON.stringify(known) !== JSON.stringify(keys);
}

export function useMonitor(deferSnapshot = false) {
  const [data, setData] = useState<MonitorSnapshot | null>(null),
    [records, setRecords] = useState(new Map<string, Observation>()),
    [online, setOnline] = useState(false),
    [nativeConnection, setNativeConnection] = useState<string>(),
    [disconnected, setDisconnected] = useState(false),
    [recovering, setRecovering] = useState(true),
    [error, setError] = useState("");
  const current = useRef<MonitorSnapshot | null>(null),
    fetching = useRef(false),
    again = useRef(false),
    alive = useRef(true),
    failedRead = useRef(false),
    buffer = useRef<MonitorPatch[]>([]),
    deferred = useRef(deferSnapshot),
    snapshotPending = useRef(false);
  const install = useCallback(
    (...[next, full]: [MonitorSnapshot, true] | [MonitorPatch, false]) => {
      const old = current.current;
      if (
        !full &&
        (!old ||
          old.generation !== next.generation ||
          (next.baseRevision ?? next.revision - 1) > old.revision)
      ) {
        setRecovering(true);
        return false;
      }
      if (
        old &&
        old.generation === next.generation &&
        (next.revision < old.revision ||
          (!full && next.revision === old.revision))
      )
        return true;
      const merged = full
        ? next
        : {
            ...old,
            ...next,
            changes: next.changes ?? old!.changes,
            pendingRequests: old!.pendingRequests,
          };
      current.current = merged;
      setData(merged);
      const times = full ? undefined : next.recordTimes;
      const fields = full ? undefined : next.recordFields;
      if (
        !full &&
        !next.records.length &&
        !next.removed?.length &&
        !Object.keys(fields ?? {}).length &&
        !Object.keys(times ?? {}).length
      )
        return true;
      setRecords((prev) => {
        const incoming = new Map(next.records.map((r) => [r.thread.id, r]));
        const map = full
          ? new Map([...prev].filter(([id]) => incoming.has(id)))
          : new Map(prev);
        for (const [id, record] of incoming)
          if (map.has(id)) map.set(id, record);
        for (const r of [...incoming.values()]
          .filter((record) => !map.has(record.thread.id))
          .sort((a, b) => b.thread.updatedAt - a.thread.updatedAt))
          map.set(r.thread.id, r);
        for (const [id, update] of Object.entries(fields ?? {})) {
          const record = map.get(id);
          if (record) map.set(id, updateRecord(record, update));
        }
        for (const [id, update] of Object.entries(times ?? {})) {
          const record = map.get(id);
          if (record) map.set(id, { ...record, ...update });
        }
        next.removed?.forEach((id) => map.delete(id));
        return map;
      });
      return true;
    },
    [],
  );
  const refresh = useCallback(
    async function reconcile() {
      if (fetching.current) {
        again.current = true;
        return;
      }
      fetching.current = true;
      try {
        const next = await api<MonitorSnapshot>("/monitor", {
          signal: AbortSignal.timeout(20000),
        });
        if (!alive.current) return;
        install(next, true);
        failedRead.current = false;
        setError("");
        let latestPatch: MonitorPatch | undefined;
        for (const patch of buffer.current) {
          if (patch.revision > next.revision) {
            if (!install(patch, false)) {
              again.current = true;
              break;
            }
            latestPatch = patch;
          }
        }
        if (latestPatch && requestsChanged(current.current, latestPatch))
          again.current = true;
        buffer.current = [];
        if (!again.current) setRecovering(false);
      } catch (e) {
        failedRead.current = true;
        if (alive.current)
          setError(
            e instanceof ApiError && e.status === 404
              ? "当前后端缺少任务总览接口。请重启 Samaya 后端以加载新版，再重新核对；会话记录仍保存在 Codex 中。"
              : String(e),
          );
      } finally {
        fetching.current = false;
        if (again.current && alive.current) {
          again.current = false;
          queueMicrotask(() => void reconcile());
        }
      }
    },
    [install],
  );
  useEffect(() => {
    deferred.current = deferSnapshot;
    if (!deferSnapshot && snapshotPending.current) {
      snapshotPending.current = false;
      void refresh();
    }
  }, [deferSnapshot, refresh]);
  useEffect(() => {
    alive.current = true;
    let es: EventSource;
    let lastFrame = Date.now();
    let notificationFloor = Infinity;
    const touch = () => {
      lastFrame = Date.now();
    };
    const connect = () => {
      touch();
      notificationFloor = Infinity;
      es = new EventSource(
        "/api/events?scope=global&compact=true&recordFields=true",
      );
      es.onopen = () => {
        touch();
        setOnline(true);
        setDisconnected(false);
      };
      es.onerror = () => {
        setDisconnected(true);
        setOnline(false);
        setRecovering(true);
      };
      es.addEventListener("snapshot", (e) => {
        touch();
        const snapshot = JSON.parse((e as MessageEvent).data);
        notificationFloor = snapshot.cursor ?? current.current?.cursor ?? 0;
        window.dispatchEvent(new Event("samaya:async-questions"));
        setRecovering(true);
        if (deferred.current) snapshotPending.current = true;
        else void refresh();
      });
      es.addEventListener("monitor", (e) => {
        touch();
        const patch = JSON.parse((e as MessageEvent).data) as MonitorPatch;
        const currentSnapshot = current.current;
        if (
          currentSnapshot?.generation === patch.generation &&
          patch.revision <= currentSnapshot.revision
        )
          return;
        if (fetching.current || deferred.current) {
          buffer.current.push(patch);
          if (buffer.current.length > 64) buffer.current.shift();
          return;
        }
        if (!install(patch, false) || requestsChanged(current.current, patch))
          void refresh();
      });
      es.addEventListener("heartbeat", touch);
      es.addEventListener("cursor", touch);
      es.onmessage = (e) => {
        touch();
        const event = JSON.parse(e.data);
        const cursor = Number(e.lastEventId);
        if (
          cursor > notificationFloor &&
          (event.method === "turn/started" ||
            event.method === "turn/completed") &&
          event.params?.threadId &&
          event.params?.turn?.id
        ) {
          window.dispatchEvent(
            new CustomEvent<TurnActivity>("samaya:turn-activity", {
              detail: {
                threadId: event.params.threadId,
                turn: event.params.turn,
                cursor,
                generation: current.current?.generation,
                started: event.method === "turn/started",
              },
            }),
          );
        }
        if (
          event.method === "samaya/connection" &&
          Number(e.lastEventId) > notificationFloor
        )
          setNativeConnection(event.params?.connection);
        if (
          event.method === "thread/settings/updated" &&
          event.params?.threadId &&
          event.params?.mode &&
          Number(e.lastEventId) > notificationFloor
        )
          confirmPlanMode(event.params.threadId, event.params.mode, true);
        if (event.method === "samaya/operation" && event.params) {
          acceptOperationReceipt(event.params);
          if (
            event.params.action === "plan_execute" &&
            Number(e.lastEventId) > notificationFloor
          )
            window.dispatchEvent(
              new CustomEvent("samaya:plan-execution", {
                detail: event.params,
              }),
            );
        }
        if (
          event.params?.threadId &&
          (event.method === "samaya/asyncQuestionsChanged" ||
            (event.method === "samaya/operation" &&
              event.params.asyncQuestionItemId))
        )
          window.dispatchEvent(
            new CustomEvent("samaya:async-questions", {
              detail: event.params.threadId,
            }),
          );
        if (
          event.method === "turn/started" &&
          Number(e.lastEventId) > notificationFloor
        )
          window.dispatchEvent(
            new CustomEvent("samaya:turn-started", { detail: event.params }),
          );
        if (
          event.method === "turn/completed" &&
          event.params?.turn?.status === "completed" &&
          Number(e.lastEventId) > notificationFloor
        )
          window.dispatchEvent(
            new CustomEvent("samaya:turn-completed", { detail: event.params }),
          );
        // The monitor patch carries the resulting request keys and task changes.
        // A receipt or turn notification alone does not invalidate the snapshot.
      };
    };
    connect();
    const timer = setInterval(() => {
      if (Date.now() - lastFrame > 45000) {
        setRecovering(true);
        setDisconnected(true);
        setOnline(false);
        es.close();
        connect();
      } else if (failedRead.current && !fetching.current) {
        void refresh();
      }
    }, 5000);
    return () => {
      alive.current = false;
      es.close();
      clearInterval(timer);
    };
  }, [refresh, install]);
  return {
    data,
    records,
    online: online && !recovering,
    streamOnline: online,
    nativeConnection,
    disconnected,
    error,
    refresh,
  };
}
