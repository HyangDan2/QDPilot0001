// A fitted overhead room. Coordinates are logical units shared by drawing
// and movement. The same room fits narrow and wide viewports.

import { TAU, clamp } from "./config.js";
import { hexAlpha, roundRect } from "./effects.js";

export const STAGES = [
  { level: 1, name: "Outpost", color: "#73c8ee" },
  { level: 5, name: "Research Lab", color: "#75e3bf" },
  { level: 10, name: "Cyber Core", color: "#a9a0ff" },
  { level: 20, name: "Quantum Nexus", color: "#e79cff" },
  { level: 40, name: "Eternal Core", color: "#f9c87b" },
];

const FACILITIES = [
  { id: "development", name: "개발", color: "#8dacf9", column: -1, row: -1 },
  { id: "web", name: "웹 게이트", color: "#60e7d8", column: 1, row: -1 },
  { id: "cooling", name: "전력·냉각", color: "#f4ad78", column: -1, row: 1 },
  { id: "storage", name: "데이터 저장", color: "#c9a2ff", column: 1, row: 1 },
];

export function layoutWorld(screenWidth, screenHeight, level = 1) {
  const compact = screenWidth / screenHeight < 1.15;
  const width = compact ? 460 : 840;
  const height = compact ? 560 : 510;
  const stage = STAGES.reduce((current, candidate) => level >= candidate.level ? candidate : current);
  const tier = STAGES.indexOf(stage);
  const core = { x: width / 2, y: height * 0.49, radius: compact ? 43 : 54 };
  const facilities = FACILITIES.map((facility) => {
    const x = width * (0.5 + facility.column * 0.285);
    const y = height * (0.5 + facility.row * 0.275);
    return { ...facility, x, y, w: compact ? 145 : 214, h: compact ? 104 : 96,
      approach: { x, y: y + (compact ? 56 : 50) } };
  });
  const scale = Math.min(screenWidth / width, screenHeight / height);
  const clearance = core.radius + 17;
  const obstacle = {
    left: core.x - clearance, right: core.x + clearance,
    top: core.y - clearance, bottom: core.y + clearance,
  };
  const obstacles = [obstacle, ...facilities.map(({ x, y, w, h }) => ({
    left: x - w * 0.38, right: x + w * 0.38, top: y - h * 0.28, bottom: y + h * 0.32,
  }))];
  const corners = obstacles.flatMap(({ left, right, top, bottom }) => [
    { x: left - 8, y: top - 8 }, { x: right + 8, y: top - 8 },
    { x: right + 8, y: bottom + 8 }, { x: left - 8, y: bottom + 8 },
  ]);
  const home = { x: core.x, y: obstacle.bottom + 23 };
  return { width, height, scale, compact, core, stage, tier, facilities, obstacles, corners, home,
    offsetX: (screenWidth - width * scale) / 2, offsetY: (screenHeight - height * scale) / 2 };
}

export function clearPath(start, end, obstacle) {
  let enter = 0;
  let exit = 1;
  for (const [axis, low, high] of [["x", obstacle.left, obstacle.right], ["y", obstacle.top, obstacle.bottom]]) {
    const delta = end[axis] - start[axis];
    if (Math.abs(delta) < 1e-6) {
      if (start[axis] < low || start[axis] > high) return true;
      continue;
    }
    const a = (low - start[axis]) / delta;
    const b = (high - start[axis]) / delta;
    enter = Math.max(enter, Math.min(a, b));
    exit = Math.min(exit, Math.max(a, b));
    if (enter > exit) return true;
  }
  return false;
}

export function canWalk(start, target, room) {
  return room.obstacles.every((obstacle) => clearPath(start, target, obstacle));
}

export function findRoute(start, target, room) {
  if (canWalk(start, target, room)) return [target];
  const nodes = [start, ...room.corners, target];
  const finish = nodes.length - 1;
  const costs = nodes.map(() => Infinity);
  const parent = nodes.map(() => -1);
  const visited = new Set();
  costs[0] = 0;
  while (visited.size < nodes.length) {
    let next = -1;
    for (let index = 0; index <= finish; index += 1) {
      if (!visited.has(index) && costs[index] < (next < 0 ? Infinity : costs[next])) next = index;
    }
    if (next === finish || next === -1) break;
    visited.add(next);
    for (let index = 1; index <= finish; index += 1) {
      if (visited.has(index) || !canWalk(nodes[next], nodes[index], room)) continue;
      const cost = costs[next] + Math.hypot(nodes[next].x - nodes[index].x, nodes[next].y - nodes[index].y);
      if (cost >= costs[index]) continue;
      costs[index] = cost;
      parent[index] = next;
    }
  }
  const route = [];
  for (let index = finish; parent[index] >= 0; index = parent[index]) route.unshift(nodes[index]);
  return route;
}

export function floorPoint(room, point) {
  const floor = room.floor || { left: 38, right: room.width - 38, top: 103, bottom: room.height - 32 };
  return { x: clamp(point.x, floor.left, floor.right), y: clamp(point.y, floor.top, floor.bottom) };
}

export class RoomPainter {
  constructor() {
    this.canvas = null;
    this.key = "";
  }

  draw(ctx, room, resolution) {
    const key = `${room.width}×${room.height}@${resolution.toFixed(2)}`;
    if (key !== this.key) {
      this.key = key;
      this.canvas = document.createElement("canvas");
      this.canvas.width = Math.max(1, Math.round(room.width * resolution));
      this.canvas.height = Math.max(1, Math.round(room.height * resolution));
      const background = this.canvas.getContext("2d");
      background.scale(this.canvas.width / room.width, this.canvas.height / room.height);
      paintFloor(background, room);
    }
    ctx.drawImage(this.canvas, 0, 0, room.width, room.height);
  }
}

function paintFloor(ctx, room) {
  const { core, width, height, facilities } = room;
  const glow = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, width * 0.56);
  glow.addColorStop(0, "#232540");
  glow.addColorStop(1, "#080d1b");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = "#3c48684a";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 10; x < width; x += 27) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let y = 10; y < height; y += 27) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();
  for (const facility of facilities) {
    const midX = facility.x + facility.column * -30;
    ctx.beginPath();
    ctx.moveTo(facility.x, facility.y + 4);
    ctx.lineTo(facility.x, core.y);
    ctx.lineTo(midX, core.y);
    ctx.lineTo(core.x, core.y);
    ctx.lineWidth = 26;
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#11172a";
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = hexAlpha(facility.color, 0.33);
    ctx.stroke();
  }
  ctx.strokeStyle = "#44608b66";
  ctx.lineWidth = 1.3;
  roundRect(ctx, 10, 10, width - 20, height - 20, 19);
  ctx.stroke();
}

function text(ctx, label, x, y, color, size, maxWidth) {
  ctx.fillStyle = color;
  ctx.font = `700 ${size}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x, y, maxWidth);
}

export function drawFacility(ctx, facility, tier, time) {
  const { x, y, w, h, color, id } = facility;
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = "#111b2cef";
  ctx.strokeStyle = hexAlpha(color, 0.55);
  ctx.lineWidth = 1.5;
  roundRect(ctx, -w / 2, -h / 2, w, h, 11);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = hexAlpha(color, 0.13 + tier * 0.018);
  roundRect(ctx, -w / 2 + 6, -h / 2 + 6, w - 12, h - 12, 8);
  ctx.fill();

  if (id === "development" || id === "storage") {
    const count = id === "development" ? 3 : 2;
    for (let index = 0; index < count; index += 1) {
      const center = (index - (count - 1) / 2) * 34;
      drawRack(ctx, center, -24, id === "storage" ? 29 : 25, 46, color, tier, time, index);
    }
  } else if (id === "web") {
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    roundRect(ctx, -39, -27, 78, 50, 19);
    ctx.stroke();
    ctx.fillStyle = "#12293b";
    roundRect(ctx, -30, -18, 60, 32, 13);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-19, -3);
    ctx.lineTo(15, -3);
    ctx.lineTo(8, -10);
    ctx.moveTo(15, -3);
    ctx.lineTo(8, 4);
    ctx.stroke();
  } else {
    for (const offset of [-24, 24]) {
      ctx.beginPath();
      ctx.arc(offset, -3, 15, 0, TAU);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();
      for (let blade = 0; blade < 4; blade += 1) {
        const angle = time * (1.2 + tier * 0.15) + blade * TAU / 4;
        ctx.beginPath();
        ctx.moveTo(offset, -3);
        ctx.lineTo(offset + Math.cos(angle) * 11, -3 + Math.sin(angle) * 11);
        ctx.lineTo(offset + Math.cos(angle + 0.8) * 9, -3 + Math.sin(angle + 0.8) * 9);
        ctx.fillStyle = color;
        ctx.fill();
      }
    }
  }
  ctx.fillStyle = hexAlpha(color, 0.25);
  for (let segment = 0; segment <= tier; segment += 1) {
    ctx.fillRect((segment - tier / 2) * 10 - 3, h / 2 - 5, 6, 2);
  }
  text(ctx, facility.name, 0, -h / 2 - 11, color, 17, w + 6);
  ctx.restore();
}

function drawRack(ctx, x, y, w, h, color, tier, time, seed) {
  ctx.fillStyle = "#131b2e";
  ctx.strokeStyle = hexAlpha(color, 0.72);
  ctx.lineWidth = 1;
  roundRect(ctx, x - w / 2, y, w, h, 5);
  ctx.fill();
  ctx.stroke();
  for (let row = 0; row < 3 + Math.floor(tier / 2); row += 1) {
    const at = y + 6 + row * 7;
    ctx.fillStyle = "#334767";
    ctx.fillRect(x - w / 2 + 3, at, w - 6, 4);
    ctx.fillStyle = Math.sin(time * 2 + row + seed) > -0.45 ? color : "#324159";
    ctx.fillRect(x + w / 2 - 8, at + 1, 3, 2);
  }
}

export function drawCore(ctx, room, time, health, pulse) {
  const { x, y, radius } = room.core;
  const { color, name } = room.stage;
  const active = health === "healthy";
  const signal = health === "unhealthy" ? "#ff947e" : color;
  ctx.save();
  ctx.translate(x, y);
  const glow = ctx.createRadialGradient(0, 0, 1, 0, 0, radius * 1.9);
  glow.addColorStop(0, hexAlpha(signal, active ? 0.45 : 0.22));
  glow.addColorStop(1, hexAlpha(signal, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(-radius * 2, -radius * 2, radius * 4, radius * 4);
  for (let ring = 0; ring < 2 + room.tier; ring += 1) {
    const ringRadius = radius * (0.56 + ring * 0.13) + pulse * 5;
    ctx.beginPath();
    ctx.arc(0, 0, ringRadius, time * (0.4 + ring * 0.16) + ring, time * (0.4 + ring * 0.16) + ring + TAU * 0.82);
    ctx.strokeStyle = hexAlpha(signal, (active ? 0.72 : 0.38) - ring * 0.035);
    ctx.lineWidth = ring === 0 ? 3 : 2;
    ctx.stroke();
  }
  const size = radius * (0.34 + room.tier * 0.032);
  ctx.beginPath();
  for (let point = 0; point < 6; point += 1) {
    const angle = point * TAU / 6 - TAU / 4;
    const px = Math.cos(angle) * size;
    const py = Math.sin(angle) * size;
    if (point === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = hexAlpha(signal, active ? 0.8 : 0.27);
  ctx.fill();
  ctx.strokeStyle = signal;
  ctx.lineWidth = 2;
  ctx.stroke();
  text(ctx, name, 0, -radius - 20, "#eaeafa", 21, room.width * 0.45);
  ctx.restore();
}
