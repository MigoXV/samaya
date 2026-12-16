import { createContext } from "react";
import { api } from "./api";

// Paging and windowing can remount an open command while its read is still
// in flight. Share completed command logs only within the current reader.
export function createCommandOutputs() {
  const recent = new Map<string, Promise<string>>();
  let controller = new AbortController();
  function read(path: string) {
    const cached = recent.get(path);
    if (cached) return cached;
    const pending = api<{ aggregatedOutput: string }>(path, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]),
    }).then((result) => result.aggregatedOutput);
    recent.set(path, pending);
    if (recent.size > 8) recent.delete(recent.keys().next().value!);
    const forget = () => {
      if (recent.get(path) === pending) recent.delete(path);
    };
    void pending.then((text) => {
      if (text.length > 131072) forget();
    }, forget);
    return pending;
  }
  function clear() {
    recent.clear();
    controller.abort();
    controller = new AbortController();
  }
  return { read, clear };
}

export const CommandOutputReader = createContext<
  ReturnType<typeof createCommandOutputs>["read"] | null
>(null);
