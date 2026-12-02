import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  const state = fixture();
  state.pendingRequests = [];
  const record = state.records.find((r) => r.thread.id === "demo-5");
  record.thread.collaborationMode = { mode: "plan" };
  record.thread.status = { type: "idle" };
  record.turn.status = "completed";
  await install(context, state);
  const receipts = new Map(),
    posts = [];
  const plan = (id) => {
    record.turn = { id, status: "completed", items: [] };
    record.latestPlan = { turnId: id, planItemId: "p1", text: "完整计划" };
  };
  await context.route("**/api/operations/*", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    return route.fulfill({
      json: receipts.get(id) || { operationId: id, state: "pending" },
    });
  });
  await context.route("**/api/operations", (route) => {
    const body = route.request().postDataJSON();
    posts.push(body);
    if (body.action === "plan_execute")
      record.latestPlan.execution = "executed";
    const receipt = {
      operationId: body.operationId,
      state: body.action === "plan_execute" ? "succeeded" : "pending",
      result:
        body.action === "plan_execute"
          ? { threadId: "demo-5", turn: { id: "started" } }
          : null,
    };
    receipts.set(body.operationId, receipt);
    return route.fulfill({
      status: receipt.state === "pending" ? 202 : 200,
      json: receipt,
    });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8788");
  await page.locator('.overview-task[data-task-id="demo-5"]').click();
  await expect
    .poll(() => page.evaluate(() => window.__sources?.some((s) => s.ready)))
    .toBe(true);
  plan("turn-5");
  await page.evaluate(() =>
    window.__emit(
      "message",
      {
        method: "turn/completed",
        params: {
          threadId: "demo-5",
          turn: { id: "turn-5", status: "completed" },
        },
      },
      100,
    ),
  );
  await expect(
    page.getByRole("button", { name: "清空上下文执行" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "留在计划模式" }).click();
  await expect(
    page.getByRole("button", { name: "清空上下文执行" }),
  ).toBeVisible();
  plan("turn-6");
  await page.evaluate(() =>
    window.__emit(
      "message",
      {
        method: "turn/completed",
        params: {
          threadId: "demo-5",
          turn: { id: "turn-6", status: "completed" },
        },
      },
      101,
    ),
  );
  await page.getByRole("button", { name: "执行计划", exact: true }).click();
  await expect
    .poll(() => posts.some((x) => x.action === "plan_execute"))
    .toBe(true);
  expect(posts.find((x) => x.action === "plan_execute").body).toMatchObject({
    threadId: "demo-5",
    turnId: "turn-6",
    planItemId: "p1",
    clearContext: false,
  });
  await expect(
    page.getByRole("button", { name: "执行计划", exact: true }),
  ).toHaveCount(0);
  plan("turn-7");
  await page.evaluate(() =>
    window.__emit(
      "message",
      {
        method: "turn/completed",
        params: {
          threadId: "demo-5",
          turn: { id: "turn-7", status: "completed" },
        },
      },
      102,
    ),
  );
  await expect(
    page.getByRole("button", { name: "清空上下文执行" }),
  ).toBeVisible();
  const base = process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8788";
  await page.goto(base + "/?thread=demo-6");
  await page.goto(base + "/?thread=demo-5");
  await expect(
    page.getByRole("button", { name: "清空上下文执行" }),
  ).toBeEnabled();
  await page.goto(base + "/?thread=demo-6");
  const editor = page.getByRole("textbox", {
    name: "补充当前任务",
    exact: true,
  });
  const send = page.getByRole("button", { name: "开始下一轮", exact: true });
  await editor.fill("第一条");
  await send.click();
  await expect
    .poll(() => posts.filter((p) => p.action === "send").length)
    .toBe(1);
  await expect.poll(() => editor.evaluate((node) => node.value)).toBe("");
  await editor.fill("第二条");
  await expect(send).toBeEnabled();
  await send.click();
  await expect
    .poll(() => posts.filter((p) => p.action === "send").length)
    .toBe(2);
  await expect(page.getByRole("button", { name: /操作待核查/ })).toHaveCount(0);
  await editor.fill("新的草稿");
  const first = posts.find((p) => p.action === "send").operationId;
  await page.evaluate(
    (operationId) =>
      window.__emit("message", {
        method: "samaya/operation",
        params: {
          operationId,
          threadId: "demo-6",
          action: "send",
          state: "failed",
          result: { message: "发送失败" },
        },
      }),
    first,
  );
  await expect
    .poll(() => editor.evaluate((node) => node.value))
    .toBe("新的草稿");
  await page.getByRole("button", { name: /暂存内容，/ }).click();
  await expect(page.getByRole("region", { name: "暂存内容" })).toContainText(
    "第一条",
  );
  expect(errors).toEqual([]);
  await context.close();
  console.log("plan completion choices, execution and navigation passed");
} finally {
  await browser.close();
}
