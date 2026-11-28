// R4 browser gate with the actual HTTP handler and disposable synthetic inputs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)) : "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] || join(tmpdir(), "idle-ops-r4-screenshots"));
const scratch = await mkdtemp(join(tmpdir(), "idle-ops-r4-browser-"));
const db = join(scratch, "game.sqlite3");
const sourceFile = join(scratch, "source.json");
const port = process.env.QA_PORT || "8124";
const origin = `http://127.0.0.1:${port}`;
const env = { ...process.env, IDLE_OPS_REPOSITORIES: JSON.stringify([
  { id: 1, name: "Public Fixture", repo: "fixture/public", refs: ["main"], publish: true },
  { id: 2, name: "Private Fixture", repo: "fixture/private", refs: ["private-ref"], publish: false },
]), IDLE_OPS_TELEMETRY_TOKENS: JSON.stringify({
  "qa-coder": { sha256: createHash("sha256").update(randomBytes(32)).digest("hex"), repository_ids: [1] },
}) };
for (const key of ["IDLE_OPS_CONFIG", "IDLE_OPS_GITHUB_WEBHOOK_SECRET", "IDLE_OPS_DISCOVERY"]) delete env[key];

const seedCode = `
import sys, time
from datetime import datetime, timezone
from server.eternal import World, emit, progress_events, scope_key
from server.r3_config import load
from server.store import Store
from server.telemetry import Scope
from server.twin import Twin

db, step = sys.argv[1:]
projects, tokens, _ = load()[:3]
store = Store(db)
now = time.time()
if step == "initial":
    legacy = Twin(store, projects, tokens)
    with legacy.transaction(write=True) as con:
        for repo, xp, run in ((1, 2000, 110), (2, 1300, 130)):
            con.execute("UPDATE twin_projects SET public_verified=?, observed_at=?, xp=?, run_commits=?, reboots=1, served=requested WHERE repo=?",
                        (int(repo == 1), now, xp, run, repo))
            con.executemany("INSERT INTO twin_commits VALUES(?,?,?)",
                            ((repo, format(index + 1, "040x"), 10) for index in range(xp // 10)))
    world = World(store, projects, tokens)
    with world.transaction(write=True) as con:
        con.execute("UPDATE r4_core SET healthy_seconds=108000 WHERE id=1")
        con.execute("INSERT INTO r4_uptime_awards VALUES(1,?,10)", (now,))
        con.execute("INSERT INTO r4_incidents VALUES('heat',1,NULL,0)")
        con.execute("INSERT INTO r4_recent_commits VALUES(1,?,?)", ("1".rjust(40, "0"), now))
        emit(con, now, "incident_opened", incident="infra-heat", source="heat")
        emit(con, now, "uptime_xp", amount=10)
        emit(con, now, "commit", repo=2, amount=123456)
    world.ingest_agent({
        "version":1, "event_id":"fixture-event", "agent_id":"qa-coder", "repository_id":1,
        "run_id":"fixture-run", "task_id":"fixture-task", "event_type":"testing",
        "sequence":1, "timestamp":datetime.now(timezone.utc).isoformat().replace("+00:00","Z"), "progress":42
    }, Scope("qa-coder", frozenset({1})), now)
else:
    world = World(store, projects, tokens)
    with world.transaction(write=True) as con:
        if step == "resolved":
            con.execute("UPDATE r4_incidents SET active=0 WHERE kind='heat'")
            emit(con, now, "incident_resolved", incident="infra-heat", source="heat")
        elif step == "evolve":
            key = con.execute("SELECT alias_key FROM twin_clock WHERE id=1").fetchone()[0]
            con.execute("UPDATE r4_repo_progress SET xp=3930 WHERE repo=1")
            progress_events(con, now, 2010, 3940, {1}, key, repo=1)
        elif step == "revoke":
            con.execute("UPDATE twin_projects SET public_verified=0 WHERE repo=1")
`;

const runCode = `
import json, sys, time
from pathlib import Path
from server.api import Server
from server.eternal import World
from server.r4_api import make_world_handler
from server.r3_config import load
from server.store import Store

class FixtureSource:
    def snapshot(self, now):
        sample = json.loads(Path(sys.argv[3]).read_text())
        health = sample["health"]
        health.update(observedAt=now-3, expiresAt=now+42)
        return {key: {"observedAt": now-3, **value} for key, value in sample.items()}

projects, tokens, _ = load()[:3]
world = World(Store(sys.argv[1]), projects, tokens)
world.sources = FixtureSource()
world.public_metrics = frozenset(("cpu", "ram", "disk", "temperature", "network"))
handler = make_world_handler(world, dev_user="qa-admin", dev_role="admiral",
                           static_root="static", public_root="static/public")
with Server(("127.0.0.1", int(sys.argv[2])), handler) as server:
    server.serve_forever()
`;

function seed(step) {
  execFileSync("python3", ["-c", seedCode, db, step], { cwd: root, env });
}

async function fixtureSource(health = "healthy", traffic = "live", requests = 0) {
  await writeFile(sourceFile, JSON.stringify({
    health: { status: health, hostUptime: 198765 },
    resources: { state: "live", cpu: 0, ram: 47.2, disk: 61.5, temperature: 46,
      network: { rxBytesPerSec: 16384, txBytesPerSec: 9216 } },
    traffic: { state: traffic, requests, pageViews: 0, downloads: 0, errors5xx: 0,
      bytes: requests === 0 ? 0 : 3145728, windowSeconds: 3600 },
  }));
}

async function state(mode = "") {
  const response = await fetch(`${origin}/idle-ops/api/v1/state${mode}`);
  assert.equal(response.status, 200);
  return response.json();
}

async function text(page, id, expected) {
  await page.waitForFunction(({ id, expected }) => document.getElementById(id).textContent.includes(expected), { id, expected });
}

async function noOverflow(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}

async function openWorld(browser, viewport, problems, reducedMotion = "no-preference") {
  const page = await browser.newPage({ viewport, deviceScaleFactor: reducedMotion === "reduce" ? 3 : 1, reducedMotion });
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") problems.push(message.text()); });
  page.on("response", (response) => { if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`); });
  await page.route("**/assets/engine.js", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()) + `
      import { WorldScene as Scene } from "./engine/scene.js";
      const render = Scene.prototype.render;
      Scene.prototype.render = function () {
        window.qaScene = this;
        window.qaMotionStates ??= new Set();
        window.qaMotionStates.add(this.hero.artState);
        if (this.combat.enemies.some(enemy => enemy.id === "infra-heat" && enemy.state === "hit")) window.qaHeatResolved = true;
        render.call(this);
      };
    `;
    await route.fulfill({ response, body });
  });
  await page.goto(`${origin}/idle-ops/?fps=1`);
  await page.waitForFunction(() => window.qaScene?.loaded && window.qaScene.room?.facilities.length === 4);
  await text(page, "sync-state", "연결됨");
  return page;
}

async function checkAdmin(browser, problems) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  page.on("pageerror", (error) => problems.push(error.message));
  const tokens = [];
  const attempts = [];
  await page.route("**/auth/session", (route) => {
    const token = tokens.length ? "qa-csrf-fresh" : "qa-csrf-expired";
    tokens.push(token);
    return route.fulfill({ json: { authenticated: true, csrf: token } });
  });
  await page.route("**/api/v1/actions", async (route) => {
    const token = route.request().headers()["x-csrf-token"];
    const body = route.request().postDataJSON();
    assert.deepEqual(body.action, { type: "reboot" });
    attempts.push([token, body.opId]);
    if (attempts.length === 1) return route.fulfill({ status: 403, json: { detail: "csrf" } });
    if (attempts.length === 2) {
      assert.equal((await route.fetch()).status(), 200);
      return route.abort("connectionreset");
    }
    return route.continue();
  });
  await page.goto(`${origin}/admin/idle-ops/`);
  await text(page, "sync-state", "연결됨");
  await text(page, "migration-status", "적용됨");
  await text(page, "commit-xp", "3,930 XP");
  await text(page, "uptime-xp", "10 XP");
  await text(page, "agent-list", "테스트 중 42%");
  await text(page, "repo-list", "Private Fixture");
  assert.equal(await page.locator("#reboot-project").count(), 0);
  assert.equal(await page.locator("#reboot-open").isEnabled(), true);
  await noOverflow(page);

  await page.evaluate(() => {
    const shell = document.createElement("hq-admin-shell");
    shell.style.cssText = "height:64px;display:block;flex:0 0 64px";
    document.body.prepend(shell);
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".topbar")).top === "64px");
  await page.evaluate(() => {
    document.querySelector("hq-admin-shell").remove();
    document.documentElement.style.removeProperty("--hq-shell-h");
  });
  await page.screenshot({ path: join(output, "admin-desktop.jpg"), quality: 86, fullPage: true });
  await page.locator("#reboot-open").click();
  await page.locator("#reboot-confirm").click();
  await page.locator("#resume-op").waitFor({ state: "visible" });
  await page.reload();
  await text(page, "world-reboots", "1");
  await text(page, "world-bonus", "×1.2");
  assert.equal(await page.locator("#reboot-open").isEnabled(), false);
  assert.equal(new Set(attempts.map(([, id]) => id)).size, 1);
  assert.deepEqual(attempts.map(([token]) => token), ["qa-csrf-expired", "qa-csrf-fresh", "qa-csrf-fresh"]);
  const responsePromise = page.waitForResponse("**/api/v1/reconcile");
  await page.getByRole("button", { name: "Public Fixture 동기화 요청" }).click();
  const reconciled = await responsePromise;
  assert.equal(reconciled.status(), 202);
  assert.equal(reconciled.request().headers()["x-csrf-token"], "qa-csrf-fresh");

  const mobile = await browser.newPage({ viewport: { width: 390, height: 840 } });
  mobile.on("pageerror", (error) => problems.push(error.message));
  await mobile.goto(`${origin}/admin/idle-ops/`);
  await text(mobile, "sync-state", "연결됨");
  await noOverflow(mobile);
  await mobile.screenshot({ path: join(output, "admin-mobile.jpg"), quality: 86, fullPage: true });
  await mobile.setViewportSize({ width: 320, height: 720 });
  await noOverflow(mobile);
}

let child;
let browser;
try {
  await mkdir(output, { recursive: true });
  await fixtureSource();
  seed("initial");
  child = spawn("python3", ["-c", runCode, db, port, sourceFile], { cwd: root, env, stdio: "inherit" });
  let initial;
  for (let attempt = 0; attempt < 75 && !initial; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Idle Ops did not start");
    initial = await state().catch(() => null);
    if (!initial) await sleep(100);
  }
  assert.equal(initial?.version, 2);
  assert.equal(initial.world.xp, 2010);
  assert.equal(initial.incidentCount, 1);
  assert.equal(initial.infrastructure.traffic.requests, 0);
  assert.equal(JSON.stringify(initial).includes("Private Fixture"), false);
  assert.equal(JSON.stringify(initial).includes("fixture-task"), false);
  assert.equal(initial.events.some((event) => event.amount === 123456), false);
  assert.equal((await state("?demo=1")).demo, true);
  assert.equal((await state()).world.xp, initial.world.xp);
  assert.equal((await fetch(`${origin}/idle-ops/api/v1/state`, { method: "POST" })).status, 405);

  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const problems = [];
  const desktop = await openWorld(browser, { width: 1440, height: 900 }, problems);
  await noOverflow(desktop);
  await text(desktop, "world-xp", "2,010");
  await text(desktop, "traffic-requests", "0");
  await text(desktop, "resource-cpu", "0%");
  await text(desktop, "incident-count", "1건");
  assert.equal(await desktop.locator("#project-filter,#rack-pages").count(), 0);
  await desktop.waitForFunction(() => window.qaScene.combat.enemies.some((enemy) => enemy.routine));
  assert.equal(await desktop.evaluate(() => window.qaHeatResolved === true), false);
  await desktop.screenshot({ path: join(output, "public-desktop.jpg"), quality: 88, fullPage: true });
  await desktop.locator("#watch").click();
  await desktop.waitForFunction(() => document.getElementById("watch").getAttribute("aria-pressed") === "true");
  await desktop.locator("#watch").click();

  const mobile = await openWorld(browser, { width: 390, height: 844 }, problems, "reduce");
  await noOverflow(mobile);
  assert.equal(await mobile.evaluate(() => window.qaScene.room.compact), true);
  assert.equal(await mobile.evaluate(() => window.qaScene.dpr), 2);
  assert.equal(await mobile.evaluate(() => window.qaScene.motion), false);
  assert.equal(await mobile.evaluate(() => window.qaScene.raf), 0);
  await mobile.screenshot({ path: join(output, "public-mobile.jpg"), quality: 88, fullPage: true });
  await mobile.setViewportSize({ width: 320, height: 740 });
  await noOverflow(mobile);

  await desktop.bringToFront();
  seed("resolved");
  await desktop.waitForFunction(() => window.qaHeatResolved === true);
  await text(desktop, "feed-list", "과열 해결 확인");
  seed("evolve");
  await text(desktop, "world-level", "40");
  const art = await desktop.waitForFunction(() => {
    const states = ["idle", "run", "repair", "attack", "install", "levelup"];
    const scene = window.qaScene;
    if (!states.every((state) => window.qaMotionStates.has(state) && scene.library.stateReady.has(state))) return false;
    return states.map((state) => [state, scene.library.artFor(state).kind]);
  }, null, { timeout: 30000 });
  const playback = await art.jsonValue();
  assert.ok(playback.every(([, kind]) => kind === "atlas"));

  await fixtureSource("unknown", "unknown", 99);
  await text(desktop, "service-status", "미관측");
  await text(desktop, "traffic-requests", "—");
  assert.notEqual(await desktop.locator("#host-uptime").innerText(), "—");
  assert.equal(await desktop.evaluate(() => window.qaScene.combat.enemies.filter((enemy) => enemy.routine).length), 0);
  await fixtureSource("stale", "stale", 17);
  await text(desktop, "traffic-freshness", "관측 지연");
  await text(desktop, "traffic-requests", "17");
  await checkAdmin(browser, problems);

  seed("revoke");
  await text(desktop, "world-xp", "10");
  await desktop.waitForFunction(() => !document.getElementById("feed-list").textContent.includes("월드 Reboot"));
  await desktop.goto(`${origin}/idle-ops/?demo=1`);
  await text(desktop, "sync-state", "데모 연결됨");
  assert.equal(await desktop.locator("#demo-badge").isVisible(), true);
  assert.equal((await state()).world.xp, 10);
  assert.deepEqual(problems, []);
  console.log(JSON.stringify({ desktop: "1440×900", mobile: ["390×844", "320×740"],
    playback, unknownAndZero: true, scopeRevocation: true, csrfAndRebootReplay: true, problems }));
} finally {
  if (browser) await browser.close();
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
  await rm(scratch, { recursive: true, force: true });
}
