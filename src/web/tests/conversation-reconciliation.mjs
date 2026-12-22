import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const state = fixture();
  state.pendingRequests = [];
  const { thread, turn } = state.records.find((r) => r.thread.id === "demo-5");
  const startedAt = Math.floor(Date.now() / 1000) - 52;
  turn.startedAt = startedAt;
  const { broadcast } = await install(context, state);
  const prompt = "提交代码并推送";
  const reply = "推送因身份认证失败，尚未完成。";
  const messages = ["first", "second"].flatMap((clientId) => [
    {
      id: "user-" + clientId,
      type: "userMessage",
      clientId,
      content: [{ type: "text", text: prompt }],
    },
    {
      id: "reply-" + clientId,
      type: "agentMessage",
      phase: "final_answer",
      text: reply,
    },
  ]);
  const command = {
    id: "push",
    type: "commandExecution",
    command: "git push",
    status: "failed",
    exitCode: 1,
  };
  const history = messages.map((item, i) => ({
    item: { ...item, id: "item-" + (84 + i) },
  }));
  history.push({
    item: {
      id: "item-88",
      type: "agentMessage",
      phase: "partial_answer",
      text: "历史中保留的补充说明",
    },
  });
  let entries = [];
  await context.route("**/api/threads/demo-5/turns/turn-5/items*", (route) =>
    route.fulfill({ json: { data: entries.toReversed(), nextCursor: null } }),
  );

  const page = await context.newPage();
  const url = process.env.SAMAYA_UI_TEST_URL || "https://127.0.0.1:8765";
  await page.goto(url);
  await page.locator('.overview-task[data-task-id="demo-5"]').click();
  const reader = page.locator('[data-turn-id="turn-5"]');
  await expect(reader).toBeAttached();
  await expect(reader.locator(".history-local-loading")).toHaveCount(0);
  await page.waitForFunction(() =>
    window.__sources.some((source) => source.onmessage && source.ready),
  );
  await page.evaluate(
    ({ threadId, turnId, items, at }) => {
      items.forEach((item, index) => {
        window.__emit(
          "message",
          {
            method: "item/completed",
            params: { threadId, turnId, item, completedAtMs: at + index },
          },
          index + 1,
        );
      });
    },
    {
      threadId: thread.id,
      turnId: turn.id,
      items: [messages[0], command, ...messages.slice(1)],
      at: startedAt * 1000,
    },
  );
  await expect(reader.getByText(prompt, { exact: true })).toHaveCount(2);
  await expect(reader.getByText(reply, { exact: true })).toHaveCount(2);
  entries = history;
  turn.status = "completed";
  turn.completedAt = startedAt + 52;
  thread.status = { type: "idle" };
  await broadcast();
  await expect(reader.getByText("历史中保留的补充说明")).toBeVisible();
  await expect(reader).toContainText("已用时 52秒");
  await expect(reader.locator(".work-anomaly")).toHaveText("1 项工具异常");
  await expect(reader.getByText(prompt, { exact: true })).toHaveCount(2);
  await expect(reader.getByText(reply, { exact: true })).toHaveCount(2);
  await expect(reader.locator('[data-item-id="item-84"]')).toHaveCount(0);

  await page.reload();
  await expect(reader.getByText(prompt, { exact: true })).toHaveCount(2);
  await expect(reader.getByText(reply, { exact: true })).toHaveCount(2);
  console.log("Rebuilt history and live events display each exchange once");
} finally {
  await browser.close();
}
