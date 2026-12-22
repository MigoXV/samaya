import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  });
  const state = fixture();
  state.pendingRequests = [];
  const record = state.records.find((r) => r.thread.id === "demo-5");
  const start = Date.now() - 5000;
  record.turn.startedAt = start / 1000;
  await install(context, state);
  const entries = Array.from({ length: 10000 }, (_, i) => ({
    item: {
      type: "commandExecution",
      command: "build " + i,
      id: "cmd-" + i,
      status: "completed",
      exitCode: 0,
    },
  }));
  entries.push(
    {
      item: { type: "contextCompaction", id: "first" },
      startedAtMs: start,
      completedAtMs: start + 2000,
    },
    {
      item: { type: "contextCompaction", id: "second" },
      startedAtMs: start + 4000,
    },
  );
  await context.route("**/api/threads/*/turns/*/items*", (r) =>
    r.fulfill({ json: { data: entries.toReversed(), nextCursor: null } }),
  );
  let outputReads = 0;
  const delayed = Promise.withResolvers();
  entries[9999].item.samayaOutputDeferred = true;
  await context.route("**/command-output?itemId=cmd-9999", async (r) => {
    outputReads++;
    if (outputReads === 1)
      return r.fulfill({ status: 503, json: { detail: "unavailable" } });
    await delayed.promise;
    return r.fulfill({ json: { aggregatedOutput: "完整日志".repeat(3000) } });
  });
  const page = await context.newPage(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(
    (process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8765") +
      "/?thread=demo-5",
  );
  const work = page.locator(".work-process");
  const summary = work.locator(".work-disclosure");
  await expect(summary).toContainText("正在整理上下文");
  await page.evaluate(
    ({ turnId, start }) =>
      window.__emit(
        "message",
        {
          method: "item/completed",
          params: {
            threadId: "demo-5",
            turnId,
            item: { type: "contextCompaction", id: "second" },
            startedAtMs: start + 4000,
            completedAtMs: start + 5000,
          },
        },
        99,
      ),
    { turnId: record.turn.id, start },
  );
  await expect(summary).not.toContainText("正在整理上下文");
  await summary.click();
  await expect(summary).toContainText("整理上下文 2 次");
  await expect(work).toContainText("上下文整理 · 2秒");
  await expect(work).toContainText("上下文整理 · 1秒");
  await expect(work.locator("[data-item-id]")).toHaveCount(0);
  await work.locator(".work-tools-toggle").click();
  await work.locator(".work-activity summary").click();
  const reader = page.locator(".detail-scroll");
  await reader.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(work.locator('[data-item-id="cmd-9999"]')).toBeVisible();
  await expect(work.locator("[data-item-id]")).not.toHaveCount(0);
  expect(await work.locator("[data-item-id]").count()).toBeLessThan(200);
  expect(await work.locator(".work-activity-hints > *").count()).toBeLessThan(
    25,
  );
  expect(await page.evaluate(() => sessionStorage.length)).toBeLessThan(200);
  expect(outputReads).toBe(0);
  const last = work.locator('[data-item-id="cmd-9999"]');
  await last.locator("summary").click();
  await last.getByRole("button", { name: "重新读取" }).click();
  await expect.poll(() => outputReads).toBe(2);
  await last.locator("summary").click();
  await expect(last.getByText("正在读取命令输出…")).toHaveCount(0);
  await last.locator("summary").click();
  await expect(last.getByText("正在读取命令输出…")).toBeVisible();
  delayed.resolve();
  await expect(last.getByLabel("命令输出")).toHaveText("完整日志".repeat(3000));
  await last.locator("summary").click();
  await expect(last.getByLabel("命令输出")).toHaveCount(0);
  await last.locator("summary").click();
  await expect(last.getByLabel("命令输出")).toHaveText("完整日志".repeat(3000));
  expect(outputReads).toBe(2);
  expect(errors).toEqual([]);
  console.log(
    "10,000 commands, bounded DOM and two independent compactions passed",
  );
} finally {
  await browser.close();
}
