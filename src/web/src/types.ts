import type { McpPresentation } from "./mcp-schema";
export type Item = {
  id: string;
  type: string;
  text?: string;
  questions?: import("./question-reply").NativeQuestion[];
  phase?: "commentary" | "partial_answer" | "final_answer" | null;
  samayaTiming?: { startedAtMs?: number | null; completedAtMs?: number | null };
  content?: { type: string; text?: string; url?: string; path?: string }[];
  command?: string;
  cwd?: string;
  status?: string;
  aggregatedOutput?: string | null;
  samayaOutputDeferred?: boolean;
  exitCode?: number;
  changes?: { path: string; kind: unknown; diff?: string }[];
  [key: string]: unknown;
};
export type ItemEntry = {
  item: Item;
  turnId?: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
};
export type Turn = {
  id: string;
  status: string;
  items: Item[];
  startedAt?: number | null;
  completedAt?: number | null;
  error?: { message: string };
};
export type TurnActivity = {
  threadId: string;
  turn: Pick<Turn, "id" | "status">;
  cursor: number;
  generation?: string;
  started: boolean;
};
export type Thread = {
  id: string;
  name?: string;
  preview: string;
  cwd: string;
  updatedAt: number;
  status: { type: string; activeFlags?: string[] };
  parentThreadId?: string;
  turns?: Turn[];
  canAcceptDirectInput?: boolean;
  historyAvailable?: boolean;
  historyNotice?: string;
  archived?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  recencyAt?: number | null;
};
export type Pending = {
  key: string;
  id: string | number;
  method: string;
  mcp?: McpPresentation;
  responseState?: "submitting" | "sent" | "uncertain";
  params: {
    threadId: string;
    turnId?: string | null;
    serverName?: string;
    message?: string;
    command?: string;
    cwd?: string;
    reason?: string;
    permissions?: Record<string, unknown>;
    availableDecisions?: (string | Record<string, unknown>)[] | null;
    networkApprovalContext?: Record<string, unknown> | null;
    grantRoot?: string | null;
    questions?: {
      id: string;
      header: string;
      question: string;
      options?: { label: string; description: string }[];
      isSecret?: boolean;
    }[];
  };
};
export type Snapshot = {
  thread: Thread;
  pendingRequests: Pending[];
  cursor: number;
  historyNotice?: string;
  subscriptionNotice?: string;
  toolProgress?: Record<string, string>;
};
export type Terminal = {
  itemId: string;
  processId: string;
  command: string;
  cwd?: string;
  osPid?: number;
};
export type Status = {
  connection: string;
  error?: string;
  cursor: number;
  roots: string[];
  socket: string;
  sdkVersion: string;
  runtime: { userAgent?: string };
};
export type Receipt = {
  operationId: string;
  state: "pending" | "succeeded" | "failed" | "uncertain";
  result?: Record<string, unknown> | null;
};
export type Preview = {
  digest: string;
  scope: { id: string; name: string; cwd: string; status: { type: string } }[];
};
