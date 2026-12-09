import {
  needsStatusRefresh,
  rootId,
  waitingUnknown,
  type Observation,
} from "./monitor";
import type { Pending } from "./types";
/** Count confirmed executing conversations, deduplicating child agents by root. */
export function workspaceActivity(
  records: Map<string, Observation>,
  connected: boolean,
  requests: Pending[] = [],
) {
  const result = new Map<string, Set<string>>();
  const now = Date.now();
  for (const r of records.values()) {
    if (
      !r.thread.archived &&
      r.thread.status.type === "active" &&
      r.turn?.status === "inProgress" &&
      !needsStatusRefresh(r, connected, now) &&
      !waitingUnknown(r, []) &&
      !requests.some((request) => request.params.threadId === r.thread.id)
    ) {
      const root = rootId(r.thread.id, records);
      const cwd = records.get(root)?.thread.cwd || r.thread.cwd;
      const running = result.get(cwd) || new Set<string>();
      running.add(root);
      result.set(cwd, running);
    }
  }
  return result;
}
