import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { windowHistory } from "./window-history";
import { useStatusEntries } from "./inline-status-store";
import { InlineStatus } from "./InlineStatus";
import { api } from "./api";
import { ItemView } from "./components";
import { OutgoingMessages } from "./OutgoingMessages";
import { reconcileInputs, useInputDeliveries } from "./input-delivery";
import { CommandOutputReader, createCommandOutputs } from "./command-output";
import { WorkProcess } from "./WorkProcess";
import { ConversationTime } from "./ConversationTime";
import {
  currentCompaction,
  historyItem,
  mergeHistoryItems,
  isProcessItem,
  lastNativeTime,
  nativeTime,
  reconcileConversationItems,
  workSegments,
  userMessageTime,
} from "./work-history";
import type { WorkState } from "./work-history";
import "./execution-display.css";
import { preserveReadingPosition } from "./reading-position";
import { HistoryPagination } from "./HistoryPagination";
import type { HistoryPage } from "./HistoryPagination";
import type { Item, ItemEntry, Receipt, Turn, TurnActivity } from "./types";
import type { PendingOperation } from "./api";

type Live = {
  text: string;
  kind: "agentMessage" | "plan" | "commandExecution" | "mcpToolCall";
};
type Summary = {
  diff: string | null;
  notice?: string | null;
  observedAt?: number | null;
};
import { historyCache, itemCache } from "./prompt-history";
function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.set(key, value);
  if (cache.size > 24) cache.delete(cache.keys().next().value!);
}
export function ExecutionHistory({
  tid,
  turnId,
  turnStatus,
  turnStartedAt,
  generation,
  working,
  workState,
  tab,
}: {
  tid: string;
  turnId?: string;
  turnStatus?: string;
  turnStartedAt?: number | null;
  generation?: string;
  working: boolean;
  workState?: WorkState;
  tab: string;
}) {
  const [outputs] = useState(createCommandOutputs);
  useEffect(() => outputs.clear, [outputs]);
  const [turns, setTurns] = useState<Turn[]>(() => {
      const cached = historyCache.get(tid)?.turns || [];
      return turnId
        ? [
            {
              ...(cached.find((t) => t.id === turnId) || {
                id: turnId,
                items: [],
              }),
              status: turnStatus || "inProgress",
            },
            ...cached.filter((t) => t.id !== turnId),
          ]
        : cached;
    }),
    [cursor, setCursor] = useState<string | null>(
      () => historyCache.get(tid)?.cursor || null,
    ),
    [visible, setVisible] = useState(1),
    [paging, setPaging] = useState<Record<string, HistoryPage>>({}),
    [error, setError] = useState(""),
    [historyNotice, setHistoryNotice] = useState(""),
    [turnsReady, setTurnsReady] = useState(historyCache.has(tid)),
    [retrySource, setRetrySource] = useState("latest");
  const [timeline, setTimeline] = useState<Record<string, number | undefined>>(
    {},
  );
  const [activity, setActivity] = useState<
    | (TurnActivity & {
        priorTurnId?: string;
        priorHistoryId?: string;
      })
    | null
  >(null);
  const latestHistoryId = turns[0]?.id;
  const live =
    activity &&
    activity.generation === generation &&
    (turnId === activity.priorTurnId || turnId === activity.turn.id) &&
    (latestHistoryId === activity.priorHistoryId ||
      latestHistoryId === activity.turn.id)
      ? activity.turn
      : undefined;
  const liveTurn = live && turns.find((turn) => turn.id === live.id);
  const liveStatus =
    live &&
    (live.status === "inProgress"
      ? ([turnId === live.id ? turnStatus : undefined, liveTurn?.status].find(
          (status) => status && status !== "inProgress",
        ) ?? live.status)
      : live.status);
  const reportTimeline = useCallback((id: string, at: number | undefined) => {
    setTimeline((old) => (old[id] === at ? old : { ...old, [id]: at }));
  }, []);
  const version = useRef(0),
    region = useRef<HTMLElement>(null),
    alive = useRef(true),
    hasTurnsPage = useRef(historyCache.has(tid)),
    turnCursor = useRef(historyCache.get(tid)?.cursor || null),
    revealed = useRef(1),
    turnsFailure = useRef(""),
    requests = useRef(new Set<AbortController>());
  useEffect(() => {
    if (turnsReady && turns.length)
      remember(historyCache, tid, { turns, cursor, visible });
  }, [tid, turns, cursor, visible, turnsReady]);
  useEffect(() => {
    alive.current = true;
    const pending = requests.current;
    return () => {
      alive.current = false;
      for (const controller of pending) controller.abort();
    };
  }, []);
  const refreshTurns = useCallback(async () => {
    if (!alive.current) return;
    const request = ++version.current;
    const controller = new AbortController();
    requests.current.add(controller);
    try {
      const r = await api<{
        data: Turn[];
        nextCursor: string | null;
        historyAvailable?: boolean;
        historyNotice?: string;
      }>(`/threads/${encodeURIComponent(tid)}/turns?limit=1`, {
        signal: controller.signal,
      });
      if (!alive.current || request !== version.current) return;
      if (r.historyAvailable === false) {
        setHistoryNotice(
          r.historyNotice ||
            "历史暂时不可用，将自动重试；会话及已有消息已保留。",
        );
        setError("");
        setTurnsReady(true);
        return;
      }
      setHistoryNotice("");
      setTurns((old) => [
        ...r.data,
        ...old.filter((t) => !r.data.some((n) => n.id === t.id)),
      ]);
      if (!hasTurnsPage.current) {
        turnCursor.current = r.nextCursor;
        setCursor(r.nextCursor);
      }
      hasTurnsPage.current = true;
      setTurnsReady(true);
      if (!turnsFailure.current) setError("");
    } catch (e) {
      if (alive.current && request === version.current) {
        setError(String(e));
        setRetrySource("latest");
      }
    } finally {
      requests.current.delete(controller);
    }
  }, [tid]);
  useEffect(() => {
    const listener = (event: Event) => {
      const next = (event as CustomEvent<TurnActivity>).detail;
      if (
        next.threadId !== tid ||
        (next.generation && generation && next.generation !== generation)
      )
        return;
      setActivity((previous) => {
        const current = previous?.generation === generation ? previous : null;
        if (current && next.cursor <= current.cursor) return current;
        if (!next.started && (current?.turn.id ?? turnId) !== next.turn.id)
          return current;
        if (next.started && current?.turn.id === next.turn.id) return current;
        const sameTurn = current?.turn.id === next.turn.id;
        return {
          ...next,
          generation,
          priorTurnId: sameTurn ? current.priorTurnId : turnId,
          priorHistoryId: sameTurn ? current.priorHistoryId : latestHistoryId,
        };
      });
    };
    window.addEventListener("samaya:turn-activity", listener);
    return () => window.removeEventListener("samaya:turn-activity", listener);
  }, [tid, generation, turnId, latestHistoryId]);
  useEffect(() => {
    const listener = (event: Event) => {
      const { entry, receipt } = (
        event as CustomEvent<{
          entry: PendingOperation;
          receipt: Receipt;
        }>
      ).detail;
      if (
        entry.threadId !== tid ||
        (entry.action !== "send" && entry.action !== "steer") ||
        receipt.state !== "succeeded"
      )
        return;
      const started = receipt.result?.turn as { id?: string } | undefined;
      const target = started?.id ?? receipt.result?.turnId;
      if (typeof target === "string" && target !== (live?.id ?? turnId))
        void refreshTurns();
    };
    window.addEventListener("samaya:receipt-resolved", listener);
    return () =>
      window.removeEventListener("samaya:receipt-resolved", listener);
  }, [tid, turnId, live?.id, refreshTurns]);
  useEffect(() => {
    queueMicrotask(() => void refreshTurns());
  }, [refreshTurns, turnId, turnStatus, live?.id, liveStatus, generation]);
  useEffect(() => {
    if (!historyNotice) return;
    const timer = setInterval(() => void refreshTurns(), 15000);
    return () => clearInterval(timer);
  }, [historyNotice, refreshTurns]);
  const older = useCallback(async () => {
    if (!alive.current || turnsFailure.current) return 0;
    if (visible < turns.length) {
      if (visible !== revealed.current) return 0;
      revealed.current++;
      preserveReadingPosition(region.current);
      setVisible((n) => n + 1);
      setError("");
      return 1;
    }
    if (!cursor || cursor !== turnCursor.current) return 0;
    const controller = new AbortController();
    requests.current.add(controller);
    try {
      // Admit one older turn at a time so its remaining items are read before crossing another boundary.
      const r = await api<{ data: Turn[]; nextCursor: string | null }>(
        `/threads/${encodeURIComponent(tid)}/turns?limit=1&cursor=${encodeURIComponent(cursor)}`,
        { signal: controller.signal },
      );
      if (!alive.current) return 0;
      if (r.nextCursor === cursor) throw new Error("历史游标未前进，请重试。");
      preserveReadingPosition(region.current);
      setTurns((old) => [
        ...old,
        ...r.data.filter((t) => !old.some((o) => o.id === t.id)),
      ]);
      setCursor(r.nextCursor);
      turnCursor.current = r.nextCursor;
      revealed.current++;
      setVisible((n) => n + 1);
      setError("");
      // Budget includes the admitted turn's initial item request.
      return 2;
    } catch (e) {
      if (alive.current) {
        turnsFailure.current = String(e);
        setError(String(e));
        setRetrySource("older");
      }
      return 0;
    } finally {
      requests.current.delete(controller);
    }
  }, [tid, cursor, turns, visible]);
  const reportPage = useCallback((id: string, page: HistoryPage | null) => {
    setPaging((old) => {
      const next = { ...old };
      if (page) next[id] = page;
      else delete next[id];
      return next;
    });
  }, []);
  const displayedTurns =
    live && liveStatus
      ? [
          {
            ...liveTurn,
            id: live.id,
            status: liveStatus,
            items: liveTurn?.items ?? [],
          },
          ...turns.filter((turn) => turn.id !== live.id),
        ]
      : turnId &&
          turnStatus === "inProgress" &&
          !turns.some((turn) => turn.id === turnId)
        ? [{ id: turnId, status: turnStatus, items: [] }, ...turns]
        : turns;
  return (
    <section
      className="history-view"
      data-conversation={tab === "work"}
      ref={region}
      aria-label={tab === "work" ? "连续执行记录" : "改动与结果"}
    >
      {tab === "result" && (
        <p className="result-notice">
          仅显示可恢复的轮次文件变更与回复。没有结构化测试结果，不推断验证通过；不代表整个目录的改动归属。
        </p>
      )}
      <HistoryPagination
        tid={tid}
        region={region}
        pages={[
          ...(!turnsReady ? [undefined] : []),
          ...displayedTurns.slice(0, visible).map((t) => paging[t.id]),
        ]}
        hasEarlierTurns={!!cursor || visible < turns.length}
        loadEarlierTurns={older}
        error={error}
        retryTurns={async () => {
          turnsFailure.current = "";
          await (retrySource === "older" ? older() : refreshTurns());
        }}
      />
      {tab === "work" && <InlineStatus tid={tid} turnId={null} />}
      <CommandOutputReader value={outputs.read}>
        {[...displayedTurns.slice(0, visible)]
          .reverse()
          .map((t, index, ordered) => (
            <Fragment key={t.id}>
              <TurnHistory
                tid={tid}
                turn={t}
                generation={generation}
                tab={tab}
                latest={t.id === displayedTurns[0]?.id}
                onPaging={reportPage}
                working={
                  t.id === turnId
                    ? working
                    : t.id === live?.id &&
                      liveStatus === "inProgress" &&
                      workState === "running"
                }
                workState={workState ?? (working ? "running" : "stale")}
                previousAtMs={
                  index
                    ? (timeline[ordered[index - 1].id] ??
                      lastNativeTime(ordered[index - 1], []))
                    : undefined
                }
                onTimeline={reportTimeline}
                startedAt={t.id === turnId ? turnStartedAt : undefined}
              />
            </Fragment>
          ))}
      </CommandOutputReader>
      {tab === "work" && <OutgoingMessages tid={tid} />}
      {historyNotice && <p role="status">{historyNotice}</p>}
      {!turns.length && !error && !historyNotice && (
        <p>{turnId ? "加载执行记录…" : "尚无执行轮次"}</p>
      )}
    </section>
  );
}
function TurnHistory({
  tid,
  generation,
  turn,
  tab,
  latest,
  working,
  startedAt,
  onPaging,
  workState,
  previousAtMs,
  onTimeline,
}: {
  tid: string;
  turn: Turn;
  generation?: string;
  tab: string;
  latest: boolean;
  working: boolean;
  startedAt?: number | null;
  onPaging: (id: string, page: HistoryPage | null) => void;
  workState: WorkState;
  previousAtMs?: number;
  onTimeline: (id: string, at: number | undefined) => void;
}) {
  const cacheKey = `${tid}:${turn.id}`;
  const [items, setItems] = useState<Item[]>(
      () => itemCache.get(cacheKey)?.items || [],
    ),
    [cursor, setCursor] = useState<string | null>(
      () => itemCache.get(cacheKey)?.cursor || null,
    ),
    [error, setError] = useState(""),
    [loaded, setLoaded] = useState(() => itemCache.has(cacheKey)),
    [live, setLive] = useState<Record<string, Live>>({}),
    [summary, setSummary] = useState<Summary | null>(null);
  const region = useRef<HTMLElement>(null),
    version = useRef(0),
    alive = useRef(true),
    hasLoaded = useRef(itemCache.has(cacheKey)),
    completed = useRef(new Map<string, Item>()),
    pageCursor = useRef(itemCache.get(cacheKey)?.cursor || null),
    pagingFailure = useRef(""),
    olderRequest = useRef<Promise<number> | null>(null),
    chunks = useRef<Record<string, Live>>({}),
    lastEvent = useRef(0),
    requests = useRef(new Set<AbortController>());
  useEffect(() => {
    alive.current = true;
    const pending = requests.current;
    return () => {
      alive.current = false;
      for (const controller of pending) controller.abort();
    };
  }, []);
  useEffect(() => {
    // Do not cache a partial window with a cursor that skips evicted messages.
    if (items.length > 300) itemCache.delete(cacheKey);
    else if (loaded) remember(itemCache, cacheKey, { items, cursor });
  }, [cacheKey, loaded, items, cursor]);
  const base = `/threads/${encodeURIComponent(tid)}/turns/${encodeURIComponent(turn.id)}`;
  const load = useCallback(
    async (more?: string) => {
      if (!alive.current) return 0;
      if (more && more !== pageCursor.current) return 0;
      const request = more ? version.current : ++version.current;
      const controller = new AbortController();
      requests.current.add(controller);
      try {
        const r = await api<{
          data: ItemEntry[];
          nextCursor: string | null;
        }>(
          base +
            "/items?limit=100&deferOutput=true" +
            (more ? "&cursor=" + encodeURIComponent(more) : ""),
          { signal: controller.signal },
        );
        if (!alive.current || (!more && request !== version.current)) return 0;
        if (more && r.nextCursor === more)
          throw new Error("历史游标未前进，请重试。");
        const page = r.data
          .map((x) => historyItem(x, completed.current.get(x.item.id)))
          .reverse();
        if (more) preserveReadingPosition(region.current);
        // The turn replay may have already supplied items before page one.
        // Anchor an overlapping page in place, not ahead of its own prefix.
        const first = !hasLoaded.current;
        setItems((old) => {
          const ids =
            first && old.length ? new Set(old.map((row) => row.id)) : null;
          const prepend =
            !!more || (first && !page.some((row) => ids?.has(row.id)));
          return mergeHistoryItems(old, page, prepend);
        });
        if (turn.status !== "inProgress") {
          // Reconcile observed fragments with the final native items.
          let changed = false;
          for (const item of page) {
            if (chunks.current[item.id]) {
              delete chunks.current[item.id];
              changed = true;
            }
          }
          if (changed) setLive({ ...chunks.current });
        }
        if (more || !hasLoaded.current) {
          pageCursor.current = r.nextCursor;
          setCursor(r.nextCursor);
        }
        hasLoaded.current = true;
        setLoaded(true);
        if (more || !pagingFailure.current) setError("");
        return 1;
      } catch (e) {
        if (alive.current && (more || request === version.current)) {
          pagingFailure.current = String(e);
          setError(String(e));
        }
        return 0;
      } finally {
        requests.current.delete(controller);
      }
    },
    [base, turn.status],
  );
  useEffect(() => {
    onPaging(turn.id, {
      turnId: turn.id,
      ready: loaded || !!error,
      cursor,
      error,
      load: () => {
        if (pagingFailure.current) return Promise.resolve(0);
        if (olderRequest.current) return olderRequest.current;
        const request = load(loaded ? cursor || undefined : undefined);
        olderRequest.current = request;
        void request.finally(() => {
          olderRequest.current = null;
        });
        return request;
      },
      retry: () => {
        pagingFailure.current = "";
        return load(loaded ? cursor || undefined : undefined);
      },
    });
    return () => onPaging(turn.id, null);
  }, [onPaging, turn.id, loaded, cursor, error, load]);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    queueMicrotask(async () => {
      if (!active) return;
      const loaded = await load();
      if (!active || !loaded || turn.status === "inProgress") return;
      // The terminal event can precede the last item in native history.
      // If we missed item/completed, reconcile the surviving draft once.
      const hasDraft = () =>
        Object.values(chunks.current).some(
          ({ kind }) => kind === "plan" || kind === "agentMessage",
        );
      if (hasDraft())
        timer = setTimeout(() => {
          if (hasDraft()) void load();
        }, 500);
    });
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [load, turn.status, generation]);
  useEffect(() => {
    if (tab !== "result") return;
    let current = true;
    void api<Summary>(base + "/summary")
      .then((r) => {
        if (current) setSummary(r);
      })
      .catch((e) => {
        if (current)
          setSummary({
            diff: null,
            notice: `汇总差异不可用：${String(e)}；请核对文件事件。`,
          });
      });
    return () => {
      current = false;
    };
  }, [base, tab, turn.status]);
  useEffect(() => {
    if (turn.status !== "inProgress") return;
    const after = lastEvent.current ? `&after=${lastEvent.current}` : "";
    const es = new EventSource(
      `/api/events?scope=thread&threadId=${encodeURIComponent(tid)}&turnId=${encodeURIComponent(turn.id)}&replayTurn=true${after}`,
    );
    let summaryVersion = 0;
    const reloadSummary = async () => {
      const request = ++summaryVersion;
      try {
        const next = await api<Summary>(base + "/summary");
        if (alive.current && request === summaryVersion) setSummary(next);
      } catch {
        if (alive.current && request === summaryVersion)
          setSummary({
            diff: null,
            notice: "汇总差异核对失败；请查看原生文件事件。",
          });
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let initialSnapshot = true;
    // An opening stream replays the current turn up to snapshot.cursor.
    // Collapse historical updates by item before rendering any of them.
    let replayThrough = 0;
    const replay = new Map<string, Item>();
    const renderFragments = () => {
      if (!replayThrough) setLive({ ...chunks.current });
    };
    const commitItems = (updates: Map<string, Item>, historical = false) =>
      setItems((old) => {
        const remaining = new Map(updates);
        const merged = old.map((item) => {
          const update = remaining.get(item.id);
          if (!update) return item;
          remaining.delete(item.id);
          return {
            ...update,
            samayaTiming: { ...item.samayaTiming, ...update.samayaTiming },
          };
        });
        // Replay spans the entire turn. Insert any earlier items before
        // the first shared id, even when the newest page arrived first.
        if (historical && remaining.size && remaining.size < updates.size) {
          const before = new Map<string, Item[]>();
          let gap: Item[] = [];
          for (const row of updates.values()) {
            if (remaining.has(row.id)) gap.push(row);
            else if (gap.length) {
              before.set(row.id, gap);
              gap = [];
            }
          }
          return merged
            .flatMap((row) => [...(before.get(row.id) ?? []), row])
            .concat(gap);
        }
        return [...merged, ...remaining.values()];
      });
    const upsert = (item: Item) => {
      if (replayThrough) replay.set(item.id, item);
      else commitItems(new Map([[item.id, item]]));
    };
    const finishReplay = () => {
      if (!replayThrough) return;
      replayThrough = 0;
      if (replay.size) commitItems(new Map(replay), true);
      replay.clear();
      renderFragments();
    };
    es.addEventListener("cursor", (event) => {
      if (Number((event as MessageEvent).lastEventId) >= replayThrough)
        finishReplay();
    });
    es.addEventListener("snapshot", (event) => {
      const snapshot = JSON.parse((event as MessageEvent).data);
      const expired = snapshot.reason === "cursor-expired";
      finishReplay();
      if (!expired && snapshot.cursor > lastEvent.current) {
        replayThrough = snapshot.cursor;
        // The server emits a cursor after each page. A slow replay may
        // span many pages. On an empty stream the first new sequence is
        // already beyond this boundary and flushes immediately below.
      }
      // The initial history request is already running alongside the stream.
      if (!initialSnapshot || expired) {
        void load();
        if (tab === "result") void reloadSummary();
      }
      initialSnapshot = false;
    });
    es.onmessage = (e) => {
      const seq = Number(e.lastEventId || 0);
      if (seq && seq <= lastEvent.current) return;
      if (replayThrough && (!seq || seq > replayThrough)) finishReplay();
      if (seq) lastEvent.current = seq;
      const event = JSON.parse(e.data),
        p = event.params || {};
      if (p.threadId !== tid || (p.turnId || p.turn?.id) !== turn.id) return;
      if (
        [
          "item/agentMessage/delta",
          "item/plan/delta",
          "item/commandExecution/outputDelta",
        ].includes(event.method)
      ) {
        if (completed.current.has(p.itemId)) return;
        chunks.current[p.itemId] = {
          text: (
            (chunks.current[p.itemId]?.text || "") + (p.delta || "")
          ).slice(-100000),
          kind:
            event.method === "item/plan/delta"
              ? "plan"
              : event.method === "item/agentMessage/delta"
                ? "agentMessage"
                : "commandExecution",
        };
        if (!timer)
          timer = setTimeout(() => {
            renderFragments();
            timer = undefined;
          }, 250);
      } else if (event.method === "item/mcpToolCall/progress") {
        chunks.current[p.itemId] = {
          text: String(p.message || "").slice(-6000),
          kind: "mcpToolCall",
        };
        renderFragments();
      } else if (event.method === "item/started") {
        if (!completed.current.has(p.item.id))
          upsert(
            historyItem({
              item:
                p.item.type === "contextCompaction"
                  ? { ...p.item, status: "inProgress" }
                  : p.item,
              startedAtMs: p.startedAtMs,
            }),
          );
      } else if (event.method === "item/completed") {
        // Replace the same native item, rather than adding a second streamed message.
        const item = historyItem({
          item:
            p.item.type === "contextCompaction"
              ? { ...p.item, status: p.item.status || "completed" }
              : p.item,
          startedAtMs: p.startedAtMs,
          completedAtMs: p.completedAtMs,
        });
        completed.current.set(p.item.id, item);
        upsert(item);
        delete chunks.current[p.item.id];
        renderFragments();
      } else if (event.method === "thread/compacted") {
        const previous = Array.from(replay.values()).at(-1);
        if (
          previous?.type === "contextCompaction" &&
          (!p.itemId || previous.id === p.itemId)
        ) {
          replay.set(previous.id, { ...previous, status: "completed" });
          return;
        }
        setItems((old) => {
          const id = currentCompaction(old);
          return id && (!p.itemId || p.itemId === id)
            ? old.map((row) =>
                row.id === id ? { ...row, status: "completed" } : row,
              )
            : old;
        });
      } else if (event.method === "samaya/turnSummaryChanged") {
        if (tab === "result") void reloadSummary();
      } else if (event.method === "turn/completed") {
        void load();
      }
    };
    // Reconcile after a silent stream, not every five seconds during normal work.
    let lastActivity = Date.now();
    const active = () => {
      lastActivity = Date.now();
    };
    es.addEventListener("message", active);
    const reconcile = setInterval(() => {
      if (
        !document.hidden &&
        es.readyState === EventSource.OPEN &&
        Date.now() - lastActivity >= 45000 &&
        !requests.current.size
      ) {
        active();
        void load();
      }
    }, 15000);
    return () => {
      es.removeEventListener("message", active);
      es.close();
      summaryVersion++;
      if (timer) {
        clearTimeout(timer);
        renderFragments();
      }
      clearInterval(reconcile);
    };
  }, [tid, turn.id, turn.status, load, base, tab, generation]);
  const conversationItems = useMemo(
    () => reconcileConversationItems(items),
    [items],
  );
  const merged = [
    ...conversationItems,
    ...Object.entries(live)
      .filter(([id]) => !items.some((i) => i.id === id))
      .map(([id, v]) => ({ id, type: v.kind, status: "inProgress" }) as Item),
  ];
  useEffect(() => {
    onTimeline(turn.id, lastNativeTime(turn, items));
  }, [onTimeline, turn, items]);
  const deliveries = useInputDeliveries(tid);
  useLayoutEffect(() => {
    if (deliveries.length && tab === "work")
      reconcileInputs(tid, conversationItems);
  }, [deliveries, tid, conversationItems, tab]);
  // If a successful receipt overtook a missed userMessage event, read the
  // affected turn once. A normal native echo cancels this before it fires.
  const unconfirmed = deliveries.find(
    (row) => row.state === "succeeded" && row.turnId === turn.id,
  )?.operationId;
  useEffect(() => {
    if (!unconfirmed || tab !== "work") return;
    const timer = setTimeout(() => {
      if (!requests.current.size) void load();
    }, 2000);
    return () => clearTimeout(timer);
  }, [unconfirmed, tab, load]);
  const requirement = latest
    ? [...conversationItems].reverse().find((i) => i.type === "userMessage")
    : undefined;
  const files = items.flatMap(
    (i) => i.changes?.map((c) => ({ path: c.path, id: i.id })) || [],
  );
  const authorIds = new Set<string>();
  let needsAuthor = true;
  for (const item of merged) {
    if (item.type === "userMessage") needsAuthor = true;
    else if (
      item.type === "agentMessage" &&
      item.phase !== "commentary" &&
      needsAuthor
    ) {
      authorIds.add(item.id);
      needsAuthor = false;
    }
  }
  // One copy target per answer, bounded by user messages and this native turn.
  const answerCopies = new Map<string, string>();
  let answer: Item[] = [];
  const finishAnswer = () => {
    const last = answer.at(-1);
    if (last)
      answerCopies.set(
        last.id,
        answer
          .map((item) => {
            const fragment = live[item.id];
            return fragment?.kind === "agentMessage"
              ? fragment.text
              : item.text || "";
          })
          .join("\n\n"),
      );
    answer = [];
  };
  for (const item of merged) {
    if (item.type === "userMessage") finishAnswer();
    else if (item.type === "agentMessage" && item.phase !== "commentary")
      answer.push(item);
  }
  // The last exchange can contain multiple partial and final answer items.
  // Keep both ends mounted even when the middle has been windowed out.
  const replyStart = latest ? answer[0] : undefined;
  const replyEnd = latest ? answer.at(-1) : undefined;
  const isReplyEdge = (item: Item) => item === replyStart || item === replyEnd;
  finishAnswer();
  const statusEntries = useStatusEntries(tid);
  const statusAnchors = new Set(
    statusEntries.filter((e) => e.turnId === turn.id).map((e) => e.itemId),
  );
  const renderItem = (item: Item) => {
    const fragment = live[item.id];
    const observed =
      fragment && fragment.kind !== "mcpToolCall"
        ? {
            ...item,
            type: fragment.kind,
            status: "inProgress",
            text:
              fragment.kind === "agentMessage" || fragment.kind === "plan"
                ? fragment.text
                : item.text,
            aggregatedOutput:
              fragment.kind === "commandExecution"
                ? fragment.text
                : item.aggregatedOutput,
          }
        : item;
    const unfinishedAtEnd =
      turn.status !== "inProgress" &&
      observed.status === "inProgress" &&
      isProcessItem(observed) &&
      observed.type !== "agentMessage";
    const displayed = unfinishedAtEnd
      ? { ...observed, status: "unknown" }
      : observed;
    return (
      <div
        key={item.id}
        id={`activity-${turn.id}-${item.id}`}
        hidden={
          tab === "result" &&
          !["fileChange", "agentMessage", "plan"].includes(item.type)
        }
        data-item-id={item.id}
        data-reply-start={item === replyStart || undefined}
        data-reply-end={item === replyEnd || undefined}
      >
        {fragment?.kind === "agentMessage" && (
          <details className="stream-notice">
            <summary>正在接收输出</summary>
            <small>
              当前连接的流式片段，最多保留 100,000
              字符；与历史衔接未确认，完成后以完整记录替换。
            </small>
          </details>
        )}
        {unfinishedAtEnd && (
          <small className="work-history-notice">
            本轮已结束；此调用最后记录为运行中，最终状态未提供。
          </small>
        )}
        <ItemView
          item={displayed}
          turnId={tab === "work" ? turn.id : undefined}
          threadId={tid}
          showAgentAuthor={authorIds.has(item.id)}
          agentCopyText={answerCopies.get(item.id)}
          progress={
            fragment?.kind === "mcpToolCall" ? fragment.text : undefined
          }
        />
      </div>
    );
  };
  const segments = workSegments(merged);
  let previousTime = previousAtMs;
  let userIndex = 0;
  const conversation = segments.map((segment, index) => {
    const userTime = segment.user
      ? userMessageTime(
          segment.user,
          userIndex === 0,
          loaded && !cursor,
          startedAt ?? turn.startedAt,
        )
      : undefined;
    if (segment.user) userIndex++;
    const previous = previousTime;
    if (userTime !== undefined)
      previousTime = Math.max(previousTime ?? 0, userTime);
    for (const item of [
      ...(segment.user ? [segment.user] : []),
      ...segment.items,
    ]) {
      const at =
        nativeTime(item.samayaTiming?.completedAtMs) ??
        nativeTime(item.samayaTiming?.startedAtMs);
      if (at !== undefined) previousTime = Math.max(previousTime ?? 0, at);
    }
    const process = segment.items.filter(isProcessItem);
    const active =
      latest && index === segments.length - 1 && turn.status === "inProgress";
    const durationAvailable =
      nativeTime(startedAt ?? turn.startedAt) !== undefined &&
      nativeTime(turn.completedAt) !== undefined;
    return (
      <div className="conversation-exchange" key={segment.key}>
        {segment.user && (
          <>
            <ConversationTime at={userTime} previous={previous} />
            {renderItem(segment.user)}
          </>
        )}
        {(process.length > 0 ||
          (active && (!deliveries.length || segment.user)) ||
          (index === segments.length - 1 && durationAvailable)) && (
          <WorkProcess
            tid={tid}
            turn={{ ...turn, startedAt: startedAt ?? turn.startedAt }}
            scope={`${tid}:${turn.id}:${segment.key}`}
            items={process}
            compacting={active ? currentCompaction(merged) : undefined}
            renderItem={renderItem}
            active={active}
            state={
              working
                ? workState
                : workState === "running"
                  ? "stale"
                  : workState
            }
            hasFinal={segment.items.some(
              (item) => item.phase === "final_answer",
            )}
          />
        )}
        {windowHistory(
          segment.items.filter((item) => !isProcessItem(item)),
          (item) => item.id,
          renderItem,
          (item) => isReplyEdge(item) || !!item.questions?.length,
        )}
        {[...(segment.user ? [segment.user] : []), ...segment.items]
          .filter((item) => statusAnchors.has(item.id))
          .map((item) => (
            <InlineStatus
              key={item.id}
              tid={tid}
              turnId={turn.id}
              itemId={item.id}
            />
          ))}
      </div>
    );
  });
  return (
    <section ref={region} className="turn-history" data-turn-id={turn.id}>
      <div className={tab === "work" ? "turn-divider sr-only" : "turn-divider"}>
        本轮 ·{" "}
        {(
          {
            completed: "已结束",
            inProgress: "执行中",
            interrupted: "已中断",
            failed: "失败",
          } as Record<string, string>
        )[turn.status] || turn.status}
        <span className="sr-only">轮次 {turn.id}</span>
      </div>
      {tab === "work" && turn.error?.message && (
        <p role="alert" className="work-turn-error">
          {turn.error.message}
        </p>
      )}
      {tab === "work" &&
        latest &&
        loaded &&
        !requirement &&
        !cursor &&
        !merged.some((item) => item.source === "userShell") && (
          <small>当前记录未包含用户要求。</small>
        )}
      {tab === "work" &&
        loaded &&
        !cursor &&
        turn.status === "completed" &&
        merged.some(isProcessItem) &&
        !merged.some(
          (item) =>
            (item.type === "agentMessage" && !isProcessItem(item)) ||
            item.type === "plan",
        ) && (
          <p className="work-history-notice">
            本轮已结束，记录未提供答复正文；可展开工作过程核对。
          </p>
        )}
      {!loaded && !error && (
        <p className="history-local-loading">正在载入对话…</p>
      )}
      {tab === "result" && (
        <>
          <nav className="file-index" aria-label="本轮变更文件">
            {files.length ? (
              files.map((f, i) => (
                <button
                  key={f.path + i}
                  onClick={() =>
                    document
                      .getElementById(`activity-${turn.id}-${f.id}`)
                      ?.scrollIntoView({ block: "start" })
                  }
                >
                  {f.path}
                </button>
              ))
            ) : (
              <p>已载入的记录未提供文件变更。</p>
            )}
          </nav>
          {summary?.diff ? (
            <details className="tool">
              <summary>本轮汇总差异 · 当前连接观察</summary>
              <pre>{summary.diff}</pre>
            </details>
          ) : (
            <p className="muted">
              {summary?.notice ||
                "当前连接未提供汇总差异；以下保留原生文件事件。"}
            </p>
          )}
        </>
      )}
      {tab === "work" && <InlineStatus tid={tid} turnId={turn.id} />}
      {tab === "work"
        ? windowHistory(
            segments,
            (segment) => segment.key,
            (_, index) => conversation[index],
            (segment) =>
              segment.items.some(
                (item) => isReplyEdge(item) || !!item.questions?.length,
              ),
          )
        : windowHistory(
            merged.filter((item) => item.type !== "reasoning"),
            (item) => item.id,
            renderItem,
          )}
    </section>
  );
}
