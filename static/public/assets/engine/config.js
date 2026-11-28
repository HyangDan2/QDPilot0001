// Shared math, tier definitions and tuning constants for the public scene.

export const TAU = Math.PI * 2;
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const rand = (min, max) => min + Math.random() * (max - min);

export const LIMITS = {
  particles: 160,
  texts: 24,
  rings: 14,
  slashes: 8,
  routine: 5,
  combat: 12,
  encounters: 6,
  dpr: 2,
  fpsWindow: 60,
};

export const MOTION = {
  speed: 205,
  hopHz: 12,
  dustHz: 0.09,
  attackSeconds: 0.75,
  repairSeconds: 0.8,
  attackRange: 26,
};

// Compact Korean count formatting so huge server totals stay readable while
// still showing the real number.
export function formatCount(value) {
  const number = Math.max(0, Math.floor(Number(value) || 0));
  if (number >= 1e12) return `${trim(number / 1e12)}조`;
  if (number >= 1e8) return `${trim(number / 1e8)}억`;
  if (number >= 1e4) return `${trim(number / 1e4)}만`;
  return String(number);
}

function trim(value) {
  return value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
}
