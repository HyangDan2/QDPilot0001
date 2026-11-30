// Fixed 60 Hz presentation with a fitted room, paused when hidden or reduced.

import { TAU, clamp, rand, LIMITS, MOTION } from "./config.js";
import { SpriteLibrary, flipFor } from "./sprites.js";
import { Effects, hexAlpha, roundRect } from "./effects.js";
import { HeroController } from "./motion.js";
import { EncounterField, ENEMY_STYLE } from "./combat.js";
import { RoomPainter, layoutWorld, drawCore, drawFacility, floorPoint } from "./room.js";
import { ThemePainter, loadTheme, layoutTheme } from "./theme.js";
import { drawEnvironment, drawThemedCore, drawLabels } from "./environment.js";
import { mapDebugEnabled, drawDebug, drawDebugLegend } from "./debug.js";

const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const HEALTH_STATES = new Set(["healthy", "unhealthy", "unknown", "stale"]);
const CELEBRATIONS = new Set(["install", "levelup", "uptime_xp", "reboot"]);
const MAX_CONFIRMATION_SECONDS = 45;

export class WorldScene {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.onLayout = options.onLayout;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.library = new SpriteLibrary();
    this.loaded = false;
    this.lowMotion = Boolean(options.lowMotion);
    this.motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.motion = !this.motionQuery.matches && !this.lowMotion;
    this.onMotionChange = () => this.setMotion(!this.motionQuery.matches && !this.lowMotion);
    this.motionQuery.addEventListener?.("change", this.onMotionChange);

    this.effects = new Effects();
    this.painter = new RoomPainter();
    this.themePainter = new ThemePainter();
    // undefined while loading, null when the themed world is unavailable
    // (the fitted procedural room is then the fallback).
    this.theme = options.theme === false ? null : undefined;
    this.debugMap = mapDebugEnabled();
    this.combat = new EncounterField();
    this.hero = new HeroController(this);
    this.animator = this.hero.animator;
    this.shades = new WeakMap();
    this.celebrations = new Map();
    this.repairJob = null;
    this.patrol = -1;

    this.level = 1;
    this.health = "unknown";
    this.healthDeadline = 0;
    this.trafficDeadline = 0;
    this.traffic = 0;
    this.trafficState = "unknown";
    this.commits = null;
    this.resourcesLive = false;
    this.resourcesDeadline = 0;
    this.cpu = null;
    this.diskObserved = false;
    this.demo = false;
    this.eventCursor = 0;
    this.skipEvents = true;
    this.corePulse = 0;
    this.shake = 0;
    this.time = 0;
    this.dpr = 1;
    this.width = 0;
    this.height = 0;
    this.raf = 0;
    this.last = 0;
    this.accumulator = 0;
    this.running = false;

    this.showFps = new URLSearchParams(window.location.search).has("fps");
    this.frameSamples = [];
    this.stats = { fps: 0, particles: 0, enemies: 0, routine: 0 };

    this.resize = this.resize.bind(this);
    this.frame = this.frame.bind(this);
    this.visibility = this.visibility.bind(this);
    this.resize();
    window.addEventListener("resize", this.resize);
    window.addEventListener("orientationchange", this.resize);
    document.addEventListener("visibilitychange", this.visibility);
    this.loadSprites();
    if (this.theme === undefined) this.loadWorldTheme();
    if (this.motion && !document.hidden) this.start();
  }

  get heroHeight() {
    return this.room.heroHeight ?? (this.room.compact ? 108 : 134);
  }

  layout(width, height, level) {
    return this.theme ? layoutTheme(this.theme, width, height, level) : layoutWorld(width, height, level);
  }

  async loadWorldTheme() {
    try {
      this.theme = await loadTheme();
    } catch (error) {
      console.warn("Idle Ops world theme unavailable; using the fitted room.", error);
      this.theme = null;
    }
    this.relayout();
  }

  relayout() {
    const previous = this.room;
    this.room = this.layout(this.width, this.height, this.level);
    this.onLayout?.(this.room);
    if (!previous || previous.compact !== this.room.compact || previous.theme !== this.room.theme) {
      this.hero.reset();
      for (const enemy of this.combat.enemies) this.combat.place(enemy, this.room);
      // Repair coordinates are local to the previous view size.
      this.repairJob = null;
    }
    this.render();
  }

  async loadSprites() {
    try {
      await this.library.load();
    } finally {
      this.animator.setSpecs(this.library.specs());
      this.loaded = true;
      this.render();
    }
  }

  setMotion(motion) {
    this.motion = Boolean(motion);
    if (!this.motion) {
      this.stop();
      this.clearTransient();
      this.skipEvents = true;
    } else if (!document.hidden) {
      this.start();
    }
    this.render();
  }

  start() {
    if (this.raf) return;
    this.running = true;
    this.last = performance.now();
    this.accumulator = 0;
    this.raf = requestAnimationFrame(this.frame);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  visibility() {
    if (document.hidden) {
      this.stop();
      this.clearTransient();
      this.skipEvents = true;
    } else {
      this.refreshFreshness();
      if (this.motion) this.start();
      this.render();
    }
  }

  resize() {
    const dpr = Math.min(LIMITS.dpr, window.devicePixelRatio || 1);
    const width = Math.max(1, this.canvas.clientWidth || window.innerWidth);
    const height = Math.max(1, this.canvas.clientHeight || window.innerHeight);
    if (width === this.width && height === this.height && dpr === this.dpr) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.relayout();
  }

  heroSpot() {
    return this.room.home;
  }

  patrolPoint() {
    // Alternating diagonal visits traverse the ring rather than pacing a row.
    this.patrol = (this.patrol + 1) % this.room.facilities.length;
    const order = [0, 3, 1, 2];
    const { approach } = this.room.facilities[order[this.patrol]];
    const jitter = this.room.patrolJitter;
    if (jitter) return floorPoint(this.room, { x: approach.x + rand(-jitter, jitter), y: approach.y + rand(0, jitter) });
    return floorPoint(this.room, { x: approach.x + rand(-23, 23), y: approach.y + rand(4, 25) });
  }

  clearTransient() {
    this.combat.clearTransient(this.room);
    this.celebrations.clear();
    this.repairJob = null;
    this.corePulse = 0;
    this.shake = 0;
    this.effects.clear();
    this.hero.reset();
  }

  setSnapshot(payload, { animate = false } = {}) {
    if (payload?.version !== 2) return;
    const reset = this.skipEvents || payload.cursorReset || payload.eventGap || this.demo !== Boolean(payload.demo);
    const level = Math.max(1, Number(payload.world?.level) || 1);
    if (level !== this.level) {
      this.level = level;
      this.room = this.layout(this.width, this.height, level);
    }
    if (reset || !animate) this.clearTransient();
    if (payload.cursorReset || this.demo !== Boolean(payload.demo)) this.eventCursor = 0;
    this.demo = Boolean(payload.demo);
    this.skipEvents = false;

    const clock = performance.now();
    const serverTime = Number(payload.serverTime) || Date.now() / 1000;
    const { health, traffic } = payload.infrastructure || {};
    this.health = HEALTH_STATES.has(health?.status) ? health.status : "unknown";
    this.healthDeadline = clock + this.freshnessSeconds(health, serverTime) * 1000;
    this.traffic = traffic?.state === "live" && Number.isFinite(traffic.requests) ? Math.max(0, traffic.requests) : 0;
    this.trafficDeadline = clock + this.freshnessSeconds(traffic, serverTime) * 1000;
    this.trafficState = traffic?.state === "live" ? "live" : "unknown";
    const commits = Number(payload.world?.todayEligibleCommits);
    this.commits = payload.world?.todayEligibleCommits == null || !Number.isFinite(commits) ? null : commits;
    const resources = payload.infrastructure?.resources;
    this.resourcesLive = resources?.state === "live";
    this.resourcesDeadline = clock + this.freshnessSeconds(resources, serverTime) * 1000;
    this.cpu = Number.isFinite(resources?.cpu) ? resources.cpu : null;
    this.diskObserved = this.resourcesLive && Number.isFinite(resources?.disk);
    this.refreshFreshness(clock);
    this.combat.setOperational(this.health === "healthy", this.traffic);

    const events = payload.events || [];
    const fresh = animate && !reset && this.motion && !document.hidden
      ? events.filter((event) => Number(event.id) > this.eventCursor).sort((a, b) => a.id - b.id) : [];
    this.combat.setSnapshot(payload.incidents || [], fresh, this.room);
    for (const event of fresh) {
      if (CELEBRATIONS.has(event.type)) this.celebrations.set(event.type, event);
    }
    this.eventCursor = Math.max(this.eventCursor, Number(payload.cursor) || 0);
    this.render();
  }

  freshnessSeconds(source, serverTime) {
    if (!Number.isFinite(source?.expiresAt)) return MAX_CONFIRMATION_SECONDS;
    return clamp(source.expiresAt - serverTime, 0, MAX_CONFIRMATION_SECONDS);
  }

  refreshFreshness(clock = performance.now()) {
    if ((this.health === "healthy" || this.health === "unhealthy") && clock >= this.healthDeadline) {
      this.health = "stale";
      this.combat.setOperational(false, 0);
      this.combat.sync(this.room);
    }
    if (this.traffic > 0 && clock >= this.trafficDeadline) {
      this.traffic = 0;
      this.combat.setOperational(this.health === "healthy", 0);
    }
    if (this.trafficState === "live" && clock >= this.trafficDeadline) this.trafficState = "stale";
    if (this.resourcesLive && clock >= this.resourcesDeadline) {
      this.resourcesLive = false;
      this.diskObserved = false;
    }
  }

  frame(timestamp) {
    if (!this.running || !this.motion) return;
    const delta = clamp((timestamp - this.last) / 1000 || 0, 0, 0.1);
    this.last = timestamp;
    this.accumulator += delta;
    const step = 1 / 60;
    let steps = 0;
    while (this.accumulator >= step && steps < 6) {
      this.update(step, timestamp);
      this.accumulator -= step;
      steps += 1;
    }
    this.sampleFps(delta);
    this.render();
    this.raf = requestAnimationFrame(this.frame);
  }

  sampleFps(delta) {
    if (!delta || !this.showFps) return;
    this.frameSamples.push(1 / delta);
    if (this.frameSamples.length > LIMITS.fpsWindow) this.frameSamples.shift();
    const total = this.frameSamples.reduce((sum, value) => sum + value, 0);
    this.stats.fps = Math.round(total / this.frameSamples.length);
  }

  update(dt, clock = performance.now()) {
    this.time += dt;
    this.refreshFreshness(clock);
    this.shake = Math.max(0, this.shake - dt * 19);
    this.corePulse = Math.max(0, this.corePulse - dt * 1.1);
    this.combat.update(dt, this.room, this.health === "healthy");
    this.playCelebration();
    this.hero.update(dt);
    this.effects.update(dt);
    this.stats.particles = this.effects.particles.length;
    this.stats.enemies = this.combat.enemies.length;
    this.stats.routine = this.combat.enemies.filter((enemy) => enemy.routine).length;
  }

  hitTarget(enemy) {
    const result = this.combat.strike(enemy);
    if (!result) return;
    const style = ENEMY_STYLE[enemy.kind];
    const x = enemy.x;
    const y = enemy.y - 15;
    this.effects.slash(x, y, this.hero.hero.dir);
    this.effects.burst(x, y, style.color, result.defeated ? 17 : 7, 110);
    this.effects.ring(x, y, style.color, result.defeated ? 51 : 32);
    this.shake = result.defeated ? 4 : 2;
    if (enemy.routine && result.combo > 1) {
      this.effects.floatText(x, y - 12, `콤보 ×${result.combo}`, style.color);
    } else if (!enemy.routine) {
      this.effects.floatText(x, y - 12, "해결 확인", style.color);
      if (enemy.kind === "health" || enemy.kind === "heat") {
        const { approach, repair } = this.room.facilities.find((zone) => zone.id === enemy.zone);
        this.repairJob = { id: enemy.id, point: repair || approach };
      }
    }
  }

  playCelebration() {
    if (!this.celebrations.size || this.hero.hero.mode === "attack" || this.hero.oneshot) return;
    const [kind, event] = this.celebrations.entries().next().value;
    this.celebrations.delete(kind);
    const { x, y } = this.room.core;
    this.corePulse = 1;
    this.effects.ring(x, y, this.room.stage.color, 80);
    if (kind === "levelup" || kind === "install") {
      this.hero.playOnce(kind);
      const label = kind === "levelup" ? `LEVEL ${event.level ?? this.level}` : this.room.stage.name;
      this.effects.floatText(x, y - 35, label, this.room.stage.color);
      this.effects.burst(x, y, this.room.stage.color, 18, 115);
    } else if (kind === "uptime_xp") {
      this.effects.floatText(x, y - 35, "가동 보상 +10 XP", "#7ef7ba");
    } else if (kind === "reboot") {
      this.effects.floatText(x, y - 35, "Reboot", this.room.stage.color);
    }
  }

  environment() {
    return {
      health: this.health, commits: this.commits, traffic: this.traffic,
      trafficLive: this.trafficState === "live", resourcesLive: this.resourcesLive,
      cpu: this.cpu, diskObserved: this.diskObserved,
    };
  }

  render() {
    const { ctx, room } = this;
    if (!room) return;
    ctx.fillStyle = "#080d1b";
    ctx.fillRect(0, 0, this.width, this.height);
    // Hold a blank frame while the themed world loads instead of flashing the fallback room.
    if (this.theme === undefined) return;
    if (room.theme) {
      this.renderThemed(ctx, room);
      return;
    }
    const shake = this.motion ? this.shake : 0;
    const time = this.motion ? this.time : 0;
    ctx.save();
    ctx.translate(room.offsetX, room.offsetY);
    ctx.scale(room.scale, room.scale);
    ctx.beginPath();
    ctx.rect(0, 0, room.width, room.height);
    ctx.clip();
    ctx.translate(shake ? rand(-shake, shake) : 0, shake ? rand(-shake, shake) : 0);
    this.painter.draw(ctx, room, Math.min(LIMITS.dpr, this.dpr * room.scale));

    const drawables = [
      ...room.facilities.map((zone) => ({ y: zone.y + zone.h / 2, draw: () => drawFacility(ctx, zone, room.tier, time) })),
      { y: room.core.y + room.core.radius, draw: () => drawCore(ctx, room, time, this.health, this.corePulse) },
      ...this.combat.enemies.map((enemy) => ({ y: enemy.y, draw: () => this.drawEnemy(ctx, enemy) })),
      { y: this.hero.hero.y, draw: () => this.drawHero(ctx) },
    ];
    drawables.sort((a, b) => a.y - b.y);
    for (const item of drawables) item.draw();
    this.effects.drawSlashes(ctx);
    this.effects.drawParticles(ctx);
    this.effects.drawRings(ctx);
    this.effects.drawTexts(ctx);
    ctx.restore();
    if (this.showFps) this.drawFps(ctx);
  }

  renderThemed(ctx, room) {
    const shake = this.motion ? this.shake : 0;
    const time = this.motion ? this.time : 0;
    const env = this.environment();
    this.themePainter.drawBackdrop(ctx, room, this.width, this.height, this.dpr);
    ctx.save();
    ctx.translate(room.offsetX, room.offsetY);
    ctx.scale(room.scale, room.scale);
    ctx.beginPath();
    ctx.rect(0, 0, room.width, room.height);
    ctx.clip();
    ctx.translate(shake ? rand(-shake, shake) : 0, shake ? rand(-shake, shake) : 0);
    this.themePainter.draw(ctx, room, Math.min(LIMITS.dpr, this.dpr * room.scale));
    drawEnvironment(ctx, room, env, time, this.motion);
    drawThemedCore(ctx, room, time, this.health, this.corePulse);
    // Actors and painted equipment share one depth order by ground line.
    // An occluder re-paints its equipment over actors standing behind it and
    // then shows the hidden part of those actors translucently (x-ray).
    const hero = this.hero.hero;
    const heroHeight = this.heroHeight;
    const actors = [
      ...this.combat.enemies.map((enemy) => {
        const size = (room.enemySize ?? 40) * ENEMY_STYLE[enemy.kind].scale;
        return { y: enemy.y, box: { left: enemy.x - size, right: enemy.x + size, top: enemy.y - size * 1.4, bottom: enemy.y + 4 },
          draw: () => this.drawEnemy(ctx, enemy) };
      }),
      { y: hero.y, box: { left: hero.x - heroHeight * 0.45, right: hero.x + heroHeight * 0.45, top: hero.y - heroHeight, bottom: hero.y + 6 },
        draw: () => this.drawHero(ctx) },
    ];
    const layers = [...actors, ...(room.occluders || []).map((occluder) => ({ y: occluder.baseline, occluder }))];
    layers.sort((a, b) => a.y - b.y);
    this.stats.occluded = 0;
    for (const layer of layers) {
      if (!layer.occluder) {
        layer.draw();
        continue;
      }
      const { occluder } = layer;
      const behind = actors.filter((actor) => actor.y < occluder.baseline && overlaps(actor.box, occluder.bbox));
      if (behind.length) this.drawOccluder(ctx, room, occluder, behind, env, time);
    }
    if (room.theme.foreground) ctx.drawImage(room.theme.foreground, 0, 0, room.width, room.height);
    this.effects.drawSlashes(ctx);
    this.effects.drawParticles(ctx);
    this.effects.drawRings(ctx);
    this.effects.drawTexts(ctx);
    drawLabels(ctx, room, env);
    if (this.debugMap) drawDebug(ctx, room, this.hero.hero, this.combat.enemies);
    ctx.restore();
    if (this.debugMap) drawDebugLegend(ctx);
    if (this.showFps) this.drawFps(ctx);
  }

  drawOccluder(ctx, room, occluder, behind, env, time) {
    ctx.save();
    ctx.beginPath();
    occluder.points.forEach(({ x, y }, index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.clip();
    this.themePainter.drawRegion(ctx, room, occluder.bbox);
    drawEnvironment(ctx, room, env, time, this.motion);
    if (occluder.facility === "core") drawThemedCore(ctx, room, time, this.health, this.corePulse);
    ctx.globalAlpha = room.xray.alpha;
    for (const actor of behind) actor.draw();
    ctx.restore();
    this.stats.occluded += behind.length;
  }

  drawEnemy(ctx, enemy) {
    const style = ENEMY_STYLE[enemy.kind];
    const size = (this.room.enemySize ?? (this.room.compact ? 34 : 45)) * style.scale;
    const hit = enemy.state === "hit";
    const art = this.library.bugArt(hit ? "hit" : "alive");
    const flip = flipFor(art?.facing || "left", enemy.dir);
    ctx.save();
    ctx.globalAlpha = hit ? clamp(1 - enemy.dead / 0.55, 0, 1) : 1;
    ctx.translate(enemy.x, enemy.y + enemy.bob);
    this.shadow(ctx, size * 0.42);
    ctx.strokeStyle = hexAlpha(style.color, enemy.routine ? 0.48 : 0.9);
    ctx.lineWidth = enemy.routine ? 1.5 : 2.5;
    ctx.beginPath();
    ctx.ellipse(0, 0, size * 0.44, size * 0.16, 0, 0, TAU);
    ctx.stroke();
    const rect = art?.rect(0);
    if (rect?.image && rect.sw > 0 && rect.sh > 0) {
      const width = rect.sw * size / rect.sh;
      ctx.save();
      if (hit) ctx.rotate(-0.25 * flip);
      ctx.scale(flip, 1);
      ctx.drawImage(this.tintedEnemy(rect, style.color), -width / 2, -size, width, size);
      ctx.restore();
    } else {
      this.drawFallbackBug(ctx, size, flip, style.color);
    }
    if (style.label) {
      ctx.font = "700 14px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const labelWidth = ctx.measureText(style.label).width + 12;
      ctx.fillStyle = "#131827";
      roundRect(ctx, -labelWidth / 2, -size - 13, labelWidth, 17, 6);
      ctx.fill();
      ctx.fillStyle = style.color;
      ctx.fillText(style.label, 0, -size - 5);
    }
    ctx.restore();
  }

  tintedEnemy(rect, color) {
    let shades = this.shades.get(rect.image);
    if (!shades) {
      shades = new Map();
      this.shades.set(rect.image, shades);
    }
    if (!shades.has(color)) {
      const tint = document.createElement("canvas");
      tint.width = Math.min(110, rect.sw);
      tint.height = Math.max(1, Math.round(rect.sh * tint.width / rect.sw));
      const ctx = tint.getContext("2d");
      ctx.drawImage(rect.image, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, tint.width, tint.height);
      ctx.globalCompositeOperation = "source-atop";
      ctx.globalAlpha = 0.24;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, tint.width, tint.height);
      shades.set(color, tint);
    }
    return shades.get(color);
  }

  drawHero(ctx) {
    const hero = this.hero.hero;
    const state = this.hero.artState;
    const height = this.heroHeight;
    const bob = state === "idle" && this.motion ? Math.sin(this.time * 2.4) * 2.5 : 0;
    const art = this.library.artFor(state);
    ctx.save();
    ctx.translate(hero.x, hero.y + (hero.hop || 0) + bob);
    this.shadow(ctx, height * 0.2);
    const frame = art ? this.animator.frameIndex() % Math.max(1, art.frames) : 0;
    const rect = art?.rect(frame);
    if (rect?.image && rect.sw > 0 && rect.sh > 0) {
      const drawW = rect.sw * (height / rect.sh);
      const [ax, ay] = art.anchorAt(frame);
      // Art faces its declared direction; mirror only when moving the other way.
      const flip = flipFor(art.facing, hero.dir);
      let lunge = 0;
      let tilt = 0;
      if (state === "attack") {
        const duration = this.animator.duration("attack") || MOTION.attackSeconds;
        const progress = clamp(this.animator.elapsed / duration, 0, 1);
        lunge = Math.sin(progress * Math.PI) * (hero.target?.ref?.kind === "drone" ? 24 : 17) * hero.dir;
        tilt = Math.sin(progress * Math.PI) * 0.1 * hero.dir;
      }
      ctx.translate(lunge, 0);
      ctx.rotate(tilt);
      ctx.scale(flip, 1);
      ctx.drawImage(
        rect.image,
        rect.sx, rect.sy, rect.sw, rect.sh,
        -drawW * ax, -height * ay, drawW, height,
      );
    } else {
      this.drawFallbackHero(ctx, height, hero.dir);
    }
    ctx.restore();
  }

  drawFallbackHero(ctx, height, dir) {
    const s = height / 220;
    ctx.save();
    // The procedural stand-in faces right, like the shipped hero art.
    ctx.scale(dir < 0 ? -1 : 1, 1);
    ctx.fillStyle = "#e9e7ff";
    roundRect(ctx, -s * 22, -s * 92, s * 44, s * 84, s * 12);
    ctx.fill();
    ctx.fillStyle = "#f4f2ff";
    ctx.beginPath();
    ctx.arc(0, -s * 118, s * 26, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#c9c4ee";
    ctx.beginPath();
    ctx.arc(-s * 18, -s * 132, s * 14, 0, TAU);
    ctx.arc(s * 18, -s * 132, s * 14, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#1a1830";
    ctx.beginPath();
    ctx.arc(-s * 8, -s * 118, s * 3, 0, TAU);
    ctx.arc(s * 8, -s * 118, s * 3, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#8b6bff";
    ctx.fillRect(s * 34, -s * 70, s * 12, s * 54);
    ctx.fillRect(s * 26, -s * 76, s * 26, s * 14);
    ctx.restore();
  }

  drawFallbackBug(ctx, size, flip, color) {
    ctx.save();
    ctx.scale(flip, 1);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(0, -size * 0.4, size * 0.36, size * 0.4, 0, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#ffd166";
    ctx.beginPath();
    ctx.arc(-size * 0.1, -size * 0.5, size * 0.06, 0, TAU);
    ctx.arc(size * 0.12, -size * 0.5, size * 0.06, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  shadow(ctx, radius) {
    const gradient = ctx.createRadialGradient(0, 0, 1, 0, 0, radius);
    gradient.addColorStop(0, "rgba(0,0,0,0.5)");
    gradient.addColorStop(1, "rgba(0,0,0,0)");
    ctx.save();
    ctx.scale(1, 0.28);
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  drawFps(ctx) {
    const text = `${this.stats.fps} FPS · ${this.stats.particles}p · ${this.stats.enemies}e`;
    ctx.save();
    ctx.font = '700 11px ui-monospace, monospace';
    const w = ctx.measureText(text).width + 14;
    ctx.fillStyle = "rgba(6, 6, 16, 0.8)";
    roundRect(ctx, (this.width - w) / 2, 9, w, 22, 6);
    ctx.fill();
    ctx.fillStyle = "#9ef7c4";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, this.width / 2, 20);
    ctx.restore();
  }

  destroy() {
    this.stop();
    window.removeEventListener("resize", this.resize);
    window.removeEventListener("orientationchange", this.resize);
    document.removeEventListener("visibilitychange", this.visibility);
    this.motionQuery.removeEventListener?.("change", this.onMotionChange);
  }
}
