// Data-driven world themes. A theme is a painted background plus a map
// manifest of normalized (0..1) coordinates. layoutTheme() turns it into the
// same room object layoutWorld() produces, so movement, combat and the DOM
// hitboxes keep a single world-to-screen transform.

import { STAGES } from "./room.js";

export const DEFAULT_THEME = "hightech";
const THEMES = new URL("../worlds/", import.meta.url);
const LOAD_TIMEOUT_MS = 6000;
export const SUMMARY_MIN = 120;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`image failed: ${url}`));
    image.src = url;
  });
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`manifest ${response.status}: ${url}`);
  return response.json();
}

export async function loadTheme(id = DEFAULT_THEME) {
  const base = new URL(`${id}/`, THEMES);
  const work = (async () => {
    const [map, effects] = await Promise.all([
      fetchJson(new URL("map.json", base)),
      fetchJson(new URL("effects.json", base)).catch(() => null),
    ]);
    if (map?.version !== 1 || !map.image?.background) throw new Error("unsupported map manifest");
    const [background, foreground] = await Promise.all([
      loadImage(new URL(map.image.background, base).href),
      map.image.foreground ? loadImage(new URL(map.image.foreground, base).href).catch(() => null) : null,
    ]);
    return { id, map, effects, background, foreground };
  })();
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("theme load timed out")), LOAD_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Normalized → world units.
export function pointIn(world, [x, y]) {
  return { x: x * world.width, y: y * world.height };
}

export function rectIn(world, [left, top, right, bottom]) {
  return { left: left * world.width, top: top * world.height,
    right: right * world.width, bottom: bottom * world.height };
}

function inside(point, rect, margin = 0) {
  return point.x > rect.left - margin && point.x < rect.right + margin
    && point.y > rect.top - margin && point.y < rect.bottom + margin;
}

export function layoutTheme(theme, screenWidth, screenHeight, level = 1) {
  const { map } = theme;
  const world = { width: map.world.width, height: map.world.height };
  const { width, height } = world;
  const stage = STAGES.reduce((current, candidate) => level >= candidate.level ? candidate : current);
  const tier = STAGES.indexOf(stage);
  const floor = rectIn(world, map.walkable);
  const obstacles = map.collision.map(({ id, rect }) => ({ id, ...rectIn(world, rect) }));
  const blocked = (point) => !inside(point, floor) || obstacles.some((rect) => inside(point, rect, 2));
  const corners = obstacles.flatMap(({ left, right, top, bottom }) => [
    { x: left - 8, y: top - 8 }, { x: right + 8, y: top - 8 },
    { x: right + 8, y: bottom + 8 }, { x: left - 8, y: bottom + 8 },
  ]);
  const waypoints = (map.waypoints || []).map((point) => pointIn(world, point));
  // Occluders re-draw painted equipment over actors standing behind it.
  const occluders = (map.occluders || []).map(({ id, facility, polygon, baseline }) => {
    const points = polygon.map((point) => pointIn(world, point));
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    return { id, facility, points, baseline: baseline * height,
      bbox: { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) } };
  });
  const core = {
    ...pointIn(world, map.core.center),
    radius: map.core.radius * width,
    crystal: pointIn(world, map.core.crystal),
    label: pointIn(world, map.core.label),
    hitbox: rectIn(world, map.core.hitbox),
  };
  const facilities = map.facilities.map((facility) => {
    const hitbox = rectIn(world, facility.hitbox);
    return {
      id: facility.id, name: facility.name, color: facility.color,
      x: (hitbox.left + hitbox.right) / 2, y: (hitbox.top + hitbox.bottom) / 2,
      w: hitbox.right - hitbox.left, h: hitbox.bottom - hitbox.top,
      hitbox,
      approach: pointIn(world, facility.approach),
      repair: pointIn(world, facility.repair || facility.approach),
      spawn: pointIn(world, facility.spawn || facility.approach),
      label: pointIn(world, facility.label),
      z: facility.z * height,
    };
  });
  const scale = Math.min(screenWidth / width, screenHeight / height);
  const portrait = screenWidth / screenHeight < 1.15;
  // Portrait screens pin the world to the top so the space below can hold
  // the summary panel; too little room keeps the world centered instead.
  const free = screenHeight - height * scale;
  const summarySpace = portrait && free >= SUMMARY_MIN ? free : 0;
  return {
    theme, width, height, scale, compact: false, portrait, summarySpace,
    core, stage, tier, facilities, obstacles, floor, waypoints, occluders,
    xray: { alpha: map.xray?.alpha ?? 0.42 },
    corners: [...corners, ...waypoints].filter((point) => !blocked(point)),
    home: pointIn(world, map.spawn.hero),
    heroHeight: map.world.heroHeight * height,
    enemySize: map.world.enemySize * height,
    patrolJitter: (map.world.patrolJitter ?? 0.02) * width,
    offsetX: (screenWidth - width * scale) / 2, offsetY: summarySpace ? 0 : free / 2,
  };
}

// Pre-scaled bitmaps so a frame costs one drawImage per layer.
export class ThemePainter {
  constructor() {
    this.key = "";
    this.layer = null;
    this.backdropKey = "";
    this.backdrop = null;
  }

  draw(ctx, room, resolution) {
    const { background } = room.theme;
    const key = `${room.width}×${room.height}@${resolution.toFixed(2)}`;
    if (key !== this.key) {
      this.key = key;
      this.layer = document.createElement("canvas");
      this.layer.width = Math.max(1, Math.round(room.width * resolution));
      this.layer.height = Math.max(1, Math.round(room.height * resolution));
      const layer = this.layer.getContext("2d");
      layer.imageSmoothingQuality = "high";
      layer.drawImage(background, 0, 0, this.layer.width, this.layer.height);
    }
    ctx.drawImage(this.layer, 0, 0, room.width, room.height);
  }

  // Re-paints only the occluder's bounding box of the cached layer; the
  // caller clips to the occluder polygon.
  drawRegion(ctx, room, { left, top, right, bottom }) {
    if (!this.layer) return;
    const kx = this.layer.width / room.width;
    const ky = this.layer.height / room.height;
    const x = Math.max(0, Math.floor(left));
    const y = Math.max(0, Math.floor(top));
    const w = Math.min(room.width, Math.ceil(right)) - x;
    const h = Math.min(room.height, Math.ceil(bottom)) - y;
    if (w <= 0 || h <= 0) return;
    ctx.drawImage(this.layer, x * kx, y * ky, w * kx, h * ky, x, y, w, h);
  }

  // Fills the letterbox around the fitted world with a dimmed, blurred copy
  // of the same art so wide and tall screens never stretch the picture.
  drawBackdrop(ctx, room, screenWidth, screenHeight, dpr) {
    const { background, map } = room.theme;
    const key = `${screenWidth}×${screenHeight}@${dpr}`;
    if (key !== this.backdropKey) {
      this.backdropKey = key;
      const canvas = document.createElement("canvas");
      const reduce = 0.25;
      canvas.width = Math.max(1, Math.round(screenWidth * reduce));
      canvas.height = Math.max(1, Math.round(screenHeight * reduce));
      const backdrop = canvas.getContext("2d");
      const cover = Math.max(canvas.width / background.width, canvas.height / background.height);
      const w = background.width * cover;
      const h = background.height * cover;
      backdrop.fillStyle = map.image.backdrop || "#0c0a1c";
      backdrop.fillRect(0, 0, canvas.width, canvas.height);
      if ("filter" in backdrop) backdrop.filter = "blur(6px)";
      backdrop.globalAlpha = 0.42;
      backdrop.drawImage(background, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
      this.backdrop = canvas;
    }
    ctx.drawImage(this.backdrop, 0, 0, screenWidth, screenHeight);
  }
}
