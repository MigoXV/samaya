import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
    });
    const state = fixture();
    state.pendingRequests = [];
    await install(context, state);
    const gate = Promise.withResolvers();
    await context.route("**/api/threads/demo-5/turns?*", async (route) => {
      const old = new URL(route.request().url()).searchParams.has("cursor");
      if (old) await gate.promise;
      return route.fulfill({
        json: {
          data: [
            old
              ? { id: "past", status: "completed", items: [] }
              : state.records[5].turn,
          ],
          nextCursor: old ? null : "past",
        },
      });
    });
    await context.route(
      "**/api/threads/demo-5/turns/*/items?*",
      async (route) => {
        const old = route.request().url().includes("/past/");
        if (old) await new Promise((r) => setTimeout(r, 120));
        const item = old
          ? {
              id: "prior",
              type: "agentMessage",
              text: "较早的对话。\n\n".repeat(42),
            }
          : { id: "question", type: "userMessage", text: "核对最新结果" };
        return route.fulfill({ json: { data: [{ item }], nextCursor: null } });
      },
    );
    const page = await context.newPage();
    await page.goto(process.env.SAMAYA_UI_TEST_URL + "/?thread=demo-5");
    const question = page.locator('[data-item-id="question"]');
    await expect(question).toBeVisible();
    const top = (await question.boundingBox()).y;
    gate.resolve();
    await expect(page.locator('[data-item-id="prior"]')).toBeVisible();
    await expect
      .poll(async () => Math.abs((await question.boundingBox()).y - top))
      .toBeLessThan(2);
    // Snapshot playback must not paint historical intermediate states.
    await page.evaluate(() => {
      const es = window.__sources.at(-1);
      es.dispatchEvent(
        new MessageEvent("snapshot", { data: JSON.stringify({ cursor: 102 }) }),
      );
      const replay = (id, text) =>
        window.__emit(
          "message",
          {
            method: "item/completed",
            params: {
              threadId: "demo-5",
              turnId: "turn-5",
              item: {
                id: "progress",
                type: "agentMessage",
                phase: "commentary",
                text,
              },
            },
          },
          id,
        );
      // Events from before the first loaded item must not appear at the tail.
      const user = (id, text, seq) =>
        window.__emit(
          "message",
          {
            method: "item/completed",
            params: {
              threadId: "demo-5",
              turnId: "turn-5",
              item: { id, type: "userMessage", text },
            },
          },
          seq,
        );
      user("earlier-user", "同轮更早的输入", 99);
      user("question", "核对最新结果", 100);
      replay(101, "历史片段");
      window.finishPlayback = () => {
        replay(102, "当前进度");
        es.dispatchEvent(new MessageEvent("cursor", { lastEventId: "102" }));
      };
    });
    await page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    // Even a multi-page replay on a slow connection must be committed once.
    await page.evaluate(() =>
      window.__sources
        .at(-1)
        .dispatchEvent(new MessageEvent("cursor", { lastEventId: "101" })),
    );
    await page.waitForTimeout(350);
    await expect(page.getByText("历史片段")).toHaveCount(0);
    await page.evaluate(() => window.finishPlayback());
    await expect(page.getByText("当前进度")).toBeVisible();
    await expect(page.locator(".user-message-text")).toHaveText([
      "同轮更早的输入",
      "核对最新结果",
    ]);
    await expect
      .poll(() =>
        page
          .locator(".detail-scroll")
          .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
      )
      .toBeLessThan(2);
    // A live tool row can be committed after the resize pass in this frame.
    // The next paint must already have the new tail, with no one-row gap.
    const distances = await page
      .locator(".detail-scroll")
      .evaluate(async (el) => {
        const process = el.querySelector(".work-process");
        const row = document.createElement("div");
        row.style.height = "28px";
        process.append(row);
        await Promise.resolve();
        const bottomGap = () =>
          el.scrollHeight - el.clientHeight - el.scrollTop;
        const grown = bottomGap();
        row.remove();
        await Promise.resolve();
        return [grown, bottomGap()];
      });
    expect(Math.max(...distances)).toBeLessThan(2);
    await context.close();
  }
  console.log("Initial pagination and replay keep the reader pinned");
} finally {
  await browser.close();
}
