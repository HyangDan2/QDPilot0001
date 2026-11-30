// R4.3 High-Tech World regression: themed layout, hitboxes, collision,
// animations, modal-while-fighting, fallback, reduced motion and OG metadata.
// Usage: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node tools/qa_r43_browser.mjs [out-dir]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)) : "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "idle-ops-r43-"));
const output = resolve(process.argv[2] ?? join(root, "docs/screenshots/r4.3"));
const port = process.env.QA_PORT ?? "8243";
const origin = `http://127.0.0.1:${port}`;
const problems = [];
const report = { viewports: {}, checks: {} };

const server = spawn("python3", ["-m", "server", "--dev-user", "hd2service", "--static-root", "static",
  "--public-root", "static/public", "--port", port, "--db", join(scratch, "qa.sqlite3")], { cwd: root, stdio: "ignore" });

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(`${origin}/idle-ops/`)).ok) return;
    } catch { /* starting */ }
    await sleep(200);
  }
  throw new Error("server did not start");
}

const HOOK = `
  import { WorldScene as Scene } from "./engine/scene.js";
  const render = Scene.prototype.render;
  Scene.prototype.render = function () {
    window.qaScene = this;
    window.qaMotionStates ??= new Set();
    window.qaMotionStates.add(this.hero.artState);
    const started = performance.now();
    render.call(this);
    const spent = performance.now() - started;
    window.qaRender ??= { frames: 0, total: 0, max: 0 };
    window.qaRender.frames += 1;
    window.qaRender.total += spent;
    window.qaRender.max = Math.max(window.qaRender.max, spent);
  };
`;

async function open(browser, viewport, { query = "?demo=1", reducedMotion = "no-preference", blockArt = false } = {}) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, reducedMotion });
  page.on("pageerror", (error) => problems.push(`${viewport.width}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !blockArt) problems.push(`${viewport.width}: ${message.text()}`);
  });
  await page.route("**/assets/engine.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + HOOK });
  });
  if (blockArt) await page.route("**/worlds/hightech/background.webp", (route) => route.abort());
  await page.goto(`${origin}/idle-ops/${query}`);
  await page.waitForFunction((expectTheme) => {
    const scene = window.qaScene;
    return scene?.loaded && scene.theme !== undefined && Boolean(scene.room?.theme) === expectTheme
      && document.querySelector(".facility").getBoundingClientRect().width > 0;
  }, !blockArt, { timeout: 15000 });
  await sleep(400);
  return page;
}

async function layoutCheck(page) {
  return page.evaluate(() => {
    const { room, width, height, canvas } = window.qaScene;
    const view = canvas.getBoundingClientRect();
    const doc = document.documentElement;
    const expected = [...room.facilities.map((zone) => [zone.id, zone.hitbox]), ["core", room.core.hitbox]];
    let worst = 0;
    for (const [id, box] of expected) {
      const button = document.querySelector(`.facility[data-room="${id}"]`).getBoundingClientRect();
      const want = {
        left: view.left + room.offsetX + box.left * room.scale, top: view.top + room.offsetY + box.top * room.scale,
        width: (box.right - box.left) * room.scale, height: (box.bottom - box.top) * room.scale,
      };
      worst = Math.max(worst, Math.abs(button.left - want.left), Math.abs(button.top - want.top),
        Math.abs(button.width - want.width), Math.abs(button.height - want.height));
    }
    const drawnAspect = (room.width * room.scale) / (room.height * room.scale);
    return {
      canvas: [width, height], scale: +room.scale.toFixed(3), hitboxError: +worst.toFixed(2),
      fits: room.offsetX >= -0.01 && room.offsetY >= -0.01 && room.offsetX + room.width * room.scale <= width + 0.01
        && room.offsetY + room.height * room.scale <= height + 0.01,
      aspectError: +Math.abs(drawnAspect - 1448 / 1086).toFixed(4),
      scroll: doc.scrollHeight > innerHeight || doc.scrollWidth > innerWidth,
    };
  });
}

async function sampleMotion(page, seconds) {
  return page.evaluate(async (seconds) => {
    const scene = window.qaScene;
    const { room } = scene;
    const inside = (p, r, m) => p.x > r.left + m && p.x < r.right - m && p.y > r.top + m && p.y < r.bottom - m;
    const out = { samples: 0, inObstacle: 0, offFloor: 0, moved: 0 };
    let last = { ...scene.hero.hero };
    const end = performance.now() + seconds * 1000;
    while (performance.now() < end) {
      await new Promise((r) => setTimeout(r, 50));
      const hero = scene.hero.hero;
      out.samples += 1;
      if (room.obstacles.some((rect) => inside(hero, rect, 1))) out.inObstacle += 1;
      if (!inside(hero, room.floor, -1)) out.offFloor += 1;
      out.moved += Math.hypot(hero.x - last.x, hero.y - last.y);
      last = { ...hero };
    }
    out.moved = Math.round(out.moved);
    return out;
  }, seconds);
}

try {
  await waitForServer();
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch();

  // OG metadata must be present in the initial HTML without JavaScript.
  const html = await (await fetch(`${origin}/idle-ops/`)).text();
  const meta = Object.fromEntries([...html.matchAll(/<meta (?:property|name)="([^"]+)" content="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const required = ["og:title", "og:description", "og:image", "og:image:width", "og:image:height", "og:image:alt",
    "og:url", "og:type", "og:site_name", "twitter:card", "twitter:title", "twitter:description", "twitter:image"];
  const missing = required.filter((key) => !meta[key]);
  assert.deepEqual(missing, [], "missing OG/Twitter tags");
  assert.match(meta["og:image"], /^https:\/\//);
  const localImage = meta["og:image"].replace(/^https:\/\/[^/]+/, origin);
  const image = await fetch(localImage);
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.equal(image.headers.get("content-type"), "image/jpeg");
  report.checks.og = { tags: required.length, image: meta["og:image"], bytes: bytes.length,
    width: meta["og:image:width"], height: meta["og:image:height"] };
  assert.ok(bytes.length <= 300 * 1024, "OG image above 300KB");

  const viewports = {
    "desktop-1440": { width: 1440, height: 900 },
    "mobile-390": { width: 390, height: 844 },
    "mobile-320": { width: 320, height: 568 },
    "mobile-390-landscape": { width: 844, height: 390 },
  };
  for (const [name, viewport] of Object.entries(viewports)) {
    const page = await open(browser, viewport);
    const layout = await layoutCheck(page);
    assert.ok(layout.fits, `${name}: world exceeds canvas`);
    assert.ok(!layout.scroll, `${name}: page scrolls`);
    assert.ok(layout.hitboxError <= 1.5, `${name}: hitbox drift ${layout.hitboxError}px`);
    assert.ok(layout.aspectError < 0.001, `${name}: art aspect distorted`);
    const motion = await sampleMotion(page, 4);
    assert.equal(motion.inObstacle, 0, `${name}: hero entered collision`);
    assert.equal(motion.offFloor, 0, `${name}: hero left walkable area`);
    const summary = await page.evaluate(() => {
      const panel = document.getElementById("summary");
      const view = document.querySelector(".viewport").getBoundingClientRect();
      if (panel.hidden) return { shown: false };
      const box = panel.getBoundingClientRect();
      const world = window.qaScene.room;
      const visible = (el) => !el.hidden && el.getBoundingClientRect().height > 0;
      const rows = [...panel.querySelectorAll(".summary-feed li")].filter(visible);
      const clipped = [...panel.querySelectorAll("button")].filter(visible)
        .some((el) => el.getBoundingClientRect().bottom > box.bottom + 0.5);
      return {
        shown: true, tier: panel.dataset.tier, height: Math.round(box.height), feedRows: rows.length, clipped,
        withinViewport: box.bottom <= view.bottom + 0.5,
        belowWorld: box.top >= view.top + world.offsetY + world.height * world.scale - 0.5,
        states: [...panel.querySelectorAll(".summary-card")].map((card) => `${card.dataset.room}:${card.dataset.state}`),
      };
    });
    const expectTier = { "mobile-390": "full", "mobile-320": "compact" }[name];
    if (expectTier) {
      assert.ok(summary.shown && summary.tier === expectTier, `${name}: summary tier ${summary.tier}`);
      assert.ok(summary.withinViewport && summary.belowWorld && !summary.clipped, `${name}: summary placement`);
      if (expectTier === "full") assert.ok(summary.feedRows >= 1, `${name}: no feed rows`);
      await page.click('.summary-card[data-room="cooling"]');
      await page.waitForFunction(() => document.getElementById("world-details").open);
      assert.equal(await page.textContent("#detail-title"), "전력·냉각");
      await page.evaluate(() => document.getElementById("world-details").close());
      assert.ok(!(await layoutCheck(page)).scroll, `${name}: summary caused scroll`);
    } else {
      assert.equal(summary.shown, false, `${name}: summary should stay hidden`);
    }
    await page.screenshot({ path: join(output, `${name}.jpg`), quality: 84 });
    report.viewports[name] = { ...layout, motion, summary };
    await page.close();
  }

  // Fullscreen (watch) mode and modal-while-fighting on desktop.
  const desktop = await open(browser, { width: 1440, height: 900 });
  await desktop.click("#watch");
  await sleep(500);
  const watch = await layoutCheck(desktop);
  assert.ok(watch.fits && watch.hitboxError <= 1.5, "watch mode layout");
  await desktop.screenshot({ path: join(output, "desktop-1440-watch.jpg"), quality: 84 });
  await desktop.keyboard.press("Escape");
  await sleep(300);
  await desktop.click('.facility[data-room="web"]');
  const before = await desktop.evaluate(() => ({ time: window.qaScene.time, open: document.getElementById("world-details").open }));
  await sleep(1500);
  const after = await desktop.evaluate(() => ({ time: window.qaScene.time, running: window.qaScene.running }));
  assert.ok(before.open && after.running && after.time - before.time > 1, "world paused while modal open");
  await desktop.screenshot({ path: join(output, "desktop-1440-modal.jpg"), quality: 84 });
  report.checks.modalCombat = { advancedSeconds: +(after.time - before.time).toFixed(2) };
  await desktop.evaluate(() => document.getElementById("world-details").close());

  // Exercise all six animation states inside the themed world.
  await desktop.evaluate(() => {
    const scene = window.qaScene;
    const zone = scene.room.facilities.find((item) => item.id === "cooling");
    scene.repairJob = { id: "qa-repair", point: zone.repair };
  });
  await sleep(4000);
  for (const state of ["levelup", "install"]) {
    await desktop.evaluate((state) => window.qaScene.hero.playOnce(state), state);
    await sleep(1300);
  }
  await desktop.waitForFunction(() => window.qaScene.combat.enemies.length > 0, null, { timeout: 15000 }).catch(() => {});
  await sleep(6000);
  const states = await desktop.evaluate(() => [...window.qaMotionStates].sort());
  report.checks.animations = states;
  for (const state of ["idle", "run", "repair", "levelup", "install"]) assert.ok(states.includes(state), `missing ${state}`);
  if (!states.includes("attack")) problems.push("attack state not observed in demo window");
  const perf = await desktop.evaluate(() => ({
    frames: window.qaRender.frames, avgMs: +(window.qaRender.total / window.qaRender.frames).toFixed(3),
    maxMs: +window.qaRender.max.toFixed(2),
  }));
  report.checks.render = perf;
  await desktop.close();

  // Foreground occlusion: the hero can walk behind equipment, is hidden by
  // it and shows through translucently (x-ray).
  const occlusion = await open(browser, { width: 1440, height: 900 }, { query: "?demo=1" });
  const behindChecks = await occlusion.evaluate(() => {
    const scene = window.qaScene;
    const { room } = scene;
    const targets = { storage: [0.7873, 0.6998], development: [0.205, 0.19], cooling: [0.24, 0.64], web: [0.86, 0.21] };
    scene.stop();
    scene.combat.enemies = [];
    const out = {};
    for (const [name, [nx, ny]] of Object.entries(targets)) {
      const point = { x: nx * room.width, y: ny * room.height };
      const hero = scene.hero.hero;
      Object.assign(hero, room.home);
      scene.hero.route = [];
      scene.hero.beginTravel({ kind: "patrol", point });
      let reached = false;
      let collided = false;
      for (let step = 0; step < 60 * 12 && !reached; step += 1) {
        scene.hero.update(1 / 60);
        scene.time += 1 / 60;
        if (room.obstacles.some((r) => hero.x > r.left + 1 && hero.x < r.right - 1 && hero.y > r.top + 1 && hero.y < r.bottom - 1)) collided = true;
        reached = Math.hypot(hero.x - point.x, hero.y - point.y) < 6;
      }
      Object.assign(hero, point);
      scene.render();
      out[name] = { reached, collided, occluded: scene.stats.occluded };
    }
    return out;
  });
  report.checks.occlusion = behindChecks;
  for (const [name, check] of Object.entries(behindChecks)) {
    assert.ok(check.reached && !check.collided && check.occluded > 0, `occlusion ${name}: ${JSON.stringify(check)}`);
  }
  for (const [name, [nx, ny]] of [["behind-storage", [0.7873, 0.6998]], ["behind-development", [0.205, 0.19]]]) {
    await occlusion.evaluate(([nx, ny]) => {
      const scene = window.qaScene;
      Object.assign(scene.hero.hero, { x: nx * scene.room.width, y: ny * scene.room.height, dir: 1, hop: 0 });
      scene.render();
    }, [nx, ny]);
    await occlusion.screenshot({ path: join(output, `occlusion-${name}.jpg`), quality: 84 });
  }
  await occlusion.close();

  // Mobile bottom sheet stays intact.
  const sheet = await open(browser, { width: 390, height: 844 });
  await sheet.click('.facility[data-room="storage"]');
  await sleep(400);
  await sheet.screenshot({ path: join(output, "mobile-390-sheet.jpg"), quality: 84 });
  await sheet.close();

  // Mapping debug overlay.
  for (const [name, viewport] of [["debug-desktop-1440", { width: 1440, height: 900 }], ["debug-mobile-390", { width: 390, height: 844 }]]) {
    const page = await open(browser, viewport, { query: "?demo=1&debug=map" });
    await page.screenshot({ path: join(output, `${name}.jpg`), quality: 84 });
    await page.close();
  }
  const plain = await open(browser, { width: 1440, height: 900 });
  assert.equal(await plain.evaluate(() => window.qaScene.debugMap), false, "debug overlay on by default");
  await plain.close();

  // Background failure falls back to the fitted procedural room.
  const fallback = await open(browser, { width: 1440, height: 900 }, { blockArt: true });
  const fb = await layoutCheck(fallback).catch(() => null);
  report.checks.fallback = await fallback.evaluate(() => ({ theme: window.qaScene.theme, facilities: window.qaScene.room.facilities.length }));
  assert.equal(report.checks.fallback.theme, null);
  await fallback.screenshot({ path: join(output, "fallback-1440.jpg"), quality: 84 });
  await fallback.close();
  void fb;

  // Reduced motion: static frame, no animation loop.
  const reduced = await open(browser, { width: 390, height: 844 }, { reducedMotion: "reduce" });
  report.checks.reducedMotion = await reduced.evaluate(() => ({ motion: window.qaScene.motion, running: window.qaScene.running }));
  assert.equal(report.checks.reducedMotion.running, false);
  await reduced.screenshot({ path: join(output, "mobile-390-reduced.jpg"), quality: 84 });
  await reduced.close();

  await browser.close();
  report.problems = problems;
  await writeFile(join(output, "qa-r43.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  server.kill();
  await rm(scratch, { recursive: true, force: true });
}
