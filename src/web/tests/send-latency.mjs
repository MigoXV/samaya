import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";

const browser = await chromium.launch({ args: ["--no-sandbox"] });
const base = process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8788";
const tid = "demo-6";
const text = "重复发送的同一条测试消息";
const width = Number(process.env.SAMAYA_SEND_TEST_WIDTH || 320);
const context = await browser.newContext({
  viewport: { width, height: 844 },
  ignoreHTTPSErrors: true,
});
const page = await context.newPage();
let releaseItems;
const itemsReady = new Promise((resolve) => {
  releaseItems = resolve;
});
const posts = [];
try {
  const state = fixture();
  const record = state.records.find((row) => row.thread.id === tid);
  state.pendingRequests = [];
  record.terminals = [];
  let latest = record.turn;
  const { broadcast } = await install(context, state);
  await context.route(`**/api/threads/${tid}/turns?*`, (route) =>
    route.fulfill({ json: { data: [latest], nextCursor: null } }),
  );
  await context.route("**/turns/send-live/items?*", async (route) => {
    await itemsReady;
    await route
      .fulfill({ json: { data: [], nextCursor: null } })
      .catch(() => {});
  });
  await context.route("**/api/operations", async (route) => {
    const op = route.request().postDataJSON();
    if (op.action !== "send") return route.fallback();
    await new Promise((resolve) => {
      posts.push({ op, reply: resolve });
    });
    await route
      .fulfill({
        status: 202,
        json: { operationId: op.operationId, state: "pending" },
      })
      .catch(() => {});
  });
  await context.route("**/api/operations/*", (route) => {
    const operationId = new URL(route.request().url()).pathname
      .split("/")
      .at(-1);
    return posts.some(({ op }) => op.operationId === operationId)
      ? route.fulfill({ json: { operationId, state: "pending", result: null } })
      : route.fallback();
  });

  let seq = 300;
  const emit = (method, params) =>
    page.evaluate(
      ({ method, params, seq }) =>
        window.__emit("message", { method, params }, seq),
      { method, params, seq: ++seq },
    );
  const receipt = (index, state, result) =>
    emit("samaya/operation", {
      operationId: posts[index].op.operationId,
      threadId: tid,
      action: "send",
      state,
      result,
    });
  const nativeMessage = (id) =>
    emit("item/started", {
      threadId: tid,
      turnId: latest.id,
      item: {
        id,
        clientId: id === "first-user" ? posts[0].op.operationId : undefined,
        type: "userMessage",
        content: [{ type: "text", text }],
      },
    });
  await page.goto(`${base}/?thread=${tid}`);
  const editor = page.getByRole("textbox", { name: "补充当前任务" });
  const send = page.locator(".composer-send[data-action=send]");
  const status = page.locator(".history-view .outgoing-message");
  const offset = () =>
    page
      .locator(".detail-scroll")
      .evaluate((el) =>
        Math.round(
          Array.from(el.querySelectorAll(".message.user"))
            .at(-1)
            .getBoundingClientRect().top - el.getBoundingClientRect().top,
        ),
      );
  const sendText = async (value = text) => {
    await editor.fill(value);
    await expect(send).toBeEnabled();
    await send.click();
  };

  await sendText();
  await expect.poll(() => posts.length).toBe(1);
  await expect(status).toContainText("发送中");
  await expect(status).toContainText(text);
  await expect(editor).toHaveText("");
  await expect(page.locator(".input-delivery")).toHaveCount(0);
  await expect.poll(offset).toBe(24);
  expect(
    await status.evaluate((el) => el.getBoundingClientRect().right),
  ).toBeLessThanOrEqual(width);
  posts[0].reply();
  await expect(status).toContainText("等待接收");
  await expect(editor).toHaveText("");

  // Keep the monitor projection and item history behind the native turn event.
  latest = { id: "send-live", status: "inProgress", items: [] };
  await emit("turn/started", { threadId: tid, turn: latest });
  await expect
    .poll(() => page.evaluate(() => window.__sources.length), { timeout: 1500 })
    .toBe(2);
  await nativeMessage("first-user");
  await expect(page.locator('[data-item-id="first-user"]')).toContainText(
    text,
    { timeout: 1500 },
  );
  expect(record.turn.id).not.toBe(latest.id);
  await receipt(0, "succeeded", { turn: latest });
  await expect(status).toHaveCount(0);
  await expect.poll(offset).toBe(24);
  record.turn = latest;
  record.thread.status = { type: "active" };
  await broadcast();
  releaseItems();

  await sendText();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1].op.body.text).toBe(posts[0].op.body.text);
  await receipt(1, "succeeded", {
    turnId: latest.id,
    userMessageId: "second-user",
  });
  await expect(status).toContainText(text);
  await expect(status.locator(".outgoing-progress")).toHaveCount(0);
  await expect(editor).toHaveText("");
  posts[1].reply();
  await nativeMessage("second-user");
  await expect(status).toHaveCount(0);
  await expect.poll(offset).toBe(24);
  await expect(
    page.locator(".message.user").filter({ hasText: text }),
  ).toHaveCount(2);

  const answer = (id, value) =>
    emit("item/completed", {
      threadId: tid,
      turnId: latest.id,
      item: { id, type: "agentMessage", text: value },
    });
  const space = () =>
    page.locator(".reply-space").evaluate((el) => el.offsetHeight);
  const before = await space();
  await answer("short-answer", "先返回一段简短答复。");
  await expect(page.getByText("先返回一段简短答复。")).toBeVisible();
  await expect.poll(space).toBeLessThan(before);
  await expect.poll(offset).toBe(24);
  await answer("long-answer", "接下来给出具体的步骤。\n\n".repeat(50));
  await expect.poll(space).toBe(0);
  await expect
    .poll(() =>
      page
        .locator(".detail-scroll")
        .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThan(2);
  await page.getByRole("button", { name: "回到回复开头" }).click();
  await sendText("稍后失败的内容");
  await expect.poll(() => posts.length).toBe(3);
  posts[2].reply();
  await expect(editor).toHaveText("");
  await editor.fill("后来编辑的草稿");
  await receipt(2, "failed", { message: "演示失败" });
  await expect(status.getByRole("alert")).toContainText("演示失败");
  await expect.poll(offset).toBe(24);
  await expect(status.getByRole("button", { name: "恢复编辑" })).toBeVisible();
  await expect(editor).toHaveText("后来编辑的草稿");
  await page.getByRole("button", { name: /暂存内容/ }).click();
  await expect(page.getByRole("region", { name: "暂存内容" })).toContainText(
    "稍后失败的内容",
  );
  await page.keyboard.press("Escape");

  await editor.fill("");
  await status.getByRole("button", { name: "恢复编辑" }).click();
  await expect(editor).toHaveText("稍后失败的内容");
  await expect(status).toHaveCount(0);
  expect(posts).toHaveLength(3);

  await sendText("重连后核对原编号");
  await expect.poll(() => posts.length).toBe(4);
  posts[3].reply();
  await expect(status).toContainText("等待接收");
  await page.reload();
  await expect(status).toContainText("重连后核对原编号");
  await expect.poll(offset).toBe(24);
  await receipt(3, "uncertain", null);
  await expect(status).toContainText("发送结果待核对");
  await expect(status.locator(".outgoing-progress")).toHaveCount(0);
  await page.getByRole("button", { name: /暂存内容/ }).click();
  const saved = page.getByRole("region", { name: "暂存内容" });
  await expect(saved).toContainText("发送未确认");
  await expect(saved).toContainText("重连后核对原编号");
  await page.keyboard.press("Escape");
  // No SSE echo arrives. A bounded history read should find this exact input.
  await context.route("**/turns/send-live/items?*", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            item: {
              id: "missed-user",
              type: "userMessage",
              text: posts[3].op.body.text,
              clientId: posts[3].op.operationId,
            },
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await receipt(3, "succeeded", { turnId: latest.id });
  await expect(page.locator('[data-item-id="missed-user"]')).toBeVisible();
  await expect(status).toHaveCount(0);
  await expect.poll(offset).toBe(24);
  await expect
    .poll(() =>
      page.evaluate(
        (id) => sessionStorage.getItem("samaya.pendingDraft." + id),
        posts[3].op.operationId,
      ),
    )
    .toBeNull();
  expect(posts).toHaveLength(4);

  // Recover a start whose notification was missed, using its successful receipt.
  await sendText("通过回执收到新轮次");
  await expect.poll(() => posts.length).toBe(5);
  latest = { id: "send-recovered", status: "inProgress", items: [] };
  await receipt(4, "succeeded", { turn: latest });
  await expect(page.locator('[data-turn-id="send-recovered"]')).toBeVisible();
  posts[4].reply();
  console.log(
    "Send feedback, native turn before monitor, repeated messages, failure, reload and missed start passed.",
  );
} finally {
  releaseItems();
  posts.forEach(({ reply }) => reply());
  await browser.close();
}
