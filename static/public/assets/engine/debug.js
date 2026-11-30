// Mapping debug overlay. Enabled only with ?debug=map; never on by default.

import { TAU } from "./config.js";
import { pointIn } from "./theme.js";

export function mapDebugEnabled(search = globalThis.location?.search || "") {
  return new URLSearchParams(search).get("debug") === "map";
}

const COLORS = {
  walkable: "#4dff9a", collision: "#ff5a6e", waypoint: "#ffe066", node: "#ffe06688",
  spawn: "#ff9f43", hitbox: "#43d8ff", repair: "#ff6bf1", anchor: "#ffffff", effect: "#ff9ff3", z: "#7f8cff", occluder: "#ffb547",
};

function rect(ctx, r, color, fill) {
  ctx.fillStyle = fill;
  ctx.strokeStyle = color;
  ctx.fillRect(r.left, r.top, r.right - r.left, r.bottom - r.top);
  ctx.strokeRect(r.left, r.top, r.right - r.left, r.bottom - r.top);
}

function dot(ctx, { x, y }, color, radius = 4) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, TAU);
  ctx.fill();
}

function cross(ctx, { x, y }, color, size = 6) {
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.moveTo(x - size, y - size);
  ctx.lineTo(x + size, y + size);
  ctx.moveTo(x + size, y - size);
  ctx.lineTo(x - size, y + size);
  ctx.stroke();
}

function effectPoints(room) {
  const fx = room.theme.effects;
  if (!fx) return [];
  const points = [];
  if (fx.core) points.push(fx.core.ring.center, fx.core.glow.center);
  if (fx.development) points.push(...fx.development.monitors.map(({ at }) => at), ...fx.development.status);
  if (fx.web) points.push(fx.web.portal.center);
  if (fx.cooling) points.push(...fx.cooling.fans.map(({ center }) => center), fx.cooling.coil.center);
  if (fx.storage) for (const rack of fx.storage.racks) points.push([rack.x, rack.top], [rack.x, rack.bottom]);
  for (const link of fx.links || []) points.push(...link.path);
  return points.map((point) => pointIn(room, point));
}

export function drawDebug(ctx, room, hero, enemies) {
  ctx.save();
  ctx.lineWidth = 1.5;
  ctx.setLineDash([]);
  rect(ctx, room.floor, COLORS.walkable, "#4dff9a14");
  for (const obstacle of room.obstacles) rect(ctx, obstacle, COLORS.collision, "#ff5a6e26");
  ctx.setLineDash([5, 4]);
  for (const zone of room.facilities) rect(ctx, zone.hitbox, COLORS.hitbox, "#43d8ff0d");
  rect(ctx, room.core.hitbox, COLORS.hitbox, "#43d8ff0d");
  for (const occluder of room.occluders || []) {
    ctx.setLineDash([]);
    ctx.strokeStyle = COLORS.occluder;
    ctx.fillStyle = "#ffb54714";
    ctx.beginPath();
    occluder.points.forEach(({ x, y }, index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = COLORS.z;
    ctx.beginPath();
    ctx.moveTo(occluder.bbox.left, occluder.baseline);
    ctx.lineTo(occluder.bbox.right, occluder.baseline);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  for (const node of room.corners) dot(ctx, node, COLORS.node, 2.5);
  for (const point of room.waypoints) dot(ctx, point, COLORS.waypoint, 4.5);
  for (const zone of room.facilities) {
    cross(ctx, zone.spawn, COLORS.spawn);
    ctx.strokeStyle = COLORS.repair;
    ctx.strokeRect(zone.repair.x - 5, zone.repair.y - 5, 10, 10);
  }
  cross(ctx, room.home, COLORS.spawn, 8);
  for (const point of effectPoints(room)) {
    ctx.strokeStyle = COLORS.effect;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 4, 0, TAU);
    ctx.stroke();
  }
  for (const enemy of enemies) dot(ctx, enemy, COLORS.spawn, 2.5);
  ctx.strokeStyle = COLORS.anchor;
  ctx.beginPath();
  ctx.moveTo(hero.x - 10, hero.y);
  ctx.lineTo(hero.x + 10, hero.y);
  ctx.moveTo(hero.x, hero.y - 10);
  ctx.lineTo(hero.x, hero.y + 4);
  ctx.stroke();
  ctx.restore();
}

export function drawDebugLegend(ctx) {
  const rows = [
    ["walkable", "이동 가능 영역"], ["collision", "충돌 영역"], ["waypoint", "Waypoint"],
    ["spawn", "Spawn"], ["hitbox", "Facility Hitbox"], ["repair", "Repair Point"],
    ["anchor", "캐릭터 Anchor"], ["effect", "Effect Point"], ["occluder", "전경 실루엣"], ["z", "깊이 기준선"],
  ];
  ctx.save();
  ctx.font = "600 11px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#06061599";
  ctx.fillRect(8, 8, 132, rows.length * 15 + 10);
  rows.forEach(([key, text], index) => {
    ctx.fillStyle = COLORS[key];
    ctx.fillRect(15, 18 + index * 15 - 4, 8, 8);
    ctx.fillStyle = "#e8e8f8";
    ctx.fillText(text, 29, 18 + index * 15);
  });
  ctx.restore();
}
