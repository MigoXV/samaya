import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext();
  const state = fixture();
  state.pendingRequests = [];
  state.records.find((r) => r.thread.id === "demo-6").thread.collaborationMode =
    { mode: "plan" };
  await install(context, state);
  const record = state.records.find((r) => r.thread.id === "demo-6");
  const posts = [];
  let reject = true;
  await context.route("**/api/operations", (route) => {
    posts.push(route.request().postDataJSON());
    return route.fulfill(
      reject
        ? { status: 409, json: { detail: "发送被拒绝" } }
        : {
            status: 202,
            json: {
              operationId: posts.at(-1).operationId,
              state: "pending",
              result: null,
            },
          },
    );
  });
  const page = await context.newPage();
  await page.goto(
    (process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8788") +
      "/?thread=demo-6",
  );
  const editor = page.getByRole("textbox", {
    name: "补充当前任务",
    exact: true,
  });
  await expect(editor).toBeEditable();
  let seq = 100;
  const emit = (method, id, threadId = "demo-6") => {
    if (threadId === record.thread.id) {
      const complete = method === "turn/completed";
      record.turn = {
        id,
        status: complete ? "completed" : "inProgress",
        items: [],
      };
      if (complete)
        record.latestPlan = {
          turnId: id,
          planItemId: id,
          text: "计划正文 " + id,
        };
    }
    return page.evaluate(
      ({ method, id, threadId, seq }) =>
        window.__emit(
          "message",
          {
            method,
            params: {
              threadId,
              turn: {
                id,
                status:
                  method === "turn/completed" ? "completed" : "inProgress",
              },
            },
          },
          seq,
        ),
      { method, id, threadId, seq: seq++ },
    );
  };
  const panel = page.getByRole("region", { name: "执行计划" });
  await emit("turn/completed", "first");
  await expect(panel).toBeVisible();
  // Editing alone or another thread's activity must not dismiss the choices.
  await editor.fill("继续讨论计划");
  await emit("turn/started", "other", "demo-5");
  await expect(panel).toBeVisible();
  await page.getByRole("button", { name: "开始下一轮", exact: true }).click();
  await expect.poll(() => posts.length).toBe(1);
  await expect(panel).toBeVisible();
  reject = false;
  await page.getByRole("button", { name: "开始下一轮", exact: true }).click();
  await expect.poll(() => posts.length).toBe(2);
  await expect(panel).toHaveCount(0);
  await emit("turn/started", "next");
  await expect(panel).toHaveCount(0);
  await emit("turn/completed", "stay");
  await panel.getByRole("button", { name: "留在计划模式" }).click();
  await expect(
    panel.getByRole("button", { name: "执行计划", exact: true }),
  ).toBeEnabled();
  await expect(panel.getByRole("button", { name: "留在计划模式" })).toHaveCount(
    0,
  );
  await page.reload();
  await expect(
    panel.getByRole("button", { name: "执行计划", exact: true }),
  ).toBeEnabled();
  await expect(panel.getByRole("button", { name: "留在计划模式" })).toHaveCount(
    0,
  );
  await expect(panel).toHaveCSS("border-top-width", "1px");
  await page.setViewportSize({ width: 320, height: 844 });
  const box = await panel.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  record.turn = { id: "newer", status: "completed", items: [] };
  await page.reload();
  await expect(panel).toHaveCount(0);
  const anotherBrowser = await browser.newContext();
  await install(anotherBrowser, state);
  const reopened = await anotherBrowser.newPage();
  await reopened.goto(page.url());
  await expect(reopened.getByRole("region", { name: "执行计划" })).toHaveCount(
    0,
  );
  await anotherBrowser.close();
  await context.close();
  console.log(
    "Plan actions appear only for the current actionable plan across reloads and browsers",
  );
} finally {
  await browser.close();
}
