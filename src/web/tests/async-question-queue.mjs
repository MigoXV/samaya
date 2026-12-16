import { chromium, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { fixture, install } from "./monitor-fixture.mjs";

const browser = await chromium.launch({ args: ["--no-sandbox"] });
const base = process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8765";
const thread = "demo-0";
const identity = (item, index) =>
  JSON.stringify(["request_user_input_async", item, index]);

try {
  // Click the visible label. Playwright can scroll an offscreen radio into
  // view before check(), masking unintended scrolling of the task pane.
  for (const mobile of [false, true]) {
    const context = await browser.newContext({
      viewport: mobile
        ? { width: 390, height: 844 }
        : { width: 1280, height: 720 },
      isMobile: mobile,
      hasTouch: mobile,
    });
    const monitor = fixture(2);
    monitor.pendingRequests = [];
    monitor.records[0].thread.collaborationMode = {
      mode: mobile ? "plan" : "default",
    };
    const { calls } = await install(context, monitor);
    const title = "采集完成后，需要保留哪些信息？";
    const options = [
      "只保留结果",
      "保留采集过程",
      "保留精简进度卡和每条视频的结果",
    ];
    const item = {
      id: "tail-call",
      type: "agentMessage",
      delivery: "async",
      phase: "commentary",
      questions: [{ title, options }],
      text: [title, ...options.map((o) => "- " + o)].join("\n"),
    };
    const data = [
      { item },
      {
        item: {
          id: "earlier",
          type: "agentMessage",
          text: "之前的内容。\n\n".repeat(48),
        },
      },
    ];
    await context.route(
      `**/api/threads/${thread}/turns/turn-0/items?*`,
      (route) => route.fulfill({ json: { data, nextCursor: null } }),
    );
    await context.route(`**/api/threads/${thread}/async-questions`, (route) =>
      route.fulfill({
        json: {
          data: [
            {
              questionItemId: identity(item.id, 0),
              sourceItemId: item.id,
              turnId: "turn-0",
              title,
              options,
              state: "open",
            },
          ],
        },
      }),
    );
    const page = await context.newPage();
    await page.goto(`${base}/?thread=${thread}`);
    const form = page.getByRole("form", { name: title });
    const rows = form.locator(".decision-option");
    const reader = page.locator(".detail-scroll");
    const top = () => reader.evaluate((node) => node.scrollTop);
    // Wait for the Markdown fallback to be replaced before measuring height.
    await expect(
      page.locator('[data-item-id="earlier"] p').first(),
    ).toBeVisible();
    await expect(form).toBeInViewport({ ratio: 1 });
    const initial = await top();
    expect(initial).toBeGreaterThan(1000);
    const checkSelection = async (index) => {
      await expect(rows.nth(index).getByRole("radio")).toBeChecked();
      expect(
        await page.locator(".task-detail").evaluate((node) => node.scrollTop),
      ).toBe(0);
      expect(await top()).toBe(initial);
      await expect(page.locator(".task-heading")).toBeInViewport();
      await expect(form).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".task-composer")).toBeInViewport();
      expect(calls).toHaveLength(0);
    };
    const activate = mobile ? "tap" : "click";
    await rows.last().locator(".decision-label")[activate]();
    await checkSelection(2);
    await rows.first()[activate]({ position: { x: 9, y: 15 } });
    await checkSelection(0);
    await rows.nth(1)[activate]({ position: { x: 110, y: 38 } });
    await checkSelection(1);
    await page.keyboard.press("ArrowDown");
    await checkSelection(2);

    // The question is visible but off center. Catch even a one-frame label change.
    const trigger = page.getByRole("button", { name: "待回答 1", exact: true });
    const labels = await trigger.evaluateHandle((button) => {
      const seen = new Set([button.textContent]);
      new MutationObserver(() => seen.add(button.textContent)).observe(button, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      return seen;
    });
    await reader.evaluate((node) => (node.scrollTop -= 16));
    await expect(form).toBeInViewport({ ratio: 1 });
    const visibleTop = await top();
    for (let i = 0; i < 2; i++) {
      await trigger[activate]();
      await expect(form).toBeFocused();
      expect(await labels.evaluate((seen) => [...seen])).toEqual(["待回答 1"]);
      expect(await top()).toBe(visibleTop);
    }
    await reader.evaluate((node) => (node.scrollTop = 0));
    await expect(form).not.toBeInViewport();
    await trigger[activate]();
    await expect(form).toBeFocused();
    await expect(form).toBeInViewport({ ratio: 1 });
    await expect(rows.last().getByRole("radio")).toBeChecked();
    expect(
      await page.locator(".task-detail").evaluate((node) => node.scrollTop),
    ).toBe(0);
    expect(calls).toHaveLength(0);
    await context.close();
  }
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
      question(2, "移动端还有什么要求？", []),
    ];
    const original = {
      id: "async-call",
      type: "agentMessage",
      phase: "commentary",
      delivery: "async",
      questions: queue.map(({ title, options }) => ({ title, options })),
      text: "请确认以下细节。\n\n这次保留现有布局吗？\n- 保留\n- 调整\n\n还有什么要求？\n\n移动端还有什么要求？\n\n其他内容将保留。",
    };
    const items = [{ item: original }];
    await context.route(
      `**/api/threads/${thread}/turns/turn-0/items?*`,
      (route) => route.fulfill({ json: { data: items, nextCursor: null } }),
    );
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
    const skipped = [];
    let rejectFirstSkip = true;
    await context.route(
      `**/api/threads/${thread}/async-questions/skip`,
      (route) => {
        const { questionItemId } = route.request().postDataJSON();
        if (rejectFirstSkip) {
          rejectFirstSkip = false;
          return route.fulfill({
            status: 409,
            json: { detail: "暂时无法跳过" },
          });
        }
        expect(questionItemId).toBe(queue[0].questionItemId);
        skipped.push(questionItemId);
        queue.shift();
        return route.fulfill({ json: { ok: true } });
      },
    );
    let rejectFirst = true;
    await context.route("**/api/operations/*", (route) =>
      route.fulfill({
        json: {
          operationId: route.request().url().split("/").at(-1),
          state: "pending",
          result: null,
        },
      }),
    );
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
      return route.fulfill({
        status: 202,
        json: {
          operationId: request.operationId,
          state: "pending",
          result: null,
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
    const trigger = page.getByRole("button", { name: "待回答 3" });
    await expect(trigger).toBeVisible();
    await expect(composer).toBeFocused();
    await trigger.click();
    const panel = page.getByRole("region", { name: "异步提问" });
    const theme = mode === "plan" ? "vallum" : "abyssus";
    await page.evaluate(
      (preference) => window.samayaTheme.setPreference(preference),
      theme,
    );
    await expect(panel.locator("form")).toHaveCount(0);
    const message = page.locator('[data-item-id="async-call"]');
    await expect(message.locator("form")).toHaveCount(3);
    await expect(message).toContainText("请确认以下细节。");
    await expect(message).toContainText("其他内容将保留。");
    await expect(page.getByText(queue[0].title, { exact: true })).toHaveCount(
      1,
    );
    const form = message.getByRole("form", { name: queue[0].title });
    await expect(form).toBeFocused();
    const second = message.getByRole("form", {
      name: queue[1].title,
      exact: true,
    });
    const last = message.getByRole("form", { name: queue[2].title });
    const dark = theme === "abyssus";
    const outline = dark ? "rgb(96, 125, 153)" : "rgb(216, 220, 215)";
    await expect(form).toHaveCSS(
      "background-color",
      dark ? "rgb(8, 10, 13)" : "rgb(248, 247, 242)",
    );
    await expect(form).toHaveCSS("border-top-width", "1px");
    await expect(form).toHaveCSS("border-top-color", outline);
    await expect(form.getByRole("textbox", { name: "自填回答" })).toHaveCSS(
      "border-top-color",
      outline,
    );
    const choice = form.getByRole("radio", { name: "保留" });
    const mark = form.locator(".async-question-choice-mark").first();
    await expect(mark).toHaveCSS(
      "background-color",
      theme === "vallum" ? "rgb(101, 108, 105)" : "rgb(170, 183, 195)",
    );
    await choice.check();
    await expect(mark).toHaveCSS(
      "background-color",
      theme === "vallum" ? "rgb(93, 112, 108)" : "rgb(96, 125, 153)",
    );
    const submit = form.getByRole("button", { name: "提交答复" });
    if (dark) {
      await expect(submit).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(submit).toHaveCSS("border-top-color", outline);
      await expect(submit).toHaveCSS("color", "rgb(231, 238, 244)");
    }
    await submit.click();
    await expect(form.getByRole("alert")).toContainText("暂时拒绝答复");
    await expect(form.getByRole("radio", { name: "保留" })).toBeChecked();
    await second.getByRole("textbox").fill("保留另一个问题的草稿");
    await submit.focus();
    const feedback = await submit.evaluate(
      (button) =>
        new Promise((resolve) => {
          const start = performance.now();
          const observer = new MutationObserver(() => {
            if (button.disabled) {
              observer.disconnect();
              resolve(performance.now() - start);
            }
          });
          observer.observe(button, { attributes: true });
          button.click();
        }),
    );
    await expect(form.getByRole("button", { name: "提交中…" })).toBeDisabled();
    await expect.poll(() => submitted.length).toBe(2);
    await expect(trigger).toBeVisible();
    queue[0].state = "sent";
    const advance = await page.evaluate(
      ({ threadId, operationId }) =>
        new Promise((resolve) => {
          const start = performance.now();
          const nav = document.querySelector(".async-question-queue");
          const observer = new MutationObserver(() => {
            if (nav.textContent.includes("待回答 2")) {
              observer.disconnect();
              resolve(performance.now() - start);
            }
          });
          observer.observe(nav, {
            subtree: true,
            childList: true,
            characterData: true,
          });
          window.__emit(
            "message",
            {
              method: "samaya/operation",
              params: {
                threadId,
                operationId,
                action: "send",
                state: "succeeded",
                result: { turnId: "turn-0" },
              },
            },
            500,
          );
        }),
      { threadId: thread, operationId: submitted[1].operationId },
    );
    console.log({ mode, feedback, advance });
    expect(feedback).toBeLessThan(100);
    expect(advance).toBeLessThan(100);
    await expect(form).toHaveCount(0);
    await expect(second).toBeFocused();
    await expect(second.getByRole("textbox")).toHaveValue(
      "保留另一个问题的草稿",
    );
    // The server still returns "sent" until the delayed native message.
    // A terminal receipt must advance immediately and survive that stale read.
    await expect(panel.getByRole("button", { name: "待回答 2" })).toBeVisible();
    await expect(
      second.getByRole("textbox", { name: "你的回答" }),
    ).toBeVisible();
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
    const sent = queue.shift();
    items.unshift({
      item: {
        type: "userMessage",
        id: "native-reply",
        text: `<send_user_message_question_reply>\n${JSON.stringify([{ question: sent.title, answer: "保留", questionItemId: sent.questionItemId }])}\n</send_user_message_question_reply>`,
      },
    });
    await notify();
    await expect(panel.getByRole("button", { name: "待回答 2" })).toBeVisible();
    const answer = second.getByRole("textbox", { name: "你的回答" });
    const skip = second.getByRole("button", { name: "跳过", exact: true });
    await answer.fill("跳过失败时保留这段文字");
    await skip.click();
    await expect(second.getByRole("alert")).toContainText("暂时无法跳过");
    await expect(answer).toHaveValue("跳过失败时保留这段文字");
    await skip.click();
    await expect(last).toBeFocused();
    await expect(panel.getByRole("button", { name: "待回答 1" })).toBeVisible();
    await expect(
      last.getByRole("group", { name: "移动端还有什么要求？" }),
    ).toBeVisible();
    await expect(composer).toContainText("保留输入框草稿");

    await page.reload();
    await expect(page.getByRole("button", { name: "待回答 1" })).toBeVisible();
    await expect(page.locator(".question-reply")).toContainText("保留");
    await expect(page.locator(".question-reply-question")).toHaveCount(0);
    await expect(message).toContainText(sent.title);
    await page.setViewportSize({ width: 320, height: 700 });
    await page.evaluate(() => window.samayaTheme.setPreference("abyssus"));
    await page.getByRole("button", { name: "待回答 1" }).click();
    await expect(
      last.getByRole("group", { name: "移动端还有什么要求？" }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await last.getByRole("textbox", { name: "你的回答" }).fill("自填答案");
    await expect(last.getByRole("button", { name: "提交答复" })).toBeEnabled();
    expect(
      (
        await new AxeBuilder({ page })
          .include(".async-question-queue")
          .include(".async-question-form")
          .withTags(["wcag2a", "wcag2aa"])
          .analyze()
      ).violations,
    ).toEqual([]);

    await last.getByRole("button", { name: "跳过" }).click();
    await expect(panel).toHaveCount(0);
    await expect(message.locator("form")).toHaveCount(0);
    await expect(message).toContainText("移动端还有什么要求？");
    expect(skipped).toEqual([
      identity("async-call", 1),
      identity("async-call", 2),
    ]);
    await Promise.all([
      page.waitForResponse((response) =>
        response.url().endsWith(`/${thread}/async-questions`),
      ),
      page.reload(),
    ]);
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
  {
    const ctx = await browser.newContext();
    await install(ctx, fixture(1));
    const questions = ["one", "two"].map((sourceItemId) => ({
      sourceItemId,
      title: sourceItemId,
      turnId: "turn-0",
      options: [],
      state: "open",
      questionItemId: identity(sourceItemId, 0),
    }));
    let data = questions,
      writes = 0;
    await ctx.route("**/async-questions", (r) => r.fulfill({ json: { data } }));
    await ctx.route("**/async-questions/skip-all", (r) => {
      writes++;
      const skipped = questions.map((q) => q.questionItemId);
      expect(r.request().postDataJSON()).toEqual({ questionItemIds: skipped });
      data = [];
      return r.fulfill({ json: { skipped } });
    });
    const page = await ctx.newPage();
    await page.goto(base + "/?thread=" + thread);
    await page.getByRole("button", { name: "忽略全部待回答问题" }).click();
    await expect(page.locator(".async-question-queue")).toHaveCount(0);
    expect(writes).toBe(1);
    await ctx.close();
  }
  // Jump across both pagination levels without loading unrelated item pages.
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  });
  const monitor = fixture(2);
  monitor.pendingRequests = [];
  monitor.records[0].turn.status = "completed";
  monitor.records[0].thread.status = { type: "idle", activeFlags: [] };
  await install(context, monitor);
  const title =
    "打开「交付记录」时，你最想先看到什么？这决定了列表按什么组织。";
  const options = [
    "每条视频的标题和交付结果，同一视频只显示一次，可切换到批次（推荐）",
    "每次采集的批次和进度，点开再看视频",
    "优先看失败、暂停和待处理的任务，已入池记录放在次级入口",
  ];
  const q = {
    questionItemId: identity("old-call", 0),
    title,
    options,
    turnId: "old",
    sourceItemId: "old-call",
    state: "open",
  };
  await context.route(`**/api/threads/${thread}/async-questions`, (route) =>
    route.fulfill({ json: { data: [q] } }),
  );
  await context.route(`**/api/threads/${thread}/turns?*`, (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    return route.fulfill({
      json: {
        data: [
          { id: cursor ? "old" : "turn-0", status: "completed", items: [] },
        ],
        nextCursor: cursor ? null : "earlier",
      },
    });
  });
  const calls = [];
  const olderItems = Promise.withResolvers();
  await context.route(
    `**/api/threads/${thread}/turns/*/items?*`,
    async (route) => {
      const url = new URL(route.request().url());
      const old = url.pathname.includes("/old/");
      const cursor = url.searchParams.get("cursor");
      calls.push(cursor || (old ? "old" : "current"));
      if (cursor === "earlier-items") await olderItems.promise;
      const item =
        cursor === "earlier-items"
          ? {
              id: q.sourceItemId,
              type: "agentMessage",
              delivery: "async",
              questions: [{ title, options }],
              text: [title, ...options.map((o) => "- " + o)].join("\n"),
            }
          : {
              id: old ? "tail" : "recent",
              type: "agentMessage",
              text: "这是后面的对话。\n\n".repeat(64),
            };
      return route.fulfill({
        json: {
          data: [{ item }],
          nextCursor: cursor ? null : old ? "earlier-items" : "unrelated",
        },
      });
    },
  );
  let posts = 0,
    reads = 0;
  await context.route("**/api/operations", (route) => {
    posts++;
    expect(route.request().postDataJSON().body.asyncQuestionReply).toEqual({
      questionItemId: q.questionItemId,
      answer: "我的选择",
    });
    return route.abort("failed");
  });
  await context.route("**/api/operations/*", (route) => {
    reads++;
    return route.fulfill({
      json: {
        state: "pending",
        operationId: route.request().url().split("/").at(-1),
      },
    });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}/?thread=${thread}`);
  const trigger = page.getByRole("button", { name: "待回答 1", exact: true });
  const form = page.getByRole("form", { name: title });
  await expect(trigger).toBeVisible();
  await expect(page.locator('[data-item-id="recent"]')).toBeVisible();
  await expect(form).toHaveCount(0);
  const windowPath = `**/api/threads/${thread}/turns/old/item-window?*`;
  await context.route(windowPath, (route) =>
    route.fulfill({
      json: {
        data: [
          {
            item: {
              id: q.sourceItemId,
              type: "agentMessage",
              delivery: "async",
              questions: [{ title, options }],
              text: title,
            },
          },
        ],
        earlier: true,
        newer: true,
      },
    }),
  );
  await trigger.click();
  await expect(form).toBeFocused();
  await expect(page.locator(".question-window")).toBeVisible();
  expect(calls).not.toContain("earlier-items");
  await page.getByRole("button", { name: "返回最新消息", exact: true }).click();
  await context.unroute(windowPath);
  await trigger.click();
  await expect.poll(() => calls).toContain("earlier-items");
  await expect(trigger).toHaveAttribute("aria-busy", "true");
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-busy", "false");
  olderItems.resolve();
  await expect(form).toBeAttached();
  await expect(form).not.toBeInViewport();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(form).toBeFocused();
  await expect(form).toBeInViewport();
  expect(calls.filter((call) => call === "earlier-items")).toHaveLength(1);
  expect(calls).not.toContain("unrelated");
  await expect(page.getByText(title, { exact: true })).toHaveCount(1);
  if (process.env.SAMAYA_QUESTION_PREVIEW) {
    await page.evaluate(() => window.samayaTheme.setPreference("abyssus"));
    await page.screenshot({
      path: process.env.SAMAYA_QUESTION_PREVIEW + "/desktop.png",
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await trigger.click();
    await expect(form).toBeFocused();
    await page.screenshot({
      path: process.env.SAMAYA_QUESTION_PREVIEW + "/mobile.png",
    });
  }
  await form.getByRole("textbox").fill("我的选择");
  await page.getByRole("button", { name: "改动与产物" }).click();
  await expect(form).toHaveCount(0);
  await trigger.click();
  await expect(form).toBeFocused();
  await expect(form.getByRole("textbox")).toHaveValue("我的选择");
  await form.getByRole("button", { name: "提交答复" }).click();
  await expect(form.getByRole("status")).toContainText("答复结果待确认");
  await expect(form.getByRole("button", { name: "提交答复" })).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(trigger).toBeVisible();
  expect(posts).toBe(1);
  expect(errors).toEqual([]);
  await context.close();
} finally {
  await browser.close();
}
console.log(
  "Async question queue: independent loading, normal and plan sessions, retries, native confirmation and narrow UI passed.",
);
