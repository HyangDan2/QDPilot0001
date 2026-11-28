// Focused public R4.1 regression against the real viewer and a disposable demo DB.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)) : "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "idle-ops-r41-"));
const output = resolve(process.argv[2] ?? join(tmpdir(), "idle-ops-r41-screenshots"));
const port = process.env.QA_PORT ?? "8141";
const origin = `http://127.0.0.1:${port}`;
const url = `${origin}/idle-ops/?demo=1`;
const titles = { development: "개발", web: "웹 게이트", cooling: "전력·냉각", storage: "데이터 저장", core: "중앙 코어" };
const problems = [];

async function waitForLayout(page, viewport) {
  await page.waitForFunction(({ width, height }) => {
    const scene = window.qaScene;
    return innerWidth === width && innerHeight === height && scene?.loaded &&
      scene.width === scene.canvas.clientWidth && scene.height === scene.canvas.clientHeight &&
      document.querySelector(".facility").getBoundingClientRect().width > 0;
  }, viewport);
  const check = await page.evaluate(() => {
    const { width, height, room, library, canvas } = window.qaScene;
    const view = canvas.getBoundingClientRect();
    const root = document.documentElement;
    const theater = document.getElementById("theater").getBoundingClientRect();
    const badge = document.getElementById("sync").getBoundingClientRect();
    const heading = document.getElementById("theater-title").getBoundingClientRect();
    const fits = room.offsetX >= -0.01 && room.offsetY >= -0.01 &&
      room.offsetX + room.width * room.scale <= width + 0.01 &&
      room.offsetY + room.height * room.scale <= height + 0.01;
    return {
      fits, scroll: root.scrollHeight > innerHeight || root.scrollWidth > innerWidth,
      canvasFills: Math.abs(view.bottom - theater.bottom) <= 1.1 && height >= innerHeight * 0.55,
      badgeInline: badge.x > heading.x && badge.top < heading.bottom && heading.top < badge.bottom,
      art: library.artFor("idle").kind,
    };
  });
  assert.deepEqual(check, { fits: true, scroll: false, canvasFills: true, badgeInline: true, art: "atlas" });
  await page.evaluate(() => window.scrollTo(0, 500));
  assert.equal(await page.evaluate(() => scrollY), 0);
}

async function openPage(browser, viewport, mobile) {
  const page = await browser.newPage({
    viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
  });
  page.on("pageerror", (error) => problems.push(error.message));
  await page.route("**/assets/engine.js", async (route) => {
    const response = await route.fetch();
    const instrumented = (await response.text()) + `
      import { WorldScene as Scene } from "./engine/scene.js";
      const draw = Scene.prototype.render;
      Scene.prototype.render = function () {
        window.qaScene = this;
        if (this.hero.artState === "attack" && this.hero.hero.target?.ref?.routine) window.qaRoutineAttack = true;
        draw.call(this);
      };
    `;
    await route.fulfill({ response, body: instrumented });
  });
  await page.route("**/api/v1/state?demo=1", async (route) => {
    const response = await route.fetch();
    const demo = await response.json();
    const seed = demo.events[0];
    if (seed) {
      const earlier = Array.from({ length: 14 - demo.events.length }, (_, index) => ({
        ...seed, id: seed.id - index - 1, at: seed.at - index * 60, type: "commit",
      })).reverse();
      demo.events.unshift(...earlier);
    }
    demo.infrastructure.traffic.today = {
      date: "2026-11-28", coverage: "partial", pageViews: 120, requests: 320, downloads: 12,
    };
    await route.fulfill({ response, json: demo });
  });
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById("world-xp").textContent === "1,290");
  await waitForLayout(page, viewport);
  return page;
}

async function verifyDialog(page, title, mobile) {
  const dialog = page.getByRole("dialog", { name: title, exact: true });
  await dialog.waitFor({ state: "visible" });
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(Math.abs(box.x + box.width / 2 - viewport.width / 2) < 2, title);
  if (mobile) assert.ok(Math.abs(box.y + box.height - viewport.height) < 2, title);
  else assert.ok(Math.abs(box.y + box.height / 2 - viewport.height / 2) < 2, title);
  return dialog;
}

async function testFacilities(page, mobile) {
  const targets = await page.evaluate(() => {
    const { room, canvas } = window.qaScene;
    const view = canvas.getBoundingClientRect();
    const point = (x, y) => [view.left + room.offsetX + x * room.scale, view.top + room.offsetY + y * room.scale];
    return Object.fromEntries([
      ...room.facilities.map(({ id, x, y, w, h }) => [id, [point(x, y), point(x - w / 2 + 3, y + h / 2 - 3)]]),
      ["core", [point(room.core.x, room.core.y), point(room.core.x, room.core.y - room.core.radius - 20)]],
    ]);
  });
  for (const [id, [center, edge]] of Object.entries(targets)) {
    assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-room]")?.dataset.room, edge), id);
    if (mobile) await page.touchscreen.tap(...center);
    else await page.mouse.click(...center);
    const dialog = await verifyDialog(page, titles[id], mobile);
    assert.equal(await dialog.locator("section:visible").count(), 1);
    await dialog.getByRole("button", { name: "닫기" }).click();
    await dialog.waitFor({ state: "hidden" });
  }
  const empty = await page.locator("canvas").evaluate((element) => {
    const box = element.getBoundingClientRect();
    return [box.left + 2, box.top + 2];
  });
  if (mobile) await page.touchscreen.tap(...empty);
  else await page.mouse.click(...empty);
  assert.equal(await page.getByRole("dialog").count(), 0);
}

async function verifyDetailValues(page) {
  const details = [
    ["development", "detail-commit-xp", "1,280 XP"],
    ["web", "traffic-page-views", "32"],
    ["cooling", "resource-temperature", "45 °C"],
    ["storage", "resource-disk", "35%"],
    ["core", "detail-bonus", "×1"],
  ];
  for (const [key, field, value] of details) {
    await page.locator(`[data-room="${key}"]`).click();
    assert.equal(await page.locator("#" + field).innerText(), value);
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("dialog").count(), 0);
  }
}

let child;
let browser;
try {
  await mkdir(output, { recursive: true });
  const env = { ...process.env, IDLE_OPS_REPOSITORIES: "[]", IDLE_OPS_TELEMETRY_TOKENS: "{}" };
  delete env.IDLE_OPS_CONFIG;
  child = spawn("python3", ["-m", "server", "--port", port, "--db", join(scratch, "game.sqlite3"),
    "--public-root", "static/public"], { cwd: root, env, stdio: ["ignore", "ignore", "ignore"] });
  let ready = false;
  for (let attempt = 0; attempt < 50 && !ready; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Preview server failed to start");
    ready = (await fetch(url).catch(() => null))?.ok;
    if (!ready) await setTimeout(100);
  }
  assert.ok(ready, "Preview server readiness");
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const desktop = await openPage(browser, { width: 1440, height: 900 }, false);
  await testFacilities(desktop, false);
  await verifyDetailValues(desktop);
  await desktop.mouse.move(3, 3);
  await desktop.screenshot({ path: join(output, "desktop-1440.png") });
  await desktop.locator("#sync").focus();
  await desktop.keyboard.press("Enter");
  const sync = await verifyDialog(desktop, "연결 상태", false);
  assert.match(await desktop.locator("#last-sync").innerText(), /KST/);
  await desktop.keyboard.press("Escape");
  await sync.waitFor({ state: "hidden" });
  assert.equal(await desktop.evaluate(() => document.activeElement.id), "sync");
  await desktop.locator("#feed-button").click();
  const feed = await verifyDialog(desktop, "월드 기록", false);
  assert.ok(await feed.locator("li").count() > 0);
  await desktop.waitForFunction(() => window.qaRoutineAttack === true, null, { timeout: 25000 });
  assert.equal(await feed.isVisible(), true);
  const openingTime = await desktop.evaluate(() => window.qaScene.time);
  await desktop.waitForFunction((time) => window.qaScene.time > time + 0.2, openingTime);
  await desktop.mouse.click(4, 4);
  await feed.waitFor({ state: "hidden" });
  await desktop.locator("#motion-toggle").click();
  assert.equal(await desktop.evaluate(() => window.qaScene.raf), 0);
  await desktop.locator("#motion-toggle").click();
  await desktop.locator("#watch").click();
  await desktop.waitForFunction(() => document.getElementById("watch").getAttribute("aria-pressed") === "true");
  await desktop.locator('[data-room="core"]').click();
  await verifyDialog(desktop, "중앙 코어", false);
  await desktop.getByRole("button", { name: "닫기", exact: true }).click();
  await desktop.locator("#watch").click();

  for (const width of [320, 390]) {
    const height = width === 320 ? 740 : 844;
    const portrait = { width, height };
    const landscape = { width: height, height: width };
    const phone = await openPage(browser, portrait, true);
    await testFacilities(phone, true);
    await phone.screenshot({ path: join(output, `mobile-${width}.png`) });
    await phone.locator('[data-room="web"]').tap();
    const web = await verifyDialog(phone, titles.web, true);
    assert.equal(await web.locator("#traffic-page-views").innerText(), "32");
    assert.equal(await web.locator("#traffic-day-page-views").innerText(), "120");
    assert.match(await web.locator("#traffic-day-period").innerText(), /일부 구간 미관측/);
    if (width === 390) await phone.screenshot({ path: join(output, "mobile-390-sheet.png") });
    await phone.touchscreen.tap(4, 4);
    await web.waitFor({ state: "hidden" });
    await phone.setViewportSize(landscape);
    await waitForLayout(phone, landscape);
    await testFacilities(phone, true);
    await phone.locator("#feed-button").tap();
    const mobileFeed = await verifyDialog(phone, "월드 기록", true);
    const scroll = await mobileFeed.locator(".detail-body").evaluate((body) => {
      const before = body.scrollTop;
      body.scrollTop = body.scrollHeight;
      return [body.scrollTop > before, document.documentElement.scrollTop];
    });
    assert.deepEqual(scroll, [true, 0]);
    await mobileFeed.getByRole("button", { name: "닫기" }).tap();
    if (width === 390) await phone.screenshot({ path: join(output, "mobile-390-landscape.png") });
    await phone.setViewportSize(portrait);
    await waitForLayout(phone, portrait);
    await phone.close();
  }
  assert.deepEqual(problems, []);
  console.log("R4.1 browser PASS: 1440 desktop, 320/390 portrait and landscape, five Canvas targets, dialogs and live animation");
} finally {
  if (browser) await browser.close();
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
  await rm(scratch, { recursive: true, force: true });
}
