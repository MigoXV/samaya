import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 780 },
      colorScheme: width === 390 ? "light" : "dark",
    });
    const state = fixture();
    state.pendingRequests = [];
    await install(context, state);
    const data = [
      { id: "q", type: "userMessage", text: "整理使用体验" },
      { id: "note", type: "agentMessage", phase: "commentary", text: "核对中" },
      {
        id: "intro",
        type: "agentMessage",
        phase: "partial_answer",
        text: "第一段正文。\n\n" + "首段。\n\n".repeat(14),
      },
      {
        id: "end",
        type: "agentMessage",
        phase: "final_answer",
        text: "最后一段。\n\n".repeat(60),
      },
    ]
      .reverse()
      .map((item) => ({ item }));
    await context.route("**/turns/turn-5/items?*", (route) =>
      route.fulfill({ json: { data, nextCursor: null } }),
    );
    const page = await context.newPage();
    await page.goto(process.env.SAMAYA_UI_TEST_URL + "/?thread=demo-5");
    const up = page.getByRole("button", { name: "回到回复开头" });
    const down = page.getByRole("button", { name: "返回最新消息" });
    await expect(up).toBeVisible();
    await expect(down).toHaveCount(0);
    expect(await up.evaluate((n) => getComputedStyle(n).borderColor)).toBe(
      width === 390 ? "rgb(216, 220, 215)" : "rgb(39, 55, 70)",
    );
    const reader = page.locator(".detail-scroll");
    const inset = () =>
      reader.evaluate((el) =>
        Math.round(
          el.querySelector('[data-item-id="intro"]').getBoundingClientRect()
            .top - el.getBoundingClientRect().top,
        ),
      );
    await up.click();
    await expect.poll(inset).toBe(24);
    await expect(up).toHaveCount(0);
    await expect(down).toBeVisible();
    await page.evaluate(() =>
      window.__emit(
        "message",
        {
          method: "item/completed",
          params: {
            threadId: "demo-5",
            turnId: "turn-5",
            item: {
              id: "extra",
              type: "agentMessage",
              phase: "final_answer",
              text: "仍在继续。\n\n".repeat(30),
            },
          },
        },
        115,
      ),
    );
    await expect(page.locator('[data-item-id="extra"]')).toBeVisible();
    await expect.poll(inset).toBe(24);
    await reader.evaluate((el) => (el.scrollTop += 400));
    await expect(up).toBeVisible();
    await down.click();
    await expect
      .poll(() =>
        reader.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(2);
    await expect(down).toHaveCount(0);
    await context.close();
  }
  console.log(
    "Desktop and mobile latest answer start, follow and theme checks passed",
  );
} finally {
  await browser.close();
}
