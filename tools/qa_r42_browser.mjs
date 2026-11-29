// One public/admin browser pass with a disposable world and a mock systemd controller.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)) : "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? join(tmpdir(), "idle-ops-r42-screenshots"));
const folder = await mkdtemp(join(tmpdir(), "idle-ops-r42-"));
const origin = "http://127.0.0.1:" + (process.env.QA_PORT ?? "8142");
const python = String.raw`
from pathlib import Path
import sys, time
from server.api import Server
from server.eternal import World
from server.r4_api import make_world_handler
from server.service_systemd import load_policy
from server.services import Services
from server.store import Store

w = World(Store(sys.argv[1], preserve_legacy=True), {})
policy = load_policy("tests/fixtures/r42-browser-services.json")
timer = "lab-metrics.timer"
live = {unit: {
    "state": "inactive" if unit == timer else "active", "enabled": True,
    "actualState": "inactive" if unit == timer else "active", "taskState": "inactive", "pairing": True,
    "lastAt": time.time() - 360, "result": "success", "nextAt": time.time() + 60,
} for unit in policy}
def observe(scope):
    return {unit: live[unit] for unit in scope}
def control(unit, action, recover):
    if action == "logs":
        return {"outcome": "success", "entries": [{"at": time.time(), "message": "Test-only manager output"}]}
    before = live[unit]["state"]
    live[unit] = {**live[unit], "state": "active", "actualState": "active"}
    return {"outcome": "success", "before": before, "after": "active"}
services = Services(w, policy, inspect=observe, control=control)
services.refresh()
handler = make_world_handler(w, services=services, public_root="static/public", static_root="static")
with Server(("127.0.0.1", int(sys.argv[2])), handler) as http:
    http.serve_forever()
`;
let server;
let chrome;
try {
  await mkdir(output, { recursive: true });
  server = spawn("python3", ["-c", python, join(folder, "world.sqlite3"), new URL(origin).port], { cwd: root });
  let ready = false;
  for (let i = 0; i < 50 && !ready; ++i) {
    ready = (await fetch(origin + "/idle-ops/").catch(() => null))?.ok;
    if (!ready) await setTimeout(80);
  }
  assert.ok(ready);
  chrome = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const errors = [];
  const mobile = await chrome.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobile.on("pageerror", (error) => errors.push(error.message));
  await mobile.goto(origin + "/idle-ops/");
  await mobile.locator("#sync").tap();
  await mobile.getByRole("dialog", { name: "연결 상태" }).waitFor();
  await mobile.getByText("전체 17 · 정상 16 · 비가동 1 · 장애 0 · 확인 불가 0").waitFor();
  assert.equal(await mobile.getByText("lab-metrics.timer").count(), 0);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth === innerWidth && document.documentElement.scrollHeight === innerHeight), true);
  await mobile.screenshot({ path: join(output, "public-390.png") });

  const desktop = await chrome.newPage({ viewport: { width: 1440, height: 950 }, colorScheme: "dark" });
  desktop.on("pageerror", (error) => errors.push(error.message));
  await desktop.route("**/auth/session", (route) => route.fulfill({ json: { authenticated: true, csrf: "test-only-csrf" } }));
  let executed = 0;
  await desktop.route("**/admin/idle-ops/**", async (route) => {
    const request = route.request();
    if (request.url().endsWith("/services/actions")) {
      assert.equal(request.headers()["x-csrf-token"], "test-only-csrf");
      executed += 1;
    }
    await route.continue({ headers: { ...request.headers(), "X-HD2Lab-User": "operator-qa", "X-HD2Lab-Role": "admiral" } });
  });
  await desktop.goto(origin + "/admin/idle-ops/");
  await desktop.getByRole("link", { name: "Services" }).click();
  const list = desktop.locator("#services-list");
  await list.getByText("lab-metrics.timer", { exact: true }).waitFor();
  await desktop.locator("#services-filter").selectOption("inactive");
  assert.equal(await list.locator("li").count(), 1);
  await list.getByRole("button", { name: "Start", exact: true }).click();
  const start = desktop.getByRole("dialog", { name: "Start 실행 확인" });
  await start.waitFor();
  assert.equal(executed, 0);
  await start.getByRole("button", { name: "실행" }).click();
  await desktop.locator("#services-filter").selectOption("");
  await desktop.locator("#services-history").getByText("Start · 성공").waitFor({ state: "attached" });
  assert.equal(executed, 1);
  const metrics = list.locator("li").filter({ hasText: "lab-metrics.timer" });
  await metrics.getByRole("button", { name: "Logs" }).click();
  await desktop.getByText("Test-only manager output", { exact: false }).waitFor();
  await desktop.getByRole("button", { name: "닫기", exact: true }).click();
  await desktop.getByRole("button", { name: "수동 갱신" }).click();
  await list.getByText("lab-metrics.timer", { exact: true }).waitFor();
  await desktop.locator("#services").evaluate((section) => section.scrollIntoView({ block: "start" }));
  await desktop.screenshot({ path: join(output, "admin-1440.png") });
  assert.deepEqual(errors, []);
  console.log("R4.2 browser PASS: public aggregate, admin filter and refresh, confirmation, CSRF token, audit and Logs");
} finally {
  if (chrome) await chrome.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
  await rm(folder, { recursive: true, force: true });
}
