import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { InputCatalog } from "./composer-model";

export function useInputCatalog(
  cwd: string,
  threadId: string | undefined,
  includeApps: boolean,
  enabled: boolean,
  refresh: number,
) {
  const scope = JSON.stringify([threadId, cwd]);
  const refreshSeen = useRef(0);
  const [result, setResult] = useState<{
    scope: string;
    data?: InputCatalog;
    loading: boolean;
    error: string;
  }>();
  useEffect(() => {
    if (!enabled || !cwd) return;
    const controller = new AbortController();
    let inFlight = false;
    const fetchCatalog = async (force = false) => {
      if (inFlight) return;
      inFlight = true;
      setResult((old) => ({
        scope,
        data: old?.scope === scope ? old.data : undefined,
        loading: true,
        error: "",
      }));
      try {
        const q = new URLSearchParams(threadId ? { threadId } : { cwd });
        q.set("includeApps", String(includeApps));
        if (force) q.set("refresh", "true");
        const data = await api<InputCatalog>(`/input-catalog?${q}`, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(includeApps ? 20000 : 8000),
          ]),
        });
        if (!controller.signal.aborted) {
          if (data.cwd !== cwd) throw new Error("工作目录已变化");
          setResult({ scope, data, loading: false, error: "" });
        }
      } catch {
        if (!controller.signal.aborted)
          setResult((old) => ({
            scope,
            data: old?.scope === scope ? old.data : undefined,
            loading: false,
            error: includeApps
              ? "应用目录暂不可用，可通过「刷新目录」重试。"
              : "技能和提示词目录暂不可用，可通过「刷新目录」重试。",
          }));
      } finally {
        inFlight = false;
      }
    };
    const force = refreshSeen.current !== refresh;
    refreshSeen.current = refresh;
    void fetchCatalog(force);
    const reload = () => void fetchCatalog();
    window.addEventListener("focus", reload);
    const timer = setInterval(reload, 30000);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", reload);
    };
  }, [scope, cwd, threadId, includeApps, enabled, refresh]);
  return result?.scope === scope
    ? result
    : { data: undefined, loading: enabled && !!cwd, error: "" };
}
