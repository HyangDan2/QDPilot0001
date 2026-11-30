// Client-side presentation. The snapshot determines all real incident
// lifecycles. Routine enemies exist only in this scene.

import { TAU, clamp, rand, LIMITS } from "./config.js";
import { floorPoint } from "./room.js";

export const ENEMY_STYLE = {
  slime: { color: "#7ef7ba", scale: 0.83, label: "", hp: 1 },
  drone: { color: "#73dafa", scale: 0.98, label: "", hp: 2 },
  issue: { color: "#ffc078", scale: 1.1, label: "이슈", zone: "development" },
  ci: { color: "#ff9aad", scale: 1.1, label: "CI 실패", zone: "development" },
  health: { color: "#ff9979", scale: 1.43, label: "시스템 장애", zone: "web" },
  heat: { color: "#ffb471", scale: 1.43, label: "발열 경보", zone: "cooling" },
};

const INCIDENT_TYPES = new Set(["incident_opened", "incident_resolved", "incident_dismissed"]);
const INCIDENT_KINDS = new Set(["issue", "ci", "health", "heat"]);
const MAX_VISIBLE_INCIDENTS = 8;

export function spawnDelay(requests) {
  const pressure = clamp(Math.log2(1 + Math.max(0, requests)) / 8, 0, 1);
  return rand(5 - pressure * 3, 10 - pressure * 5);
}

export class EncounterField {
  constructor() {
    this.enemies = [];
    this.incidents = new Map();
    this.resolutions = new Map();
    this.spawnTimer = null;
    this.previousZone = -1;
    this.combo = 0;
    this.comboTimer = 0;
    this.traffic = 0;
  }

  clearTransient(room) {
    this.enemies = [];
    this.resolutions.clear();
    this.spawnTimer = null;
    this.combo = 0;
    this.comboTimer = 0;
    this.sync(room);
  }

  setOperational(operational, requests) {
    const traffic = operational ? requests : 0;
    if (traffic > this.traffic && this.spawnTimer !== null) {
      this.spawnTimer = Math.min(this.spawnTimer, spawnDelay(traffic));
    }
    this.traffic = traffic;
    if (!operational) {
      this.enemies = this.enemies.filter((enemy) => !enemy.routine);
      this.spawnTimer = null;
      this.combo = 0;
      this.comboTimer = 0;
    }
  }

  setSnapshot(incidents, events, room) {
    const previous = this.incidents;
    this.incidents = new Map(incidents.filter((incident) => incident.active === true && incident.id != null
      && INCIDENT_KINDS.has(incident.kind)).map((incident) => [String(incident.id), incident.kind]));
    const latest = new Map();
    for (const event of events) {
      if (!INCIDENT_TYPES.has(event.type) || event.incidentId == null) continue;
      const id = String(event.incidentId);
      const earlier = latest.get(id);
      const knownKind = earlier ? earlier.activeKind : previous.get(id);
      const activeKind = event.type === "incident_opened" && INCIDENT_KINDS.has(event.kind) ? event.kind : null;
      latest.set(id, { event, knownKind, activeKind });
    }
    for (const [id, { event, knownKind }] of latest) {
      if (event.type !== "incident_resolved" || this.incidents.has(id)) {
        this.resolutions.delete(id);
      } else if (knownKind === event.kind && INCIDENT_KINDS.has(knownKind)
        && this.resolutions.size < LIMITS.encounters) {
        this.resolutions.set(id, event.kind);
      }
    }
    this.sync(room);
  }

  sync(room) {
    const keep = this.enemies.filter((enemy) => enemy.routine || (
      enemy.state === "hit" && !this.incidents.has(enemy.id)
    ));
    const used = new Set(keep.filter((enemy) => !enemy.routine).map((enemy) => enemy.id));
    const previous = new Map(this.enemies.filter((enemy) => !enemy.routine && enemy.state === "alive")
      .map((enemy) => [enemy.id, enemy]));
    let available = Math.min(
      MAX_VISIBLE_INCIDENTS - used.size,
      LIMITS.combat - keep.length,
    );
    for (const records of [this.resolutions, this.incidents]) {
      for (const [id, kind] of records) {
        if (available <= 0) break;
        if (used.has(id)) continue;
        const enemy = previous.get(id);
        keep.push(enemy?.kind === kind ? enemy : this.create(room, kind, id));
        used.add(id);
        available -= 1;
      }
    }
    for (const id of this.resolutions.keys()) {
      if (this.incidents.has(id)) this.resolutions.delete(id);
    }
    this.enemies = keep;
  }

  create(room, kind, id = null) {
    const style = ENEMY_STYLE[kind];
    const routine = id === null;
    if (routine) this.previousZone = (this.previousZone + 1 + Math.floor(rand(0, 3))) % room.facilities.length;
    const zone = routine ? room.facilities[this.previousZone].id : style.zone;
    const enemy = { id, kind, zone, routine, state: "alive", hp: style.hp || 1,
      dead: 0, phase: rand(0, TAU), age: 0, drift: rand(0.65, 1.3), bob: 0, dir: 1,
      offset: rand(-28, 28), anchor: null, x: 0, y: 0 };
    this.place(enemy, room);
    return enemy;
  }

  place(enemy, room) {
    const { approach, spawn } = room.facilities.find((zone) => zone.id === enemy.zone);
    // Themed worlds name a spawn point; the fitted room keeps its approach offset.
    const spot = spawn || { x: approach.x, y: approach.y + 14 };
    const spread = spawn ? 0.6 : 1;
    enemy.anchor = floorPoint(room, { x: spot.x + enemy.offset * spread, y: spot.y });
    Object.assign(enemy, enemy.anchor);
  }

  canAttack(enemy) {
    return this.enemies.includes(enemy) && enemy.state === "alive"
      && (enemy.routine || this.resolutions.has(enemy.id));
  }

  nextTarget(hero) {
    let nearest = null;
    let distance = Infinity;
    for (const enemy of this.enemies) {
      if (!this.canAttack(enemy)) continue;
      const score = Math.hypot(hero.x - enemy.x, hero.y - enemy.y) + (enemy.routine ? 240 : 0);
      if (score < distance) {
        nearest = enemy;
        distance = score;
      }
    }
    return nearest;
  }

  strike(enemy) {
    if (!this.canAttack(enemy)) return null;
    enemy.hp -= 1;
    const defeated = enemy.hp === 0;
    if (enemy.routine) {
      this.combo += 1;
      this.comboTimer = 4;
    } else {
      this.resolutions.delete(enemy.id);
    }
    if (defeated) {
      enemy.state = "hit";
      enemy.dead = 0;
    }
    return { defeated, combo: enemy.routine ? this.combo : 0 };
  }

  update(dt, room, operational) {
    this.comboTimer -= dt;
    if (this.comboTimer <= 0) this.combo = 0;
    let remove = false;
    for (const enemy of this.enemies) {
      if (enemy.state === "hit") {
        enemy.dead += dt;
        if (enemy.dead > 0.55) remove = true;
        continue;
      }
      enemy.age += dt;
      const phase = enemy.age * enemy.drift + enemy.phase;
      const radius = enemy.routine ? 22 : 7;
      const next = floorPoint(room, {
        x: enemy.anchor.x + Math.cos(phase) * radius,
        y: enemy.anchor.y + Math.sin(phase * 0.75) * radius * 0.56,
      });
      if (Math.abs(next.x - enemy.x) > 0.04) enemy.dir = next.x < enemy.x ? -1 : 1;
      Object.assign(enemy, next);
      enemy.bob = Math.sin(phase * 4) * (enemy.kind === "drone" ? 6 : 3);
    }
    if (remove) {
      this.enemies = this.enemies.filter((enemy) => enemy.state !== "hit" || enemy.dead <= 0.55);
      this.sync(room);
    }
    if (!operational) return;
    this.spawnTimer = (this.spawnTimer ?? spawnDelay(this.traffic)) - dt;
    if (this.spawnTimer > 0) return;
    if (this.enemies.length < LIMITS.combat && this.enemies.filter((enemy) => enemy.routine).length < LIMITS.routine) {
      const kind = this.traffic > 0 && Math.random() < 0.4 ? "drone" : "slime";
      this.enemies.push(this.create(room, kind));
    }
    this.spawnTimer = spawnDelay(this.traffic);
  }
}
