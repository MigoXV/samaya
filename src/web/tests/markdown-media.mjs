import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    permissions: ["clipboard-read", "clipboard-write"],
    viewport: { width: 1100, height: 900 },
  });
  await install(context, fixture());
  await context.route("**/api/threads/*/turns/*/items*", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            item: {
              id: "media",
              type: "agentMessage",
              text: "![本地图片](/workspace/picture.png)\n\n```mermaid\nflowchart LR\n A[开始] --> B[完成]\n```\n\n```mermaid\nsequenceDiagram\n participant A as hf 客户端\n participant B as 存储服务\n A->>B: 上传文件\n B-->>A: 上传完成\n Note over A,B: 核对版本\n```\n\n```mermaid\nnot valid diagram !\n```",
            },
          },
        ],
        nextCursor: null,
        samayaCursor: 0,
      },
    }),
  );
  await context.route("**/files/preview?*", (route) =>
    route.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
    }),
  );
  const page = await context.newPage();
  await page.goto(process.env.SAMAYA_UI_TEST_URL || "https://127.0.0.1:8765");
  await page.locator('.overview-task[data-task-id="demo-5"]').click();
  const media = page.locator('[data-item-id="media"]');
  await expect(media.getByAltText("本地图片")).toHaveAttribute(
    "src",
    /\/files\/preview\?/,
  );
  await expect
    .poll(() =>
      media.getByAltText("本地图片").evaluate((el) => el.naturalWidth),
    )
    .toBeGreaterThan(0);
  const diagrams = media.getByAltText("Mermaid 图表");
  await expect(diagrams).toHaveCount(2, { timeout: 15000 });
  for (const theme of ["abyssus", "vallum"]) {
    await page.evaluate(
      (name) => window.samayaTheme.setPreference(name),
      theme,
    );
    await expect(diagrams).toHaveCount(2);
    await expect(
      media.locator('.mermaid-thumbnail[aria-busy="false"]'),
    ).toHaveCount(2);
    await expect
      .poll(() =>
        diagrams.evaluateAll((images) =>
          images.every((img) => img.naturalWidth > 0),
        ),
      )
      .toBe(true);
    const colors = await diagrams.nth(1).evaluate((img) => {
      const svg = new DOMParser().parseFromString(
        decodeURIComponent(img.src.split(",")[1]),
        "image/svg+xml",
      ).documentElement;
      svg.style.display = "none";
      document.body.append(svg);
      try {
        const actual = (selector, property) =>
          getComputedStyle(svg.querySelector(selector))[property];
        return [
          actual(".messageText", "fill"),
          actual(".messageLine0", "stroke"),
          actual(".messageLine1", "stroke"),
          actual(".actor-line", "stroke"),
          actual(".noteText", "fill"),
        ];
      } finally {
        svg.remove();
      }
    });
    expect(colors).toEqual(
      theme === "abyssus"
        ? [
            "rgb(231, 238, 244)",
            "rgb(180, 210, 233)",
            "rgb(180, 210, 233)",
            "rgb(170, 183, 195)",
            "rgb(231, 238, 244)",
          ]
        : [
            "rgb(37, 42, 42)",
            "rgb(93, 112, 108)",
            "rgb(93, 112, 108)",
            "rgb(101, 108, 105)",
            "rgb(37, 42, 42)",
          ],
    );
    await diagrams
      .nth(1)
      .screenshot({ path: `../../.samaya/mermaid-sequence-${theme}.png` });
  }
  await expect(media.getByText("图表暂时无法渲染，请查看源码。")).toBeVisible();
  await expect(media.locator("pre")).toHaveCount(1);
  await expect(media.locator("pre")).toContainText("not valid diagram !");
  const sequence = media.locator(".mermaid-preview").nth(1);
  const source = sequence.getByRole("button", { name: "源码", exact: true });
  const diagram = sequence.getByRole("button", { name: "图表", exact: true });
  await expect(diagram).toHaveAttribute("aria-pressed", "true");
  await source.press("Enter");
  await expect(source).toHaveAttribute("aria-pressed", "true");
  await expect(sequence.getByAltText("Mermaid 图表")).toHaveCount(0);
  await expect(sequence.locator("pre")).toContainText("A->>B: 上传文件");
  await sequence.getByRole("button", { name: "复制代码" }).click();
  const expected = await sequence.locator("pre").textContent();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(expected);
  await page.setViewportSize({ width: 320, height: 800 });
  await source.scrollIntoViewIfNeeded();
  await expect(source).toBeInViewport();
  await diagram.click();
  await expect(sequence.locator("pre")).toHaveCount(0);
  await expect(sequence.getByAltText("Mermaid 图表")).toBeVisible();
  await page.screenshot({ path: "../../.samaya/markdown-media.png" });
  console.log(
    "Local image mapping, image decode, Mermaid render and invalid source fallback passed",
  );
} finally {
  await browser.close();
}
