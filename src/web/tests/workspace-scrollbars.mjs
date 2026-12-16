import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";

const themes = [
  ["abyssus", "rgb(58, 82, 104)", "rgb(96, 125, 153)"],
  ["vallum", "rgb(199, 205, 200)", "rgb(99, 119, 116)"],
];

// Sample the painted thumb. Chromium's computed pseudo-element style doesn't
// distinguish a hovered thumb from a hovered viewport.
async function thumbPixel(page, box) {
  const png = await page.screenshot({ clip: { ...box, width: 1, height: 1 } });
  return page.evaluate(async (encoded) => {
    const image = new Image();
    image.src = "data:image/png;base64," + encoded;
    await image.decode();
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.drawImage(image, 0, 0);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return `rgb(${r}, ${g}, ${b})`;
  }, png.toString("base64"));
}

async function checkScrollbar(page, region, radius) {
  await expect(region).toBeVisible();
  const mid = await region.evaluate((node) => {
    node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
    return node.scrollTop;
  });
  expect(mid).toBeGreaterThan(0);
  const { x, y, width, height } = await region.boundingBox();
  const pixel = { x: Math.floor(x + width - 3), y: Math.floor(y + height / 2) };
  for (const [theme, normal, hover] of themes) {
    await page.mouse.move(0, 0);
    await page.evaluate((t) => window.samayaTheme.setPreference(t), theme);
    expect(
      await region.evaluate((el) => {
        const style = (part) =>
          getComputedStyle(el, "::-webkit-scrollbar" + part);
        return {
          width: style("").width,
          track: style("-track").backgroundColor,
          thumb: style("-thumb").backgroundColor,
          radius: style("-thumb").borderRadius,
        };
      }),
    ).toEqual({
      width: "6px",
      track: "rgba(0, 0, 0, 0)",
      thumb: normal,
      radius,
    });
    await expect.poll(() => thumbPixel(page, pixel)).toBe(normal);
    await page.mouse.move(pixel.x, pixel.y);
    await expect.poll(() => thumbPixel(page, pixel)).toBe(hover);
    expect(await region.evaluate((node) => node.scrollTop)).toBe(mid);
  }
  await page.emulateMedia({ forcedColors: "active" });
  await expect(region).toHaveCSS("scrollbar-color", "auto");
  await expect(region).toHaveCSS("scrollbar-width", "auto");
  const systemThumb = await region.evaluate((el) => {
    const thumb = (node) =>
      getComputedStyle(node, "::-webkit-scrollbar-thumb").backgroundColor;
    return thumb(el) === thumb(document.documentElement);
  });
  expect(systemThumb).toBe(true);
  await page.emulateMedia({ forcedColors: "none" });
}

const browser = await chromium.launch({
  args: ["--no-sandbox"],
  ignoreDefaultArgs: ["--hide-scrollbars"],
});
try {
  for (const width of [1360, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 760 },
    });
    const state = fixture(40);
    state.pendingRequests = [];
    state.records.forEach((record, i) => {
      record.thread.cwd = "/demo/project-" + i;
    });
    await install(context, state);
    const item = {
      id: "long",
      type: "agentMessage",
      text: "阅读正文。\n\n".repeat(50),
    };
    await context.route("**/turns/turn-5/items?*", (route) =>
      route.fulfill({ json: { data: [{ item }], nextCursor: null } }),
    );
    const page = await context.newPage();
    const base = process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:5173";
    await page.goto(new URL("/?thread=demo-5", base).href);
    // Wait for rich text to replace the initial plain-text rendering.
    await expect(page.locator('[data-item-id="long"] p')).toHaveCount(50);
    await checkScrollbar(page, page.locator(".detail-scroll"), "6px");
    if (width === 390)
      await page.getByRole("button", { name: "工作区", exact: true }).click();
    const sidebar = page.locator(".nav-workspaces");
    await sidebar.getByRole("button", { name: /更多工作区/ }).click();
    const gutter = await sidebar.evaluate((el) => {
      const nav = el.closest(".monitor-nav");
      return (
        nav.getBoundingClientRect().right -
        el.getBoundingClientRect().right -
        parseFloat(getComputedStyle(nav).borderRightWidth)
      );
    });
    expect(gutter).toBe(0);
    await checkScrollbar(page, sidebar, "2px");
    await context.close();
  }
  console.log(
    "Reader and sidebar scrollbar colors, hover, forced colors and scrolling passed",
  );
} finally {
  await browser.close();
}
