// Light and motion layered over equipment that the background already paints.
// Every overlay is driven by an observation; a source that is not observed
// stays dark and still instead of pretending to run.

import { TAU, clamp } from "./config.js";
import { hexAlpha, roundRect } from "./effects.js";
import { pointIn } from "./theme.js";

const UNOBSERVED = "#8c90a8";

// Which observation each facility reflects. "active" animates, "idle" is an
// observed quiet state (steady, dim), null is unobserved (no overlay).
export function facilityStates(env) {
  return {
    development: env.commits === null ? null : env.commits > 0 ? "active" : "idle",
    web: !env.trafficLive ? null : env.traffic > 0 ? "active" : "idle",
    cooling: env.resourcesLive ? "active" : null,
    storage: env.diskObserved ? "active" : null,
  };
}

function hash(value) {
  const x = Math.sin(value * 127.1) * 43758.5453;
  return x - Math.floor(x);
}

function glow(ctx, x, y, radius, color, alpha) {
  if (alpha <= 0 || radius <= 0) return;
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, hexAlpha(color, clamp(alpha, 0, 1)));
  gradient.addColorStop(1, hexAlpha(color, 0));
  ctx.fillStyle = gradient;
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

export function drawEnvironment(ctx, room, env, time, motion) {
  const fx = room.theme.effects;
  if (!fx) return;
  const states = facilityStates(env);
  const colors = Object.fromEntries(room.facilities.map((zone) => [zone.id, zone.color]));
  const world = room;
  ctx.save();
  ctx.globalCompositeOperation = "lighter";

  // Development: monitors brighten and scan with today's observed commits.
  if (fx.development && states.development) {
    const active = states.development === "active";
    fx.development.monitors.forEach(({ at, size }, index) => {
      const { x, y } = pointIn(world, at);
      const w = size[0] * world.width;
      const h = size[1] * world.height;
      const flicker = active ? 0.8 + 0.2 * Math.sin(time * 7.3 + index * 2.1) : 1;
      glow(ctx, x, y, w * 0.9, colors.development, (active ? 0.34 : 0.12) * flicker);
      if (active && motion) {
        const line = y - h / 2 + ((time * 0.6 + index * 0.33) % 1) * h;
        ctx.fillStyle = hexAlpha("#d9e6ff", 0.22);
        ctx.fillRect(x - w / 2, line, w, 1.2);
      }
    });
    fx.development.status.forEach((at, index) => {
      const { x, y } = pointIn(world, at);
      const on = !active || !motion || Math.sin(time * 3.2 + index * 1.7) > -0.2;
      glow(ctx, x, y, 5, active ? "#7ef7ba" : "#f9c87b", on ? 0.75 : 0.15);
    });
  }

  // Web gate: the portal swirls with live traffic; a live but quiet gate glows steadily.
  if (fx.web && states.web) {
    const { center, radius } = fx.web.portal;
    const { x, y } = pointIn(world, center);
    const r = radius * world.width;
    const active = states.web === "active";
    const rate = active ? clamp(Math.log10(env.traffic + 1) / 3, 0.15, 1) : 0;
    glow(ctx, x, y, r * 1.25, colors.web, active ? 0.18 + rate * 0.22 : 0.1);
    if (active) {
      ctx.lineWidth = 1.6;
      for (let arc = 0; arc < 3; arc += 1) {
        const start = (motion ? time * (1.1 + rate) : 0) + arc * TAU / 3;
        ctx.beginPath();
        ctx.ellipse(x, y, r * (0.55 + arc * 0.14), r * (0.55 + arc * 0.14), 0, start, start + 1.4);
        ctx.strokeStyle = hexAlpha("#bff8ff", 0.32 - arc * 0.06);
        ctx.stroke();
      }
      if (motion) {
        const count = Math.round(3 + rate * 7);
        for (let index = 0; index < count; index += 1) {
          const t = (time * (0.35 + rate * 0.4) + hash(index + 1)) % 1;
          const angle = hash(index + 9) * TAU;
          const distance = r * (1.5 - t * 1.3);
          glow(ctx, x + Math.cos(angle) * distance, y + Math.sin(angle) * distance * 0.8, 3.2,
            "#9ff6ff", 0.75 * Math.sin(t * Math.PI));
        }
      }
    }
  }

  // Power & cooling: fans turn and the coil breathes while resources are observed.
  if (fx.cooling && states.cooling) {
    const speed = 2.4 + clamp(env.cpu ?? 0, 0, 100) / 30;
    for (const { center, radius } of fx.cooling.fans) {
      const { x, y } = pointIn(world, center);
      const r = radius * world.width;
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = hexAlpha("#cfe6ff", 0.3);
      for (let blade = 0; blade < 3; blade += 1) {
        const angle = (motion ? time * speed : 0.4) + blade * TAU / 3;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + Math.cos(angle) * r * 0.8, y + Math.sin(angle) * r * 0.8);
        ctx.stroke();
      }
      glow(ctx, x, y, r * 0.55, "#7fc8ff", 0.2);
    }
    const { center, radius } = fx.cooling.coil;
    const { x, y } = pointIn(world, center);
    const breathe = motion ? 0.5 + 0.5 * Math.sin(time * 1.6) : 0.5;
    glow(ctx, x, y, radius * world.width * (1 + breathe * 0.15), colors.cooling, 0.12 + breathe * 0.12);
  }

  // Data storage: rack LEDs blink while the disk is observed.
  if (fx.storage && states.storage) {
    fx.storage.racks.forEach(({ x, top, bottom, rows }, rack) => {
      const px = x * world.width;
      for (let row = 0; row < rows; row += 1) {
        const py = (top + (bottom - top) * row / Math.max(1, rows - 1)) * world.height;
        const phase = motion ? Math.floor(time * (2 + hash(rack * 7 + row) * 4)) : 0;
        const on = hash(rack * 31 + row * 7 + phase) > 0.35;
        glow(ctx, px, py, 3.6, on ? "#d6a8ff" : "#7d5cbf", on ? 0.85 : 0.2);
      }
    });
  }

  // Facility → core data transfers, only for facilities with active observations.
  if (motion && fx.links) {
    for (const link of fx.links) {
      if (states[link.facility] !== "active") continue;
      const points = link.path.map((point) => pointIn(world, point));
      const color = colors[link.facility] || "#ffffff";
      for (let packet = 0; packet < 2; packet += 1) {
        const at = along(points, (time * 0.28 + packet * 0.5 + hash(link.facility.length)) % 1);
        glow(ctx, at.x, at.y, 6, color, 0.9);
      }
    }
  }
  ctx.restore();
}

function along(points, t) {
  const lengths = [];
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const length = Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
    lengths.push(length);
    total += length;
  }
  let remaining = t * total;
  for (let index = 0; index < lengths.length; index += 1) {
    if (remaining <= lengths[index]) {
      const f = lengths[index] ? remaining / lengths[index] : 0;
      return {
        x: points[index].x + (points[index + 1].x - points[index].x) * f,
        y: points[index].y + (points[index + 1].y - points[index].y) * f,
      };
    }
    remaining -= lengths[index];
  }
  return points[points.length - 1];
}

// The painted core gains rings, glow and a beam as the world levels up.
export function drawThemedCore(ctx, room, time, health, pulse) {
  const fx = room.theme.effects?.core;
  const { stage, tier, core } = room;
  const active = health === "healthy";
  const signal = health === "unhealthy" ? "#ff947e" : stage.color;
  const ring = fx?.ring || { rx: 0.086, squash: 0.36 };
  const center = fx ? pointIn(room, ring.center) : core;
  const crystal = core.crystal || core;
  const glowRadius = (fx?.glow?.radius ?? 0.06) * room.width;
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  const beat = 1 + 0.06 * Math.sin(time * 2.2);
  glow(ctx, crystal.x, crystal.y, glowRadius * (1 + pulse * 0.5) * beat, signal, active ? 0.42 : 0.16);
  if (active && tier >= 1) {
    const beam = ctx.createLinearGradient(0, crystal.y - glowRadius * (1.4 + tier * 0.3), 0, crystal.y);
    beam.addColorStop(0, hexAlpha(signal, 0));
    beam.addColorStop(1, hexAlpha(signal, 0.1 + tier * 0.04));
    ctx.fillStyle = beam;
    ctx.fillRect(crystal.x - 7 - tier, crystal.y - glowRadius * (1.4 + tier * 0.3), 14 + tier * 2, glowRadius * (1.4 + tier * 0.3));
  }
  const rx = ring.rx * room.width;
  for (let index = 0; index < 2 + tier; index += 1) {
    const radius = rx * (0.82 + index * 0.13) + pulse * 5;
    const start = time * (0.4 + index * 0.16) + index;
    ctx.beginPath();
    ctx.ellipse(center.x, center.y, radius, radius * ring.squash, 0, start, start + TAU * 0.7);
    ctx.strokeStyle = hexAlpha(signal, (active ? 0.5 : 0.22) - index * 0.03);
    ctx.lineWidth = index === 0 ? 2.4 : 1.6;
    ctx.stroke();
  }
  ctx.restore();
  label(ctx, stage.name, core.label.x, core.label.y, "#eaeafa", 17, true);
}

function label(ctx, text, x, y, color, size, observed) {
  ctx.save();
  ctx.font = `700 ${size}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const width = ctx.measureText(text).width + 16;
  const height = size + 9;
  ctx.fillStyle = "#0d0b1dcc";
  ctx.strokeStyle = hexAlpha(color, observed ? 0.6 : 0.35);
  ctx.lineWidth = 1;
  if (!observed) ctx.setLineDash([3, 3]);
  roundRect(ctx, x - width / 2, y - height / 2, width, height, 7);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fillText(text, x, y + 0.5);
  ctx.restore();
}

export function drawLabels(ctx, room, env) {
  const states = facilityStates(env);
  for (const zone of room.facilities) {
    const observed = states[zone.id] !== null;
    label(ctx, zone.name, zone.label.x, zone.label.y, observed ? zone.color : UNOBSERVED, 15, observed);
  }
}
