import { chromium, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { fixture, install } from "./monitor-fixture.mjs";

const browser = await chromium.launch({ args: ["--no-sandbox"] });
const base = process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8765";
const thread = "demo-0";
const identity = (item, index) =>
  JSON.stringify(["request_user_input_async", item, index]);

try {
  for (const mode of ["plan", "default"]) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    });
    const monitor = fixture(4);
    monitor.pendingRequests = [];
    monitor.records.find(
      (record) => record.thread.id === thread,
    ).thread.collaborationMode = { mode };
    await install(context, monitor);
    await context.route("**/api/threads/*/model-settings*", (route) =>
      route.fulfill({
        json: {
          model: "fixture-model",
          reasoningEffort: "medium",
          collaborationMode: { mode },
          models: [],
        },
      }),
    );
    const question = (index, title, options) => ({
      questionItemId: identity("async-call", index),
      sourceItemId: "async-call",
      turnId: "turn-0",
      title,
      options,
      state: "open",
    });
    const queue = [
      question(0, "这次保留现有布局吗？", ["保留", "调整"]),
      question(1, "还有什么要求？", []),
    ];
    let release;
    const delayed = new Promise((resolve) => {
      release = resolve;
    });
    await context.route("**/api/threads/*/async-questions", async (route) => {
      await delayed;
      const isCurrent = new URL(route.request().url()).pathname.includes(
        `/${thread}/`,
      );
      await route.fulfill({ json: { data: isCurrent ? queue : [] } });
    });
    const submitted = [];
    let rejectFirst = true;
    await context.route("**/api/operations", (route) => {
      const request = route.request().postDataJSON();
      submitted.push(request);
      if (rejectFirst) {
        rejectFirst = false;
        return route.fulfill({
          json: {
            operationId: request.operationId,
            state: "failed",
            result: { message: "暂时拒绝答复" },
          },
        });
      }
      queue[0].state = "sent";
      return route.fulfill({
        json: {
          operationId: request.operationId,
          state: "succeeded",
          result: { turnId: "turn-0" },
        },
      });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/?thread=${thread}`);
    const composer = page.locator(".task-composer [contenteditable]").first();
    await expect(composer).toBeVisible();
    await expect(
      page.getByRole("button", { name: /切换计划模式/ }),
    ).toHaveAttribute("aria-pressed", String(mode === "plan"));
    await composer.fill("保留输入框草稿");
    await composer.focus();
    release();
    const trigger = page.getByRole("button", { name: "待回答 2" });
    await expect(trigger).toBeVisible();
    await expect(composer).toBeFocused();
    await trigger.click();
    const panel = page.getByRole("region", { name: "异步提问" });
    await panel.getByRole("radio", { name: "保留" }).check();
    await panel.getByRole("button", { name: "提交答复" }).click();
    await expect(panel.getByRole("alert")).toContainText("暂时拒绝答复");
    await expect(panel.getByRole("radio", { name: "保留" })).toBeChecked();
    await panel.getByRole("button", { name: "提交答复" }).click();
    await expect(panel.getByRole("status")).toContainText(
      "等待 Codex 记入对话",
    );
    await expect(
      panel.getByRole("button", { name: "提交答复" }),
    ).toBeDisabled();
    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toMatchObject({
      action: "send",
      body: {
        threadId: thread,
        asyncQuestionReply: {
          questionItemId: identity("async-call", 0),
          answer: "保留",
        },
      },
    });
    expect(submitted[1].body).not.toHaveProperty("text");
    await expect(composer).toContainText("保留输入框草稿");

    const notify = () =>
      page.evaluate(
        (id) =>
          window.__emit(
            "message",
            {
              method: "samaya/asyncQuestionsChanged",
              params: { threadId: id },
            },
            501,
          ),
        thread,
      );
    queue.shift();
    await notify();
    await expect(panel.getByRole("button", { name: "待回答 1" })).toBeVisible();
    await expect(
      panel.getByRole("textbox", { name: "你的回答" }),
    ).toBeVisible();

    await page.reload();
    await expect(page.getByRole("button", { name: "待回答 1" })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 700 });
    await page.evaluate(() => window.samayaTheme.setPreference("abyssus"));
    await page.getByRole("button", { name: "待回答 1" }).click();
    await expect(
      panel.getByRole("group", { name: "还有什么要求？" }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await panel.getByRole("textbox", { name: "你的回答" }).fill("自填答案");
    await expect(panel.getByRole("button", { name: "提交答复" })).toBeEnabled();
    expect(
      (
        await new AxeBuilder({ page })
          .include(".async-question-queue")
          .withTags(["wcag2a", "wcag2aa"])
          .analyze()
      ).violations,
    ).toEqual([]);

    queue.shift();
    await notify();
    await expect(panel).toHaveCount(0);
    expect(submitted).toHaveLength(2);
    expect(
      await page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) =>
          key.startsWith("samaya.failedDraft."),
        ),
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
  }
} finally {
  await browser.close();
}
console.log(
  "Async question queue: independent loading, normal and plan sessions, retries, native confirmation and narrow UI passed.",
);
