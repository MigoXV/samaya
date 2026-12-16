import AxeBuilder from "@axe-core/playwright";
import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";
import { mkdirSync } from "node:fs";
const out = "../../.samaya/model-selector";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  const state = fixture(16);
  state.records.forEach((r) => (r.thread.model = "model-a"));
  const { broadcast, calls } = await install(context, state);
  let failCatalog = false,
    failSave = false,
    pendingRead = false;
  let saveStatus = 409;
  let holdSave = false,
    holdCatalog = true,
    monitorReads = 0,
    releaseSave,
    releaseCatalog;
  const selections = [];
  const models = [
    {
      model: "model-a",
      displayName: "Model A",
      isDefault: true,
      effortOptions: [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultra",
        "persistent",
      ].map((value) => ({ value, label: value })),
      defaultEffort: "medium",
      serviceTiers: [
        { id: "ultrafast", name: "Ultrafast" },
        { id: "priority", name: "Fast" },
      ],
    },
    {
      model: "model-b",
      displayName: "Model B",
      isDefault: false,
      effortOptions: ["low", "medium"].map((value) => ({
        value,
        label: value,
      })),
      defaultEffort: "medium",
      serviceTiers: [],
    },
    {
      model: "model-c",
      displayName: "Model C",
      isDefault: false,
      effortOptions: [{ value: "medium", label: "medium" }],
      defaultEffort: "medium",
      serviceTiers: [{ id: "fast", name: "Fast" }],
    },
  ];
  function settings(record) {
    return {
      models,
      current: {
        model: record.thread.model,
        reasoningEffort: record.thread.reasoningEffort || "low",
        serviceTier: record.thread.serviceTier || "default",
      },
      expectedTurnId: record.turn?.id ?? null,
      active: false,
      editable: true,
    };
  }
  let catalogReads = 0;
  await context.route("**/model-settings", async (route) => {
    catalogReads++;
    if (holdCatalog)
      await new Promise((resolve) => {
        releaseCatalog = resolve;
      });
    if (failCatalog)
      return route.fulfill({
        status: 503,
        json: { detail: "模型目录暂不可用" },
      });
    const tid = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/")[3],
    );
    return route.fulfill({
      json: settings(state.records.find((r) => r.thread.id === tid)),
    });
  });
  await context.route("**/api/operations", async (route) => {
    const op = route.request().postDataJSON();
    if (
      op.action !== "command" ||
      !["model", "reasoning", "fast"].includes(op.body.command)
    )
      return route.fallback();
    selections.push(op);
    if (failSave)
      return route.fulfill({
        status: saveStatus,
        json: { detail: "选项已变化，请重新选择" },
      });
    const record = state.records.find((r) => r.thread.id === op.body.threadId);
    if (op.body.command === "model") {
      record.thread.model = op.body.args.value;
      const m = models.find((m) => m.model === record.thread.model);
      if (
        !m.effortOptions.some((o) => o.value === record.thread.reasoningEffort)
      )
        record.thread.reasoningEffort = m.defaultEffort;
      if (!m.serviceTiers.length) record.thread.serviceTier = "default";
    } else
      record.thread[
        op.body.command === "fast" ? "serviceTier" : "reasoningEffort"
      ] = op.body.args.value;
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (holdSave)
      await new Promise((resolve) => {
        releaseSave = resolve;
      });
    return route.fulfill({
      json: {
        operationId: op.operationId,
        state: "succeeded",
        result: pendingRead
          ? { settingsPending: true }
          : { modelSettings: settings(record) },
      },
    });
  });
  const page = await context.newPage();
  await context.route("**/api/monitor", (route) => {
    monitorReads++;
    return route.fallback();
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8765");
  await expect(page.locator(".task-overview")).toBeVisible();
  await page.locator('[data-task-id="demo-6"].overview-task').click();
  const input = page.getByLabel("补充当前任务", { exact: true });
  const trigger = page.locator(".model-trigger");
  const fastEntry = page.getByRole("button", { name: /^切换响应速度/ });
  await expect(trigger.locator(".model-spinner")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 844 });
  const loadingBounds = await page.evaluate(() => {
    const trigger = document
      .querySelector(".model-trigger")
      .getBoundingClientRect();
    const indicator = document
      .querySelector(".model-indicator")
      .getBoundingClientRect();
    return { right: trigger.right, indicatorRight: indicator.right };
  });
  expect(loadingBounds.indicatorRight).toBeLessThanOrEqual(loadingBounds.right);
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(
    await trigger
      .locator(".model-spinner")
      .evaluate((el) => getComputedStyle(el).animationName),
  ).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect(
    await trigger
      .locator(".model-spinner")
      .evaluate((el) => getComputedStyle(el).animationName),
  ).toBe("model-spinner-rotate");
  await expect(page.locator(".monitor-feedback")).toHaveCount(0);
  await page.screenshot({ path: out + "/loading-mobile.png" });
  holdCatalog = false;
  await expect.poll(() => typeof releaseCatalog).toBe("function");
  releaseCatalog();
  await expect(trigger.locator(".model-spinner")).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 960 });
  async function openModels() {
    if ((await trigger.getAttribute("aria-expanded")) !== "true")
      await trigger.click();
    if (await page.locator(".reasoning-model").isVisible())
      await page.locator(".reasoning-model").click();
  }
  await expect(page.locator(".composer-input .model-trigger")).toBeVisible();
  expect(
    await trigger.evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe("rgba(0, 0, 0, 0)");
  await trigger.hover();
  expect(
    await trigger.evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe("rgba(0, 0, 0, 0)");
  const beforeMenuOpen = catalogReads;
  await trigger.click();
  expect(
    await trigger.evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe("rgba(0, 0, 0, 0)");
  const slider = page.getByRole("slider", { name: "推理强度" });
  await expect(slider).toHaveValue("0");
  expect(catalogReads).toBe(beforeMenuOpen);
  const rangeBox = await slider.boundingBox();
  const trackBox = await page.locator(".reasoning-slider").boundingBox();
  expect(rangeBox.height).toBe(24);
  expect(
    Math.abs(
      rangeBox.y + rangeBox.height / 2 - trackBox.y - trackBox.height / 2,
    ),
  ).toBeLessThan(1);
  const panel = await page.locator(".reasoning-menu").boundingBox();
  const toolbarBox = await page.locator(".composer-toolbar").boundingBox();
  expect(panel.width).toBe(260);
  expect(toolbarBox.y - panel.y - panel.height).toBe(8);
  const assets = await page
    .locator(".model-selector img:visible")
    .evaluateAll((nodes) =>
      nodes.map((n) => ({
        loaded: n.complete && n.naturalWidth > 0,
        w: n.offsetWidth,
        natural: n.naturalWidth,
      })),
    );
  expect(assets.every((a) => a.loaded && Math.abs(a.w - a.natural) < 1)).toBe(
    true,
  );
  await page.screenshot({ path: out + "/reasoning.png" });
  const viewMotion = await page
    .locator(".reasoning-menu")
    .evaluate(async (menu) => {
      const before = menu.getBoundingClientRect();
      menu.querySelector(".reasoning-model").click();
      await new Promise(requestAnimationFrame);
      const motion = menu
        .getAnimations()
        .find((animation) =>
          animation.effect.getKeyframes().some((frame) => frame.height),
        );
      const current = menu.getBoundingClientRect();
      menu.querySelector(".model-list-heading button").click();
      await new Promise(requestAnimationFrame);
      return {
        animated: !!motion,
        anchored: Math.abs(current.bottom - before.bottom) < 1,
        reversed: motion?.playState === "idle",
      };
    });
  expect(viewMotion).toEqual({
    animated: true,
    anchored: true,
    reversed: true,
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "选择模型", exact: true }).click();
  expect(
    await page
      .locator(".model-menu")
      .evaluate((el) => el.getAnimations({ subtree: true }).length),
  ).toBe(0);
  await page.getByRole("button", { name: "返回强度设置", exact: true }).click();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(slider).toBeEnabled();
  await slider.focus();
  await page.keyboard.down("ArrowRight");
  const progress = page.locator(".effort-progress");
  expect(
    await progress.evaluate((el) =>
      el
        .getAnimations()
        .some((animation) => animation.transitionProperty === "width"),
    ),
  ).toBe(true);
  expect(selections).toHaveLength(0);
  await page.keyboard.up("ArrowRight");
  await expect(trigger).toContainText("标准");
  await expect.poll(() => selections.at(-1)?.body.command).toBe("reasoning");
  await expect(trigger).toBeEnabled();
  await expect(slider).toBeEnabled();
  await slider.focus();
  await page.keyboard.press("End");
  await expect(trigger).toContainText("持续");
  await expect(slider).toHaveAttribute("max", "4");
  await expect(trigger).toBeEnabled();
  await expect(page.locator(".model-menu")).toContainText("持续推进长时间任务");
  expect(selections.at(-1).body.args.value).toBe("persistent");
  await expect(
    page.getByRole("button", { name: "重置推理强度", exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(async () =>
      Math.abs((await progress.boundingBox()).width - trackBox.width),
    )
    .toBeLessThan(1);
  const oldWrites = selections.length;
  await page.getByRole("button", { name: "更多强度" }).click();
  expect(selections.length).toBe(oldWrites);
  await page.getByRole("button", { name: /Ultra/ }).click();
  await expect(trigger).toContainText("极致");
  await expect(page.getByRole("button", { name: /Ultra/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: /Max/ }).click();
  await expect(trigger).toContainText("极深");
  await expect(trigger).toBeEnabled();
  await page
    .locator(".effort-choices")
    .getByRole("button", { name: "标准" })
    .click();
  await expect(trigger).toContainText("标准");
  expect(selections.at(-1).body.args.value).toBe("medium");
  await expect(fastEntry.locator(".speed-bolt-front")).toHaveCSS(
    "fill-opacity",
    "0",
  );
  await fastEntry.click();
  await expect(fastEntry).toHaveAccessibleName(/当前快速/);
  await expect(fastEntry.locator(".speed-bolt-front")).toHaveCSS(
    "fill-opacity",
    "1",
  );
  await expect(page.locator(".model-menu")).toHaveCount(0);
  expect(selections.at(-1).body.command).toBe("fast");
  await expect(trigger).toBeEnabled();
  selections.length = 0;
  await page.keyboard.press("Escape");

  await expect(trigger).toContainText("Model A");
  expect((await page.locator(".composer-input").boundingBox()).height).toBe(
    118,
  );
  expect((await input.boundingBox()).height).toBe(48);
  await input.fill("保留我的草稿");
  await openModels();
  await expect(
    page.getByRole("menuitemradio", { name: /Model A/ }),
  ).toHaveAttribute("aria-checked", "true");
  await trigger.press("ArrowDown");
  await expect(
    page.getByRole("menuitemradio", { name: /Model A/ }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  holdSave = true;
  const beforeModelSwitch = monitorReads;
  const composerBeforeSwitch = await page
    .locator(".composer-input")
    .boundingBox();
  await page.keyboard.press("Enter");
  await expect(trigger.locator(".model-spinner")).toBeVisible();
  await expect(
    page
      .getByRole("menuitemradio", { name: /Model B/ })
      .locator(".model-spinner"),
  ).toBeVisible();
  await expect(trigger).toContainText("Model A");
  await expect(trigger).toBeDisabled();
  await expect(page.locator(".monitor-feedback")).toHaveCount(0);
  await expect(page.locator(".operation-receipts")).toHaveCount(0);
  const spinnerAssets = await page
    .locator(".model-spinner img")
    .evaluateAll((nodes) =>
      nodes
        .filter((n) => n.getBoundingClientRect().width > 0)
        .map((n) => ({
          loaded: n.complete,
          width: n.naturalWidth,
          height: n.naturalHeight,
          rendered: n.offsetWidth,
        })),
    );
  expect(
    spinnerAssets.every(
      (a) => a.loaded && a.width === 12 && a.height === 12 && a.rendered === 12,
    ),
  ).toBe(true);
  await page.screenshot({ path: out + "/switching.png" });
  await page.keyboard.press("Escape");
  await expect(trigger.locator(".model-spinner")).toBeVisible();
  expect((await page.locator(".composer-input").boundingBox()).height).toBe(
    composerBeforeSwitch.height,
  );
  await expect.poll(() => typeof releaseSave).toBe("function");
  releaseSave();
  holdSave = false;
  await expect(trigger).toContainText("Model B");
  await expect(trigger).toBeEnabled();
  await expect(trigger.locator(".model-spinner")).toBeHidden();
  // The local receipt updates the picker without reloading the global monitor.
  expect(monitorReads).toBe(beforeModelSwitch);
  await expect(page.getByText("操作已确认。", { exact: true })).toHaveCount(0);
  // A standard-only model never submits a setting change.
  await page.keyboard.press("Escape");
  await expect(fastEntry).toBeDisabled();
  const beforeUnsupported = selections.length;
  await fastEntry.press("Enter");
  await expect(fastEntry).toHaveAttribute("title", /当前模型仅提供标准速度/);
  await expect(page.locator(".model-menu")).toHaveCount(0);
  expect(selections.length).toBe(beforeUnsupported);
  await expect(fastEntry).toBeFocused();
  await expect
    .poll(() => input.evaluate((el) => el.value))
    .toBe("保留我的草稿");
  expect(
    selections.find((selection) => selection.body.command === "model").body,
  ).toEqual({
    threadId: "demo-6",
    command: "model",
    args: { value: "model-b" },
    expectedTurnId: "turn-6",
    expectedModel: "model-a",
  });
  failSave = true;
  await openModels();
  await page.getByRole("menuitemradio", { name: /Model A/ }).click();
  await expect(page.locator('.model-menu [role="alert"]')).toBeVisible();
  await expect(page.locator(".monitor-feedback")).toHaveCount(0);
  await expect(page.locator(".operation-feedback[role='alert']")).toHaveCount(
    0,
  );
  await expect(trigger).toContainText("Model B");
  await page.keyboard.press("Escape");
  failCatalog = true;
  await trigger.click();
  await page.getByRole("button", { name: "重新读取", exact: true }).click();
  await expect(page.locator(".model-menu")).toContainText("模型目录暂不可用");
  const beforeReadFailure = selections.length;
  await expect(fastEntry).toBeDisabled();
  expect(selections.length).toBe(beforeReadFailure);
  await expect(fastEntry).not.toHaveAttribute("title", /正在读取/);
  failCatalog = false;
  await page.getByRole("button", { name: "重新读取", exact: true }).click();
  await expect(page.locator(".model-menu")).toContainText(
    "当前模型仅提供标准速度。",
  );
  await page.keyboard.press("Escape");
  await input.fill("第一行\n第二行");
  expect((await input.boundingBox()).height).toBe(48);
  await input.fill("长文本\n".repeat(30));
  expect((await input.boundingBox()).height).toBe(168);
  expect(await input.evaluate((el) => getComputedStyle(el).overflowY)).toBe(
    "auto",
  );
  await input.fill("");
  expect((await page.locator(".composer-input").boundingBox()).height).toBe(
    118,
  );
  await expect(
    page.getByRole("button", { name: "开始下一轮", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "收起提示", exact: true }),
  ).toHaveCount(0);
  await input.blur();
  await page.screenshot({ path: out + "/desktop.png" });
  await page.evaluate(
    (value) => window.samayaTheme.setPreference(value),
    "abyssus",
  );
  await openModels();
  await expect(
    page.getByRole("menuitemradio", { name: "Model B" }),
  ).toBeVisible();
  const axe = await new AxeBuilder({ page })
    .include(".model-selector")
    .withTags(["wcag2a", "wcag2aa"])
    .analyze();
  expect(
    axe.violations.map((v) => ({
      id: v.id,
      nodes: v.nodes.map((n) => n.target),
    })),
  ).toEqual([]);
  await page.screenshot({ path: out + "/dark-menu.png" });
  await page.keyboard.press("Escape");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect((await page.locator(".composer-input").boundingBox()).height).toBe(
      110,
    );
    const modelBox = await trigger.boundingBox();
    const inputBox = await input.boundingBox();
    const speedBox = await fastEntry.boundingBox();
    expect(inputBox.width).toBeGreaterThan(40);
    expect(inputBox.y + inputBox.height).toBeLessThanOrEqual(modelBox.y);
    expect(modelBox.x + modelBox.width).toBeLessThanOrEqual(width);
    expect(speedBox.width).toBeGreaterThanOrEqual(24);
    expect(speedBox.x + speedBox.width).toBeLessThanOrEqual(modelBox.x);

    await openModels();
    const box = await page.locator(".model-menu").boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: out + "/mobile-" + width + ".png" });
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  failSave = false;
  state.records.find((r) => r.thread.id === "demo-6").turn.status =
    "inProgress";
  await broadcast();
  await expect(
    page.getByRole("button", { name: "停止当前轮次", exact: true }),
  ).toBeVisible();
  await openModels();
  // A new turn arriving while the menu is open must not reload or block it.
  const readsBeforeNewTurn = catalogReads;
  state.records.find((r) => r.thread.id === "demo-6").turn.id = "next-turn";
  await broadcast();
  await page.getByRole("menuitemradio", { name: /Model A/ }).click();
  await expect(trigger).toContainText("Model A");
  expect(selections.at(-1).body.expectedTurnId).toBe("turn-6");
  expect(catalogReads).toBe(readsBeforeNewTurn);
  expect(state.records.find((r) => r.thread.id === "demo-6").turn.status).toBe(
    "inProgress",
  );
  await expect(trigger).toHaveAttribute("aria-busy", "false");
  await expect(fastEntry).toHaveAccessibleName(/当前标准/);
  await page.setViewportSize({ width: 320, height: 844 });
  holdSave = true;
  releaseSave = undefined;
  const beforeSpeed = selections.length;
  await fastEntry.press("Enter");
  await expect(fastEntry).toBeDisabled();
  await expect(fastEntry).toBeFocused();
  await fastEntry.press("Enter");
  await expect.poll(() => typeof releaseSave).toBe("function");
  expect(selections.length).toBe(beforeSpeed + 1);
  holdSave = false;
  releaseSave();
  await expect(fastEntry).toHaveAccessibleName(/当前快速/);
  expect(selections.at(-1).body.args.value).toBe("priority");
  await fastEntry.press("Space");
  await expect(fastEntry).toHaveAccessibleName(/当前超快/);
  const bolts = fastEntry.locator("svg path");
  await expect(bolts).toHaveCount(2);
  await expect(bolts.first()).toHaveCSS("opacity", "0.8");
  await expect(bolts.first()).toHaveAttribute("fill", "none");
  expect(await bolts.first().getAttribute("d")).toBe(
    await bolts.last().getAttribute("d"),
  );
  const [rear, front] = await bolts.evaluateAll((paths) =>
    paths.map((path) => {
      const { top, bottom } = path.getBoundingClientRect();
      return { top, bottom, strokeWidth: getComputedStyle(path).strokeWidth };
    }),
  );
  expect(rear).toEqual(front);
  expect(selections.at(-1).body.args.value).toBe("ultrafast");
  await expect(page.locator(".model-menu")).toHaveCount(0);
  await fastEntry.click();
  await expect(fastEntry).toHaveAccessibleName(/当前标准/);
  await expect(bolts.first()).toHaveCSS("opacity", "0");
  expect(selections.at(-1).body.args.value).toBe("default");
  await page.setViewportSize({ width: 1440, height: 960 });
  pendingRead = true;
  failCatalog = true;
  const beforePending = selections.length;
  await fastEntry.click();
  await expect(page.locator(".model-menu")).toContainText("等待同步");
  await expect(page.locator(".model-menu [role='alert']")).toHaveCount(0);
  await page.getByRole("button", { name: "重新读取", exact: true }).click();
  await expect(page.locator(".model-menu [role='alert']")).toContainText(
    "模型目录暂不可用",
  );
  await expect(fastEntry).toBeDisabled();
  expect(selections.length).toBe(beforePending + 1);
  failCatalog = false;
  await page.getByRole("button", { name: "重新读取", exact: true }).click();
  await expect(fastEntry).toHaveAccessibleName(/当前快速/);
  expect(selections.length).toBe(beforePending + 1);
  await page.keyboard.press("Escape");
  state.records.find((r) => r.thread.id === "demo-6").error = "连接待恢复";
  await broadcast();
  await expect(trigger).toBeDisabled();
  await expect(input).toBeDisabled();
  const beforeDisconnected = selections.length;
  await expect(fastEntry).toBeDisabled();
  await fastEntry.press("Enter");
  await expect(fastEntry).toHaveAttribute(
    "title",
    /连接或任务状态暂不允许修改设置/,
  );
  expect(selections.length).toBe(beforeDisconnected);
  state.records.find((r) => r.thread.id === "demo-6").error = null;
  await broadcast();
  await expect(trigger).toBeEnabled();
  saveStatus = 503;
  failSave = true;
  await openModels();
  const beforeUncertain = selections.length;
  await page.getByRole("menuitemradio", { name: /Model B/ }).click();
  await expect(page.locator('.model-menu [role="alert"]')).toContainText(
    "提交结果正在后台核对",
  );
  await expect(trigger).toContainText("Model A");
  await expect(trigger.locator(".model-spinner")).toBeHidden();
  await expect(page.locator(".monitor-feedback")).toHaveCount(0);
  // Uncertain receipts reconcile in the background; settings can be reread
  // without opening the former global receipt-blocking dialog or replaying a write.
  await expect(
    page.locator(".model-menu").getByRole("button", { name: "核查操作回执" }),
  ).toHaveCount(0);
  await page
    .locator(".model-menu")
    .getByRole("button", { name: "重新读取", exact: true })
    .click();
  await expect(
    page.getByRole("menuitemradio", { name: /Model A/ }),
  ).toBeEnabled();
  await expect(trigger).toContainText("Model A");
  expect(selections.length).toBe(beforeUncertain + 1);

  await context.route("**/api/model-settings?**", (route) =>
    route.fulfill({
      json: settings({
        thread: { model: "model-c", reasoningEffort: "medium" },
      }),
    }),
  );
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Samaya 工作区菜单", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "新建会话" }).click();
  await expect(fastEntry).toHaveAccessibleName(/当前标准/);
  await fastEntry.click();
  await expect(fastEntry).toHaveAccessibleName(/当前快速/);
  await fastEntry.click();
  await expect(fastEntry).toHaveAccessibleName(/当前标准/);
  await fastEntry.click();
  await expect(fastEntry).toHaveAccessibleName(/当前快速/);
  expect(selections.length).toBe(beforeUncertain + 1);
  await page.getByLabel("新会话工作要求").fill("保留新会话的速度设置");
  await page.getByRole("button", { name: "派发任务", exact: true }).click();
  await expect
    .poll(
      () =>
        calls.find(({ action }) => action === "create")?.body.modelSettings
          ?.serviceTier,
    )
    .toBe("fast");
  await expect(page).toHaveURL(/[?&]thread=demo-created(?:&|$)/);
  expect(errors).toEqual([]);
  console.log(
    "Model selection, failure recovery, draft retention, keyboard navigation and responsive composer passed.",
  );
} finally {
  await browser.close();
}
