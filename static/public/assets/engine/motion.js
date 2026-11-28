// Hyangdani moves through room waypoints and uses the manifest's original
// facing, anchors and hit frame even on diagonal paths.

import { clamp, rand, MOTION } from "./config.js";
import { Animator, STATES } from "./animation.js";
import { canWalk, findRoute } from "./room.js";

export class HeroController {
  constructor(scene) {
    this.scene = scene;
    this.animator = new Animator("idle");
    this.oneshot = null;
    this.route = [];
    this.repath = 0;
    this.hero = { x: 0, y: 0, mode: "idle", timer: 1.2, dir: -1, target: null, impact: false, hop: 0, dust: 0 };
  }

  get artState() {
    // Historical art pose tools may select any of the six states directly.
    return this.oneshot?.state ?? (STATES[this.hero.mode] ? this.hero.mode : "idle");
  }

  setMode(mode) {
    this.hero.mode = mode;
    this.animator.play(mode, { restart: mode === "attack" });
  }

  playOnce(state) {
    if (!STATES[state] || this.oneshot) return;
    this.oneshot = { state, remaining: this.animator.duration(state) };
    this.animator.play(state, { restart: true });
  }

  reset() {
    this.oneshot = null;
    this.idle(0.9);
    Object.assign(this.hero, this.scene.heroSpot());
  }

  idle(seconds = 0.22) {
    this.hero.target = null;
    this.hero.timer = seconds;
    this.hero.hop = 0;
    this.route = [];
    this.setMode("idle");
  }

  beginTravel(target) {
    this.hero.target = target;
    this.repath = 0;
    this.route = [];
    this.setMode("run");
  }

  startStrike() {
    const hero = this.hero;
    const enemy = hero.target.ref;
    if (Math.abs(enemy.x - hero.x) > 2) hero.dir = enemy.x < hero.x ? -1 : 1;
    hero.impact = false;
    hero.hop = 0;
    this.setMode("attack");
  }

  update(dt) {
    this.animator.update(dt);
    const hero = this.hero;
    if (this.oneshot) {
      this.oneshot.remaining -= dt;
      if (this.oneshot.remaining <= 0) {
        this.oneshot = null;
        this.animator.play(hero.mode);
      }
      return;
    }
    if (hero.mode === "idle") {
      hero.timer -= dt;
      if (hero.timer <= 0) this.chooseTask();
    } else if (hero.mode === "run") {
      this.travel(dt);
    } else if (hero.mode === "attack") {
      if (!hero.impact && !this.scene.combat.canAttack(hero.target.ref)) {
        this.idle();
        return;
      }
      if (this.animator.consumeHit()) {
        hero.impact = true;
        this.scene.hitTarget(hero.target.ref);
      }
      if (this.animator.done) {
        if (this.scene.combat.canAttack(hero.target.ref)) {
          this.beginTravel(hero.target);
        } else {
          this.idle(0.12);
        }
      }
    } else if (hero.mode === "repair") {
      if (this.scene.combat.incidents.has(hero.target.id)) {
        this.idle();
        return;
      }
      hero.timer -= dt;
      if (hero.timer <= 0) {
        this.scene.effects.ring(hero.x, hero.y - 12, "#7ef7ba", 32);
        this.idle();
      }
    }
  }

  travel(dt) {
    const scene = this.scene;
    const hero = this.hero;
    const target = hero.target;
    const enemy = target.kind === "combat" ? target.ref : null;
    if ((enemy && !scene.combat.canAttack(enemy)) || (target.kind === "repair" && scene.combat.incidents.has(target.id))) {
      this.idle();
      return;
    }
    const finish = enemy || target.point;
    const reach = enemy ? MOTION.attackRange : 4;
    if (Math.hypot(finish.x - hero.x, finish.y - hero.y) <= reach && canWalk(hero, finish, scene.room)) {
      if (enemy) this.startStrike();
      else if (target.kind === "repair") {
        hero.hop = 0;
        hero.timer = this.animator.duration("repair") || MOTION.repairSeconds;
        this.setMode("repair");
      } else {
        this.idle(rand(0.5, 1.1));
      }
      return;
    }

    this.repath -= dt;
    if (!this.route.length || (enemy && this.repath <= 0)) {
      this.route = findRoute(hero, finish, scene.room);
      this.repath = 0.3;
    }
    const point = this.route[0];
    if (!point) {
      this.idle();
      return;
    }
    const dx = point.x - hero.x;
    const dy = point.y - hero.y;
    const distance = Math.hypot(dx, dy);
    const speed = scene.room.compact ? MOTION.speed * 0.84 : MOTION.speed;
    const fraction = distance > 0 ? clamp(speed * dt / distance, 0, 1) : 1;
    hero.x += dx * fraction;
    hero.y += dy * fraction;
    if (fraction === 1) this.route.shift();
    if (Math.abs(dx) > 2) hero.dir = dx < 0 ? -1 : 1;
    hero.hop = -Math.abs(Math.sin(scene.time * MOTION.hopHz)) * 4;
    hero.dust -= dt;
    if (hero.dust <= 0) {
      hero.dust = MOTION.dustHz;
      scene.effects.particle(hero.x - hero.dir * 8, hero.y, {
        vx: -hero.dir * rand(8, 20), vy: -12, size: 2.2, life: 0.35, color: "#778bb5", gravity: 20,
      });
    }
  }

  chooseTask() {
    const scene = this.scene;
    const repair = scene.repairJob;
    if (repair) {
      scene.repairJob = null;
      if (!scene.combat.incidents.has(repair.id)) {
        this.beginTravel({ kind: "repair", ...repair });
        return;
      }
    }
    const enemy = scene.combat.nextTarget(this.hero);
    this.beginTravel(enemy ? { kind: "combat", ref: enemy } : { kind: "patrol", point: scene.patrolPoint() });
  }
}
