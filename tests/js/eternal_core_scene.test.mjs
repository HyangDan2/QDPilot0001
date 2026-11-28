import assert from "node:assert/strict";
import test from "node:test";

import { WorldScene } from "../../static/public/assets/engine/scene.js";
import { HeroController } from "../../static/public/assets/engine/motion.js";
import { EncounterField, spawnDelay } from "../../static/public/assets/engine/combat.js";
import { canWalk, findRoute, layoutWorld } from "../../static/public/assets/engine/room.js";

globalThis.document = { hidden: false };

const healthIssue = { id: "system-core", kind: "health", active: true };
const githubIssue = { id: "issue-1", kind: "issue", active: true };

function event(id, type, incident = healthIssue) {
  return { id, type, incidentId: incident.id, kind: incident.kind };
}

function snapshot({ cursor = 1, incidents = [], events = [], status = "healthy", ...options } = {}) {
  const serverTime = Date.now() / 1000;
  return {
    version: 2, world: { level: 15, xp: 6400 }, cursor, incidents, events, serverTime,
    infrastructure: {
      health: { status, expiresAt: serverTime + 40 },
      traffic: { state: "live", requests: 0, expiresAt: serverTime + 90 },
    },
    ...options,
  };
}

function setup() {
  const scene = Object.assign(Object.create(WorldScene.prototype), {
    width: 390, height: 440, level: 1, health: "unknown", motion: true, skipEvents: true,
    eventCursor: 0, patrol: -1, time: 0, shake: 0, corePulse: 0, stats: {},
    combat: new EncounterField(),
    celebrations: new Map(),
    effects: {
      clear() {}, update() {}, particle() {}, slash() {},
      burst() {}, floatText() {}, ring() {}, particles: [],
    },
    render() {},
  });
  scene.room = layoutWorld(scene.width, scene.height);
  scene.hero = new HeroController(scene);
  scene.hero.reset();
  return scene;
}

function tick(scene, seconds = 4) {
  const states = new Set();
  for (let frame = 0; frame < seconds * 60; frame += 1) {
    scene.update(1 / 60);
    states.add(scene.hero.artState);
  }
  return states;
}

test("single room and all four facilities fit at 320px, with navigable alternate routes", () => {
  for (const [width, height] of [[320, 365], [390, 421], [1210, 620]]) {
    for (const [level, name] of [[1, "Outpost"], [5, "Research Lab"], [10, "Cyber Core"], [20, "Quantum Nexus"], [40, "Eternal Core"]]) {
      const room = layoutWorld(width, height, level);
      assert.equal(room.core.x, room.width / 2);
      assert.equal(room.stage.name, name);
      assert.ok(room.width * room.scale <= width + 0.01);
      assert.ok(room.height * room.scale <= height + 0.01);
      assert.deepEqual(room.facilities.map((zone) => zone.id), ["development", "web", "cooling", "storage"]);
      for (const start of [room.home, ...room.facilities.map((zone) => zone.approach)]) {
        for (const target of room.facilities.map((zone) => zone.approach)) {
          const route = findRoute(start, target, room);
          assert.equal(route.at(-1), target);
          let previous = start;
          for (const point of route) {
            assert.ok(canWalk(previous, point, room));
            previous = point;
          }
        }
      }
    }
  }
});

test("zero traffic permits routine combat only while healthy, in varied zones within caps", () => {
  const room = layoutWorld(390, 440);
  const combat = new EncounterField();
  for (let index = 0; index < 30; index += 1) {
    assert.ok(spawnDelay(0) >= 5 && spawnDelay(0) <= 10);
    assert.ok(spawnDelay(10000) >= 2 && spawnDelay(10000) <= 5);
  }
  combat.update(60, room, false);
  assert.equal(combat.enemies.length, 0);
  combat.setOperational(true, 0);
  for (let index = 0; index < 12; index += 1) combat.update(10, room, true);
  assert.equal(combat.enemies.length, 5);
  assert.ok(combat.enemies.every((enemy) => enemy.routine && enemy.kind === "slime"));
  assert.ok(new Set(combat.enemies.map((enemy) => enemy.zone)).size >= 2);

  const incidents = Array.from({ length: 25 }, (_, index) => ({ ...githubIssue, id: `issue-${index}` }));
  combat.setSnapshot(incidents, [], room);
  assert.equal(combat.enemies.length, 12);
  combat.setOperational(false, 0);
  assert.ok(combat.enemies.every((enemy) => !enemy.routine));
  assert.equal(combat.incidents.size, 25);
});

test("expired or unknown health removes routine enemies and retains confirmed incidents", () => {
  const scene = setup();
  scene.setSnapshot(snapshot({ incidents: [healthIssue] }));
  scene.combat.update(10, scene.room, true);
  assert.equal(scene.combat.enemies.filter((enemy) => enemy.routine).length, 1);
  scene.update(1 / 60, scene.healthDeadline + 1);
  assert.equal(scene.health, "stale");
  assert.deepEqual(scene.combat.enemies.map((enemy) => enemy.id), [healthIssue.id]);
  scene.setSnapshot(snapshot({ status: "unknown", incidents: [healthIssue] }), { animate: true });
  tick(scene, 12);
  assert.equal(scene.combat.enemies[0].state, "alive");
  assert.equal(scene.combat.resolutions.size, 0);
});

test("only a fresh identity and kind matched resolution triggers defeat and actual repair", () => {
  const scene = setup();
  scene.setSnapshot(snapshot({ cursor: 3, incidents: [healthIssue, githubIssue], status: "unhealthy" }));
  const system = scene.combat.enemies.find((enemy) => enemy.id === healthIssue.id);
  const issue = scene.combat.enemies.find((enemy) => enemy.id === githubIssue.id);
  tick(scene, 16);
  assert.equal(system.state, "alive");
  assert.equal(issue.state, "alive");
  scene.setSnapshot(snapshot({
    cursor: 4, incidents: [healthIssue, githubIssue], status: "unhealthy",
    events: [event(4, "incident_resolved", { ...healthIssue, id: "other" })],
  }), { animate: true });
  assert.equal(scene.combat.resolutions.size, 0);
  scene.setSnapshot(snapshot({
    cursor: 5, incidents: [githubIssue], status: "unhealthy", events: [event(5, "incident_resolved")],
  }), { animate: true });
  assert.equal(scene.combat.canAttack(system), true);
  assert.equal(scene.combat.canAttack(issue), false);
  const states = tick(scene, 9);
  assert.ok(states.has("attack"));
  assert.ok(states.has("repair"));
  assert.equal(system.state, "hit");
  assert.deepEqual(scene.combat.enemies.map((enemy) => enemy.id), [githubIssue.id]);
  assert.equal(scene.level, 15);
});

test("reopening cancels defeat and dismissal removes incident with no strike", () => {
  const scene = setup();
  const initial = snapshot({ incidents: [healthIssue], status: "unhealthy" });
  scene.setSnapshot(initial);
  scene.setSnapshot(snapshot({ cursor: 2, events: [event(2, "incident_resolved")], status: "unhealthy" }), { animate: true });
  const system = scene.combat.enemies[0];
  scene.setSnapshot(snapshot({
    cursor: 3, incidents: [healthIssue], events: [event(3, "incident_opened")], status: "unhealthy",
  }), { animate: true });
  tick(scene, 6);
  assert.equal(scene.combat.canAttack(system), false);
  assert.equal(system.state, "alive");
  scene.setSnapshot(snapshot({ cursor: 4, events: [event(4, "incident_dismissed")], status: "unhealthy" }), { animate: true });
  tick(scene, 6);
  assert.equal(scene.combat.enemies.length, 0);
  assert.equal(system.state, "alive");
});

test("snapshot recovery skips event replay and bounds confirmed resolution queues", () => {
  const scene = setup();
  const incidents = Array.from({ length: 20 }, (_, index) => ({ ...githubIssue, id: `issue-${index}` }));
  scene.setSnapshot(snapshot({ cursor: 2, incidents, status: "unhealthy" }));
  const events = incidents.map((incident, index) => event(index + 3, "incident_resolved", incident));
  scene.setSnapshot(snapshot({ cursor: 22, events, eventGap: true, status: "unhealthy" }), { animate: true });
  assert.equal(scene.combat.enemies.length, 0);
  scene.setSnapshot(snapshot({ cursor: 22, incidents, status: "unhealthy" }));
  const fresh = events.map((item) => ({ ...item, id: item.id + 20 }));
  scene.setSnapshot(snapshot({ cursor: 42, events: fresh, status: "unhealthy" }), { animate: true });
  assert.equal(scene.combat.resolutions.size, 6);
  assert.equal(scene.combat.enemies.length, 6);
});

test("routine hit frame drives local combos without mutating server snapshot", () => {
  const scene = setup();
  const input = snapshot();
  scene.setSnapshot(input);
  const drone = scene.combat.create(scene.room, "drone");
  scene.combat.enemies.push(drone);
  const hero = scene.hero;
  Object.assign(hero.hero, { x: drone.x, y: drone.y, target: { kind: "combat", ref: drone } });
  hero.startStrike();
  hero.update(0.17);
  assert.equal(drone.hp, 2);
  hero.update(0.25);
  assert.equal(drone.hp, 1);
  hero.update(0.5);
  tick(scene, 2);
  assert.equal(drone.state, "hit");
  assert.deepEqual(input.world, { level: 15, xp: 6400 });
});
