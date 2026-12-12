import { chromium, expect } from "@playwright/test";
import { fixture, install, returnToOverview } from "./monitor-fixture.mjs";

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const state = fixture();
  state.pendingRequests = [];
  state.records[6].thread.collaborationMode = { mode: "plan" };
  const { calls } = await install(context, state);
  const page = await context.newPage();
  const button = page.locator(".plan-mode-button");
  const alert = page.locator(".plan-mode-error");
  const reads = [];
  let failures = 0;
  let httpError = false;
  await page.route(/\/(mode-settings|collaboration-modes)$/, (route) => {
    expect(route.request().method()).toBe("GET");
    reads.push(performance.now());
    if (failures > 0) {
      failures--;
      return route.abort("connectionreset");
    }
    if (httpError)
      return route.fulfill({ status: 409, json: { detail: "模式不可用" } });
    return route.fallback();
  });
  const focus = () =>
    page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.goto(
    (process.env.SAMAYA_UI_TEST_URL || "http://127.0.0.1:8788") +
      "/?thread=demo-6",
  );
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("计划");
  expect(reads).toHaveLength(1);

  // A burst of focus events starts one read. A shortcut during recovery must
  // never become a delayed write when the network returns.
  failures = 1;
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => failures).toBe(0);
  await expect(button).toHaveAttribute("aria-busy", "true");
  await expect(button).toHaveText("计划");
  await expect(alert).toHaveCount(0);
  await page.getByRole("textbox", { name: "补充当前任务" }).press("Shift+Tab");
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("计划");
  expect(reads).toHaveLength(3);
  expect(calls).toHaveLength(0);

  // Exhaust exactly three retries, retaining the last known mode.
  reads.length = 0;
  failures = 4;
  await focus();
  await expect(alert).toContainText("暂时无法读取模式", { timeout: 10000 });
  await expect(alert).not.toContainText("TypeError");
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("计划");
  expect(reads).toHaveLength(4);
  for (const [i, delay] of [500, 1500, 3000].entries())
    expect(reads[i + 1] - reads[i]).toBeGreaterThanOrEqual(delay - 25);
  await context.setOffline(true);
  await context.setOffline(false);
  await expect(alert).toHaveCount(0);
  await expect(button).toBeEnabled();
  expect(reads).toHaveLength(5);

  // A server response is not a dropped connection. Manual recovery stays available.
  httpError = true;
  await focus();
  await expect(alert).toContainText("模式不可用");
  await page.waitForTimeout(600);
  expect(reads).toHaveLength(6);
  httpError = false;
  await alert.getByRole("button", { name: "重新读取" }).click();
  await expect(button).toBeEnabled();
  await expect(alert).toHaveCount(0);
  expect(reads).toHaveLength(7);

  // Leaving a thread cancels its timer. New conversations use a different GET.
  failures = 1;
  await focus();
  await expect.poll(() => failures).toBe(0);
  await returnToOverview(page);
  await page.waitForTimeout(650);
  expect(reads).toHaveLength(8);
  const group = page.locator(
    '.overview-workspace[data-workspace="/demo/Laya"]',
  );
  if (!(await group.locator(".workspace-create").isVisible()))
    await group.locator(".workspace-toggle").click();
  failures = 1;
  await group.locator(".workspace-create").click();
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("默认");
  expect(reads).toHaveLength(10);
  expect(calls).toHaveLength(0);

  // Losing the response to a real shortcut must cause reads, never a second command.
  await page.goto(new URL("/?thread=demo-6", page.url()).href);
  await expect(button).toBeEnabled();
  const writes = [];
  await page.route("**/api/operations", (route) => {
    const { action, body } = route.request().postDataJSON();
    writes.push([action, body.command]);
    failures = 1;
    return route.abort("connectionreset");
  });
  const before = reads.length;
  await button.click();
  await expect.poll(() => reads.length).toBeGreaterThanOrEqual(before + 2);
  await expect(button).toHaveText("计划");
  await expect(alert).toHaveCount(0);
  await focus();
  await expect(button).toHaveAttribute("aria-busy", "false");
  expect(writes).toEqual([["command", "plan"]]);
  console.log(
    "Mode reads recovered without duplicating requests or writing operations",
  );
} finally {
  await browser.close();
}
