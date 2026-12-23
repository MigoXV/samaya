import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await install(context, fixture());
  const text = [
    "|位置|原色|调整后|",
    "|---|---|---|",
    "|0960 左侧鬓发|`#A69898`|`#807F85`|",
    "",
    "颜色 #abcdef、#12345680 和 `#fff` `#abcd`。",
    "",
    "#123 #12345 #ABCDEFX [链接 #aaaaaa](https://example.org/#112233) `#12345`",
    "",
    "```css",
    "body {color: #ffffff}",
    "```",
  ].join("\n");
  await context.route("**/api/threads/demo-5/turns/turn-5/items*", (r) =>
    r.fulfill({
      json: {
        data: [{ item: { type: "agentMessage", id: "palette", text } }],
        nextCursor: null,
      },
    }),
  );
  const page = await context.newPage();
  await page.goto(process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:5173");
  await page.locator('.overview-task[data-task-id="demo-5"]').click();
  const block = page.locator('[data-item-id="palette"] .markdown');
  const chips = block.locator(".color-swatch");
  await expect(chips).toHaveCount(6);
  await expect(block.locator("td code")).toHaveText(["#A69898", "#807F85"]);
  await expect(block.locator("pre")).toHaveText("body {color: #ffffff}");
  for (const theme of ["abyssus", "vallum"]) {
    await page.evaluate((t) => window.samayaTheme.setPreference(t), theme);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const colors = await chips.evaluateAll((ns) =>
        ns.map((n) => getComputedStyle(n, "::before").backgroundColor),
      );
      expect(colors.slice(0, 3)).toEqual([
        "rgb(166, 152, 152)",
        "rgb(128, 127, 133)",
        "rgb(171, 205, 239)",
      ]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
  }
  console.log(
    "Color swatches, literal text, links, fenced code and responsive themes passed",
  );
} finally {
  await browser.close();
}
