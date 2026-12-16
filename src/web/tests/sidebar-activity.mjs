import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 960 },
  });
  const state = fixture();
  const root = state.records.find((r) => r.thread.id === "demo-5");
  const parentId = root.thread.id;
  const cwd = root.thread.cwd;
  root.thread.status = { type: "active", activeFlags: [] };
  const inactive = state.records.find(
    (r) => r.thread.cwd !== cwd && !r.thread.parentThreadId,
  );
  inactive.thread.status = { type: "idle" };
  inactive.confirmedAt = Date.now() / 1000 - 5 * 60;
  inactive.turn = { id: "ended", status: "completed", items: [] };
  const syncing = {
    ...structuredClone(inactive),
    thread: { ...inactive.thread, id: "syncing" },
    confirmedAt: null,
    turn: null,
  };
  const failed = {
    ...structuredClone(inactive),
    thread: { ...inactive.thread, id: "failed" },
    turn: { id: "failed-turn", status: "failed", items: [] },
  };
  state.records = [
    root,
    inactive,
    syncing,
    failed,
    {
      ...structuredClone(root),
      thread: { ...root.thread, id: "child", parentThreadId: parentId },
    },
  ];
  state.pendingRequests = [];
  const { broadcast } = await install(context, state);
  let title = "Samaya";
  const titleRoute = (route) => {
    if (route.request().method() === "PUT") {
      title = route.request().postDataJSON().browserTitle.trim() || "Samaya";
    }
    return route.fulfill({ json: { browserTitle: title } });
  };
  await context.route("**/api/settings/browser-title", titleRoute);
  const page = await context.newPage();
  const base = process.env.SAMAYA_UI_TEST_URL || "https://127.0.0.1:8765";
  await page.goto(new URL("/?thread=" + inactive.thread.id, base).href);
  await expect(page.locator(".task-live-status")).toContainText("本轮已结束");
  await expect(page.locator(".workspace-exceptions")).toContainText(
    /异常\s*1$/,
  );
  await expect(
    page.locator(".nav-workspace-heading").filter({ hasText: "待确认" }),
  ).toHaveCount(0);
  const workspace = page.locator(`[data-sidebar-workspace="${cwd}"]`);
  const heading = workspace.locator(".nav-workspace-heading");
  const disclosure = heading.locator("button[aria-expanded]").first();
  await expect(workspace).toHaveClass("workspace-running");
  if ((await disclosure.getAttribute("aria-expanded")) !== "true")
    await disclosure.click();
  await expect(heading.locator(".nav-running-indicator")).toHaveCount(0);
  await expect(heading.getByTitle("运行中 1", { exact: true })).toBeVisible();
  const row = workspace.locator(".nav-conversation-row").filter({
    has: page.locator(`[data-conversation-id="${parentId}"]`),
  });
  await expect(row).toHaveClass(/conversation-running/);
  const gap = async () =>
    (await row.boundingBox()).y -
    ((await heading.boundingBox()).y + (await heading.boundingBox()).height);
  await page.mouse.move(1000, 100);
  expect(await gap()).toBe(4);
  await expect(row.locator(".nav-running-indicator svg")).toHaveCSS(
    "animation-name",
    "nav-running-spin",
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(row.locator(".nav-running-indicator svg")).toHaveCSS(
    "animation-name",
    "none",
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  state.pendingRequests = [
    {
      key: "plan-question",
      id: 98,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "child",
        questions: [{ id: "q", question: "请选择方案" }],
      },
    },
  ];
  await broadcast();
  await expect(workspace).toHaveClass("workspace-awaiting");
  await expect(heading).toContainText("待处理 1");
  await expect(row).toHaveClass(/conversation-awaiting/);
  await expect(row.locator(".nav-conversation-status")).toHaveText("待处理");
  for (const theme of ["abyssus", "vallum"]) {
    await page.evaluate(
      (value) => window.samayaTheme.setPreference(value),
      theme,
    );
    expect(await gap()).toBe(4);
    const fill = (locator) =>
      locator.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(await fill(row)).toBe("rgba(0, 0, 0, 0)");
    const fills = await page
      .locator(".nav-workspace-heading")
      .evaluateAll((rows) =>
        rows.map((node) => getComputedStyle(node).backgroundColor),
      );
    expect(fills.length).toBeGreaterThan(1);
    expect(fills.every((fill) => fill === "rgba(0, 0, 0, 0)")).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  if (!(await row.isVisible())) {
    await page.getByRole("button", { name: "工作区", exact: true }).click();
  }
  await expect(row).toBeVisible();
  expect(await gap()).toBe(4);
  await expect(row.locator(".nav-conversation-status")).toHaveText("待处理");
  await page.setViewportSize({ width: 1440, height: 960 });

  state.records.push({
    ...structuredClone(root),
    thread: { ...root.thread, id: "another-root" },
  });
  await broadcast();
  await expect(heading).toContainText("运行中 1");
  await expect(row.locator(".nav-conversation-status")).toHaveText("待处理");
  const rows = workspace.locator(".nav-conversation-row");
  await expect(rows).toHaveCount(2);
  const first = await rows.nth(0).boundingBox();
  const second = await rows.nth(1).boundingBox();
  expect(second.y - first.y - first.height).toBe(2);
  const other = rows.filter({
    has: page.locator('[data-conversation-id="another-root"]'),
  });
  await other.locator(".nav-conversation").click();
  await expect(other.locator(".nav-conversation")).toHaveAttribute(
    "aria-current",
    "page",
  );
  for (const theme of ["abyssus", "vallum"]) {
    await page.evaluate(
      (value) => window.samayaTheme.setPreference(value),
      theme,
    );
    await expect
      .poll(() =>
        other.evaluate((node) => getComputedStyle(node).backgroundColor),
      )
      .not.toBe("rgba(0, 0, 0, 0)");
    await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }
  await page.reload();
  await expect(other.locator(".nav-conversation")).toHaveAttribute(
    "aria-current",
    "page",
  );
  const brand = page.getByRole("button", { name: "Samaya · 任务总览" });
  const logo = brand.locator(".monitor-brand-mark");
  await logo.hover();
  await expect(brand).toHaveCSS("cursor", "pointer");
  await expect(brand).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const sidebar = page.locator(".monitor-nav");
  const settings = sidebar.getByRole("button", { name: "设置与连接" });
  const panelBounds = await sidebar.boundingBox();
  const settingsBounds = await settings.boundingBox();
  expect(
    panelBounds.y +
      panelBounds.height -
      settingsBounds.y -
      settingsBounds.height,
  ).toBeLessThanOrEqual(28);
  await expect(sidebar.getByText("已连接 Codex")).toHaveCount(0);
  await expect(sidebar.getByText("置顶任务")).toHaveCount(0);
  await expect(sidebar.getByText("待我处理")).toHaveCount(0);
  await expect(sidebar.getByText("搜索任务与项目")).toHaveCount(0);
  await expect(sidebar).toHaveCSS("border-right-width", "1px");
  await logo.click();
  await expect(page.locator(".task-overview")).toBeVisible();
  await expect(
    page.locator(".workspace-metadata").filter({ hasText: "待确认" }),
  ).toHaveCount(0);
  await expect(sidebar).toBeHidden();
  await page.getByRole("button", { name: "设置与连接" }).click();
  await page.getByLabel("浏览器标题").fill("测试实例");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page).toHaveTitle("测试实例");
  await page.getByRole("button", { name: "任务总览", exact: true }).click();
  await page.reload();
  await expect(page.locator(".task-overview")).toBeVisible();
  await expect(page).toHaveTitle("测试实例");
  await page.goto(new URL("/?thread=" + inactive.thread.id, base).href);
  state.records.pop();
  state.pendingRequests = [];
  await broadcast();
  await expect(row).toHaveClass(/conversation-running/);
  await expect(heading).toContainText("运行中 1");
  state.connection = "disconnected";
  await broadcast();
  await expect(workspace).not.toHaveClass(/workspace-(running|awaiting)/);
  await expect(row).not.toHaveClass(/conversation-(running|awaiting)/);
  await expect(heading).not.toContainText("待确认");
  await expect(page.locator(".connection-notice")).toContainText("连接待恢复");
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true,
  });
  const { calls } = await install(mobile, fixture());
  await mobile.route("**/api/settings/browser-title", titleRoute);
  const handset = await mobile.newPage();
  await handset.goto(new URL("/?thread=demo-5", page.url()).href);
  await expect(handset).toHaveTitle("测试实例");
  const drawer = handset.getByRole("dialog", { name: "工作台侧栏" });
  const workspaceButton = handset
    .locator(".task-heading")
    .getByRole("button", { name: "工作区", exact: true });
  await workspaceButton.click();
  await expect(drawer).toBeVisible();
  await drawer.getByRole("button", { name: "关闭工作区" }).click();
  await expect(workspaceButton).toBeFocused();
  const input = handset.locator(".composer-editor");
  await input.fill("手机第一行");
  await input.press("Enter");
  await handset.keyboard.insertText("手机第二行");
  expect(await input.evaluate((el) => el.value)).toBe("手机第一行\n手机第二行");
  expect(calls.filter((call) => call.action === "send")).toHaveLength(0);
  await handset.locator(".composer-send").click();
  await expect
    .poll(() => calls.find((call) => call.action === "send")?.body.text)
    .toBe("手机第一行\n手机第二行");
  await expect(input).toHaveText("");
  await mobile.unrouteAll({ behavior: "wait" });
  console.log("Sidebar, instance title, and mobile composer checks passed");
} finally {
  await browser.close();
}
