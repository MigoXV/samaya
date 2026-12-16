import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";

const examples = [
  "flowchart TD\n A[开始] --> B[完成]",
  "flowchart TD\n A[接收] --> B[识别] --> C[校验] --> D[返回]",
  `flowchart TD
 A[prompts.safetensors] --> B[软提示词管理器] --> C[软提示词张量字典]
 C --> D[names]
 C --> E[power_electronics]
 C --> F[medical]
 C --> G[finance]
 C --> H[按名称选择软提示词]
 I[推理请求] --> H
 H --> J[注入输入嵌入]
 K[底座模型] --> J
 J --> L[语音识别]`,
  "graph LR\n A([启动]) --> B{完成?}\n B -->|是| C([结束])\n B -.->|否| A",
  "flowchart TD\n" +
    Array.from({ length: 36 }, (_, i) => `A${i}[步骤 ${i}]`).join(" --> "),
  "stateDiagram-v2\n [*] --> Ready\n Ready --> Running",
  "classDiagram\n Job --> Result",
];
const fenced = (code) => "```mermaid\n" + code + "\n```";
const item = {
  id: "charts",
  type: "agentMessage",
  text: examples.map(fenced).join("\n\n"),
};

async function checkStreaming(page) {
  const live = page.locator('[data-item-id="diagram-stream"]');
  const diagram = live.locator('.mermaid-thumbnail[aria-busy="false"] img');
  const partial = "```mermaid\nflowchart TD\n A[开始] -->";
  const emit = (method, params, seq) =>
    page.evaluate(
      ({ method, params, seq }) =>
        window.__emit(
          "message",
          {
            method,
            params: { threadId: "demo-5", turnId: "turn-5", ...params },
          },
          seq,
        ),
      { method, params, seq },
    );
  const start = { id: "diagram-stream", type: "agentMessage", text: "" };
  await emit("item/started", { item: start }, 100);
  await emit(
    "item/agentMessage/delta",
    { itemId: start.id, delta: partial },
    101,
  );
  await expect(live.locator("pre")).toContainText("A[开始]");
  await emit(
    "item/agentMessage/delta",
    { itemId: start.id, delta: " B[识别]" },
    102,
  );
  await expect(diagram).toBeVisible();
  const old = await diagram.getAttribute("src");
  await emit(
    "item/agentMessage/delta",
    { itemId: start.id, delta: " --> C[检查]" },
    103,
  );
  await emit(
    "item/completed",
    { item: { ...start, text: fenced(examples[1]) } },
    104,
  );
  await expect(diagram).not.toHaveAttribute("src", old);
  await expect
    .poll(async () => decodeURIComponent(await diagram.getAttribute("src")))
    .toContain("返回");
  await expect(live.locator("pre")).toHaveCount(0);
  await expect(live.locator(".mermaid-preview")).toHaveCount(1);
}

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  for (const width of [1560, 390]) {
    const mobile = width === 390;
    const context = await browser.newContext({
      viewport: { width, height: 850 },
      hasTouch: mobile,
      colorScheme: mobile ? "light" : "dark",
    });
    const state = fixture();
    state.pendingRequests = [];
    await install(context, state);
    await context.route("**/turns/turn-5/items?*", (r) =>
      r.fulfill({ json: { data: [{ item }], nextCursor: null } }),
    );
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(
      new URL(
        "/?thread=demo-5",
        process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:5173",
      ).href,
    );
    const charts = page.locator('[data-item-id="charts"] .mermaid-preview');
    const ready = charts.locator('.mermaid-thumbnail[aria-busy="false"] img');
    await expect(ready).toHaveCount(examples.length, { timeout: 18000 });
    const checkSize = async () => {
      const dims = await ready.evaluateAll(async (imgs) =>
        Promise.all(
          imgs.map(async (img) => {
            await img.decode();
            const root = new DOMParser().parseFromString(
              decodeURIComponent(img.src.split(",")[1]),
              "image/svg+xml",
            ).documentElement;
            const box = root.viewBox.baseVal;
            const { width: w, height: h } = img.getBoundingClientRect();
            const card = img.closest(".mermaid-preview");
            return {
              w,
              h,
              total: card.offsetHeight,
              overflow: card.scrollWidth - card.clientWidth,
              background: getComputedStyle(card).backgroundColor,
              fits:
                w <= box.width + 1 &&
                h <= Math.min(box.height, 480, innerHeight * 0.55) + 1 &&
                Math.abs(h / box.height - w / box.width) < 0.002,
              labels: [...root.querySelectorAll(".node text")]
                .filter((t) => t.children.length === 1)
                .map((t) => t.textContent),
            };
          }),
        ),
      );
      expect(dims).toHaveLength(examples.length);
      for (const d of dims) {
        expect(d.fits, JSON.stringify(d)).toBe(true);
        expect(d.overflow).toBeLessThanOrEqual(1);
        expect(d.background).toBe("rgba(0, 0, 0, 0)");
      }
      expect(dims[0].h).toBeLessThan(150);
      expect(dims[1].total).toBeLessThanOrEqual(300);
      expect(dims[1].h).toBeGreaterThan(dims[1].w);
      expect(dims[2].labels).toEqual(
        expect.arrayContaining([
          "prompts.safetensors",
          "power_electronics",
          "软提示词张量字典",
        ]),
      );
      expect(dims[3].w).toBeGreaterThan(dims[3].h);
      expect(dims[4].h).toBeCloseTo(
        Math.min(480, page.viewportSize().height * 0.55),
        0,
      );
    };
    await checkSize();
    const branch = charts.nth(2);
    const trigger = mobile
      ? branch.getByRole("button", { name: "查看大图" })
      : branch.getByRole("button", { name: "放大图表" });
    await trigger.scrollIntoViewIfNeeded();
    const scroll = () =>
      page.locator(".detail-scroll").evaluate((el) => el.scrollTop);
    const before = await scroll();
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "图表预览" });
    const canvas = dialog.locator(".mermaid-canvas");
    const picture = canvas.locator("img");
    const size = () =>
      picture.evaluate((el) => el.getBoundingClientRect().width);
    const button = (name) => dialog.getByRole("button", { name, exact: true });
    await expect.poll(size).toBeGreaterThan(300);
    const fitted = await size();
    const rect = await canvas.boundingBox();
    const x = rect.x + rect.width / 2,
      y = rect.y + rect.height / 2;
    if (mobile) {
      const cdp = await context.newCDPSession(page);
      const touch = (type, dist) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: dist
            ? [
                { x: x - dist, y, id: 1 },
                { x: x + dist, y, id: 2 },
              ]
            : [],
        });
      await touch("touchStart", 40);
      await touch("touchMove", 80);
      await touch("touchEnd", 0);
    } else {
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, -260);
    }
    await expect.poll(size).toBeGreaterThan(fitted * 1.25);
    const start = (await picture.boundingBox()).x;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 45, y, { steps: 3 });
    await page.mouse.up();
    await expect
      .poll(async () => (await picture.boundingBox()).x)
      .toBeLessThan(start - 35);
    await button("适应窗口").click();
    await expect.poll(size).toBeCloseTo(fitted, 0);
    await button("原始尺寸").click();
    await expect(dialog.locator(".mermaid-zoom span")).toHaveText("100%");
    await canvas.focus();
    await page.keyboard.press("=");
    await expect(dialog.locator(".mermaid-zoom span")).toHaveText("125%");
    await button("缩小").click();
    await expect(dialog.locator(".mermaid-zoom span")).toHaveText("100%");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await scroll()).toBe(before);

    if (mobile) await page.setViewportSize({ width: 320, height: 620 });
    await page.evaluate(
      (t) => window.samayaTheme.setPreference(t),
      mobile ? "abyssus" : "vallum",
    );
    await expect(ready).toHaveCount(examples.length, { timeout: 12000 });
    await checkSize();
    await branch.getByRole("button", { name: "源码" }).click();
    await expect(branch.locator("code")).toHaveText(examples[2]);
    await branch.getByRole("button", { name: "图表" }).click();
    await expect(branch.locator("img")).toBeVisible();
    if (!mobile) await checkStreaming(page);
    expect(errors).toEqual([]);
    await context.close();
  }
  console.log(
    "Compact flowcharts, labels, diagram bounds, pointer, wheel, pinch and keyboard navigation passed",
  );
} finally {
  await browser.close();
}
