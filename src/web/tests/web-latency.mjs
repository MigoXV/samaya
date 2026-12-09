import { chromium, expect } from "@playwright/test";
import { fixture, install } from "./monitor-fixture.mjs";

const base = process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8788";
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const threadId = "demo-6";

try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const state = fixture();
  state.pendingRequests = [];
  const record = state.records.find((row) => row.thread.id === threadId);
  record.thread.status = { type: "idle" };
  record.thread.model = "model-a";
  record.thread.serviceTier = "default";
  record.turn.status = "completed";
  const activeTurn = "probe-turn";
  const { broadcast } = await install(context, state);
  const models = ["a", "b"].map((key) => ({
    model: "model-" + key,
    displayName: "Probe Model " + key.toUpperCase(),
    effortOptions: [{ value: "medium", label: "标准" }],
    defaultEffort: "medium",
    serviceTiers: [
      { id: "priority", name: "Fast" },
      { id: "ultrafast", name: "Ultrafast" },
    ],
  }));
  const settings = () => ({
    models,
    current: {
      model: record.thread.model,
      serviceTier: record.thread.serviceTier,
      reasoningEffort: "medium",
    },
    expectedTurnId: record.turn.id,
    active: record.turn.status === "inProgress",
    editable: true,
  });
  await context.route("**/api/threads/*/model-settings", (route) =>
    route.fulfill({ json: settings() }),
  );
  let snapshots = 0;
  await context.route("**/api/monitor", (route) => {
    snapshots++;
    return route.fallback();
  });
  let useSse = true;
  let sent = 0;
  let polled = 0;
  let receipt;
  let releasePost;
  const firstPost = new Promise((resolve) => {
    releasePost = resolve;
  });
  await context.route("**/api/operations/*", (route) => {
    polled++;
    return route.fulfill({ json: receipt });
  });
  await context.route("**/api/operations", async (route) => {
    const operation = route.request().postDataJSON();
    sent++;
    if (operation.body.command === "model")
      record.thread.model = operation.body.args.value;
    else record.thread.serviceTier = operation.body.args.value;
    receipt = {
      operationId: operation.operationId,
      state: "succeeded",
      result: { modelSettings: settings() },
    };
    const pending = {
      status: 202,
      json: { operationId: receipt.operationId, state: "pending" },
    };
    const hold = sent === 1;
    if (!hold) await route.fulfill(pending);
    if (useSse) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      await page.evaluate((payload) => {
        window.__receiptAt = performance.now();
        window.__emit("message", {
          method: "samaya/operation",
          params: payload,
        });
      }, receipt);
    }
    if (hold) {
      await firstPost;
      await route.fulfill(pending).catch(() => {});
    }
  });

  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(base + "/?thread=" + threadId);
  const speed = page.getByRole("button", { name: /^切换响应速度/ });
  const model = page.locator(".model-trigger");
  await expect(speed).toHaveAttribute("aria-disabled", "false");
  const before = snapshots;
  const samples = [];
  try {
    for (const target of ["priority", "ultrafast", "default"]) {
      await speed.click();
      await page.waitForFunction(
        (tier) =>
          document.querySelector(".fast-toggle")?.dataset.speed === tier,
        target,
        { timeout: 5000 },
      );
      samples.push(
        await page.evaluate(() => performance.now() - window.__receiptAt),
      );
    }
  } finally {
    releasePost();
  }
  await model.click();
  await page.locator(".reasoning-model").click();
  await page.getByRole("menuitemradio", { name: /Probe Model B/ }).click();
  await page.waitForFunction(() =>
    document
      .querySelector(".model-trigger")
      ?.textContent.includes("Probe Model B"),
  );
  samples.push(
    await page.evaluate(() => performance.now() - window.__receiptAt),
  );
  expect(sent).toBe(4);
  expect(polled).toBe(0);
  expect(snapshots).toBe(before);
  expect(Math.max(...samples)).toBeLessThan(500);
  console.log("SSE receipt to settings label (ms):", samples.map(Math.round));

  useSse = false;
  await page.keyboard.press("Escape");
  await speed.click();
  await expect(speed).toHaveAttribute("data-speed", "priority");
  expect(sent).toBe(5);
  expect(polled).toBe(1);

  const oldRevision = state.revision++;
  record.thread.name = "增量更新后的任务";
  await page.evaluate(
    ({ revision, generation, oldRevision, threadId, name }) =>
      window.__emit("monitor", {
        revision,
        generation,
        baseRevision: oldRevision,
        records: [],
        recordFields: { [threadId]: { thread: { name } } },
      }),
    {
      revision: state.revision,
      generation: state.generation,
      oldRevision,
      threadId,
      name: record.thread.name,
    },
  );
  await expect(page.getByText(record.thread.name).first()).toBeVisible();

  let releaseHistory;
  let requested = false;
  const loading = new Promise((resolve) => {
    releaseHistory = resolve;
  });
  await context.route(`**/turns/${activeTurn}/items*`, async (route) => {
    requested = true;
    await loading;
    return route.fulfill({ json: { data: [], nextCursor: null } });
  });
  record.turn = { id: activeTurn, status: "inProgress", items: [] };
  record.thread.status = { type: "active" };
  await broadcast();
  await expect.poll(() => requested).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__sources.length)).toBe(2);
  const item = page.locator('[data-item-id="live-reply"]');
  const emit = (value, sequence) =>
    page.evaluate(
      ({ value, sequence, threadId, activeTurn }) => {
        if (sequence === 200 && !window.__firstDeltaAt)
          window.__firstDeltaAt = performance.now();
        window.__emit(
          "message",
          {
            method: "item/agentMessage/delta",
            params: {
              threadId,
              turnId: activeTurn,
              itemId: "live-reply",
              delta: value,
            },
          },
          sequence,
        );
      },
      { value, sequence, threadId, activeTurn },
    );
  try {
    await emit("第一段正文", 200);
    await page.waitForFunction(() =>
      document
        .querySelector('[data-item-id="live-reply"]')
        ?.textContent.includes("第一段正文"),
    );
    const firstPaint = await page.evaluate(
      () => performance.now() - window.__firstDeltaAt,
    );
    console.log(
      "First SSE fragment to rendered text (ms):",
      Math.round(firstPaint),
    );
    await page.evaluate(() =>
      window.__sources
        .at(-1)
        .dispatchEvent(
          new MessageEvent("snapshot", { data: '{"reason":"cursor-expired"}' }),
        ),
    );
    await emit("重复片段", 200);
    await emit("，第二段正文", 201);
    await expect(item).toContainText("第一段正文，第二段正文");
    await expect(item).not.toContainText("重复片段");
    await page.evaluate(
      ({ threadId, activeTurn }) =>
        window.__emit(
          "message",
          {
            method: "item/completed",
            params: {
              threadId,
              turnId: activeTurn,
              item: {
                type: "agentMessage",
                id: "live-reply",
                text: "最终正文",
              },
            },
          },
          202,
        ),
      { threadId, activeTurn },
    );
    await expect(item).toHaveCount(1);
    await expect(item).toContainText("最终正文");
    expect(errors).toEqual([]);
  } finally {
    releaseHistory();
  }
  console.log(
    "Reply streamed before history, survived reconnect, and reconciled final text.",
  );

  const early = await browser.newContext({ ignoreHTTPSErrors: true });
  await install(early, state);
  await early.route(`**/api/threads/${threadId}/bootstrap`, (route) =>
    route.fulfill({
      json: {
        record,
        pendingRequests: [],
        generation: state.generation,
        connection: "connected",
      },
    }),
  );
  let modelReads = 0;
  await early.route(`**/api/threads/${threadId}/model-settings`, (route) => {
    modelReads++;
    return route.fulfill({ json: settings() });
  });
  let releaseMonitor;
  const heldMonitor = new Promise((resolve) => {
    releaseMonitor = resolve;
  });
  let monitorFinished = false;
  await early.route("**/api/monitor", async (route) => {
    await heldMonitor;
    await route.fallback();
    monitorFinished = true;
  });
  try {
    const opened = await early.newPage();
    await opened.goto(`${base}/?thread=${threadId}`);
    const modelEntry = opened.locator(".model-trigger");
    await expect(modelEntry).toBeEnabled();
    await expect(modelEntry).toHaveAttribute("aria-busy", "false");
    await expect
      .poll(() => opened.evaluate(() => window.__sources.length))
      .toBe(2);
    expect(modelReads).toBe(1);
    expect(monitorFinished).toBe(false);
    releaseMonitor();
    await expect.poll(() => monitorFinished).toBe(true);
    await expect(modelEntry).toBeEnabled();
    expect(modelReads).toBe(1);
    console.log(
      "Deep link opened its controls and text stream with the global snapshot held.",
    );
  } finally {
    releaseMonitor();
    await early.close();
  }
} finally {
  await browser.close();
}
