import { useEffect, useState } from "react";
import { api } from "./api";
import type { ModelSettings } from "./ModelSelector";
import type { Observation } from "./monitor";
import type { Pending } from "./types";

type ThreadBootstrap = {
  record: Observation;
  pendingRequests: Pending[];
  connection: string;
  generation: string;
};

export function useThreadBootstrap(tid: string) {
  const [opened, setOpened] = useState<{
    tid: string;
    summary?: ThreadBootstrap;
    modelSettings: Promise<ModelSettings>;
  }>();
  const [released, setReleased] = useState("");

  useEffect(() => {
    if (!tid) return;
    const request = new AbortController();
    const path = "/threads/" + encodeURIComponent(tid);
    const modelSettings = api<ModelSettings>(path + "/model-settings", {
      signal: request.signal,
    });
    const bootstrap = api<ThreadBootstrap>(path + "/bootstrap", {
      signal: request.signal,
    });
    const release = () => {
      if (!request.signal.aborted) setReleased(tid);
    };
    queueMicrotask(() => {
      if (!request.signal.aborted) setOpened({ tid, modelSettings });
    });
    void bootstrap.then((summary) => {
      if (!request.signal.aborted && summary.record?.thread.id === tid)
        setOpened({ tid, summary, modelSettings });
      else release();
    }, release);
    const deadline = window.setTimeout(release, 1800);
    void Promise.allSettled([bootstrap, modelSettings]).then(() => {
      clearTimeout(deadline);
      release();
    });
    return () => {
      request.abort();
      clearTimeout(deadline);
    };
  }, [tid]);

  return {
    ...(opened?.tid === tid ? opened : undefined),
    waitForThread: !!tid && released !== tid,
  };
}
