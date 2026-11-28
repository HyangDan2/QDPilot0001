import { WorldScene } from "./engine.js";

const $ = (id) => document.getElementById(id);
const demo = new URLSearchParams(location.search).get("demo") === "1";
const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
const motionKey = "idle-ops-motion";
const pollInterval = 8000;
const feedLimit = 14;
const uptimeRewardSeconds = 86400;
const formatter = new Intl.NumberFormat("ko-KR");
const decimal = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 1 });
const eventLabels = {
  commit: "개발 커밋 XP 반영",
  uptime_xp: "정상 가동 보상 +10 XP",
  levelup: "코어 레벨 상승",
  install: "시설 진화",
  reboot: "월드 Reboot",
};
const incidentLabels = {
  issue: "GitHub 이슈", ci: "CI 검사", system: "시스템 장애", health: "시스템 장애", heat: "과열",
  resource: "자원 사용", cpu: "CPU 과부하", ram: "메모리 부족", disk: "디스크 부족",
};
const healthLabels = {
  healthy: "정상 가동", unhealthy: "가동 이상", stale: "가동 관측 지연", unknown: "가동 상태 미관측",
};
const freshnessLabels = { live: "관측됨", stale: "관측 지연", unknown: "관측 없음" };

let snapshot = null;
let cursor = null;
let polling = false;
let scene = null;
let lowMotion = false;
let resumed = false;
let connectionLost = false;

function node(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function now() {
  return Date.now() / 1000;
}

function duration(value) {
  if (!Number.isFinite(value) || value < 0) return "—";
  const seconds = Math.floor(value);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  if (days) return `${formatter.format(days)}일 ${hours}시간`;
  if (hours) return `${hours}시간 ${minutes}분`;
  if (minutes) return `${minutes}분`;
  return `${seconds}초`;
}

function reading(value, format = (number) => formatter.format(number)) {
  return Number.isFinite(value) ? format(value) : "—";
}

function bytes(value) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${decimal.format(value)} ${units[unit]}`;
}

function age(at) {
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, now() - at);
  return seconds < 60 ? "1분 이내" : `${duration(seconds)} 전`;
}

function setSync(text, indicator) {
  $("sync-state").textContent = text;
  $("sync-state").dataset.indicator = indicator;
}

function setLowMotion(value) {
  lowMotion = value;
  if (scene) {
    scene.lowMotion = value;
    scene.setMotion(!value && !motion.matches);
  }
  const button = $("motion-toggle");
  button.setAttribute("aria-pressed", String(value));
  button.textContent = value ? "연출 켜기" : "연출 줄이기";
}

function sourceState(element, state, label, at) {
  element.dataset.state = state;
  const observed = age(at);
  element.textContent = observed ? `${label} · ${observed}` : label;
}

function renderWorld(world) {
  $("world-hud").hidden = false;
  $("world-level").textContent = reading(world.level);
  $("world-xp").textContent = reading(world.xp);
  $("world-today").textContent = reading(world.todayEligibleCommits);
  const progress = $("world-progress");
  progress.max = world.levelXpRequired;
  progress.value = world.levelXp;
  $("world-level-progress").textContent = `${reading(world.levelXp)} / ${reading(world.levelXpRequired)} XP`;
  $("healthy-time").textContent = duration(world.healthySeconds);
  $("uptime-remaining").textContent = duration(world.nextUptimeRewardSeconds);
  $("uptime-progress").value = Math.max(0, uptimeRewardSeconds - world.nextUptimeRewardSeconds);
}

function renderSources(infrastructure, disconnected) {
  const { health, resources, traffic } = infrastructure;
  const expired = Number.isFinite(health.expiresAt) && now() > health.expiresAt;
  const status = (disconnected || expired) && ["healthy", "unhealthy"].includes(health.status)
    ? "stale" : health.status;
  sourceState($("service-status"), status, healthLabels[status] ?? healthLabels.unknown);
  sourceState($("health-freshness"), status, status === "stale" ? "관측 지연" :
    status === "unknown" ? "코어 상태 미관측" : "관측됨", health.observedAt);
  $("host-uptime").textContent = duration(health.hostUptime);

  const resourceState = disconnected && resources.state === "live" ? "stale" : resources.state;
  sourceState($("resources-freshness"), resourceState, freshnessLabels[resourceState] ?? freshnessLabels.unknown,
    resources.observedAt);
  const resource = resourceState === "unknown" ? {} : resources;
  for (const id of ["cpu", "ram", "disk"]) {
    $(`resource-${id}`).textContent = reading(resource[id], (number) => `${decimal.format(number)}%`);
  }
  $("resource-temperature").textContent = reading(resource.temperature, (number) => `${decimal.format(number)} °C`);
  const rate = (number) => reading(number, (value) => `${bytes(value)}/s`);
  $("resource-network").textContent = resource.network
    ? `${rate(resource.network.rxBytesPerSec)} · ${rate(resource.network.txBytesPerSec)}`
    : "—";

  const trafficState = disconnected && traffic.state === "live" ? "stale" : traffic.state;
  sourceState($("traffic-freshness"), trafficState, freshnessLabels[trafficState] ?? freshnessLabels.unknown,
    traffic.observedAt);
  const data = trafficState === "unknown" ? {} : traffic;
  $("traffic-period").textContent = Number.isFinite(traffic.windowSeconds) ? `최근 ${duration(traffic.windowSeconds)} 집계` : "";
  $("traffic-page-views").textContent = reading(data.pageViews);
  $("traffic-requests").textContent = reading(data.requests);
  $("traffic-downloads").textContent = reading(data.downloads);
  const today = traffic.today ?? {};
  const knownToday = today.coverage === "continuous" || today.coverage === "partial";
  const coverage = knownToday
    ? today.coverage === "partial" || trafficState !== "live" ? "일부 구간 미관측" : "관측분 누적"
    : "관측 없음";
  $("traffic-day-period").textContent = `오늘 (KST) · ${coverage}`;
  $("traffic-day-page-views").textContent = reading(today.pageViews);
  $("traffic-day-requests").textContent = reading(today.requests);
  $("traffic-day-downloads").textContent = reading(today.downloads);
  $("traffic-errors").textContent = reading(data.errors5xx);
  $("traffic-bytes").textContent = reading(data.bytes, bytes);
  $("traffic-sessions").textContent = Number.isFinite(data.sessions)
    ? `추정 세션 ${formatter.format(data.sessions)}` : "세션 집계 미제공";
}

function eventTitle(event) {
  const incident = incidentLabels[event.kind] ?? "실제 장애";
  if (event.type === "incident_opened") return `${incident} 감지`;
  if (event.type === "incident_resolved") return `${incident} 해결 확인`;
  if (event.type === "incident_dismissed") return `${incident} 추적 종료`;
  if (event.type === "uptime_xp" && Number.isFinite(event.amount)) return `정상 가동 보상 +${formatter.format(event.amount)} XP`;
  if (event.type === "levelup" && Number.isFinite(event.level)) return `코어 레벨 ${formatter.format(event.level)} 달성`;
  return eventLabels[event.type];
}

function renderFeed(events, gap) {
  const items = [];
  for (const event of [...events].reverse()) {
    const title = eventTitle(event);
    if (!title) continue;
    const item = document.createElement("li");
    if (event.type === "incident_opened") item.className = "is-incident";
    if (event.type === "incident_resolved") item.className = "is-resolved";
    const time = node("time", age(event.at));
    const date = new Date(event.at * 1000);
    if (Number.isFinite(date.getTime())) time.dateTime = date.toISOString();
    item.append(node("strong", title), time);
    items.push(item);
    if (items.length >= feedLimit) break;
  }
  $("feed-list").replaceChildren(...items);
  $("feed-empty").hidden = items.length > 0;
  $("feed-gap").hidden = !gap;
}

function render(result, fresh, animate, gap) {
  renderWorld(result.world);
  renderSources(result.infrastructure, false);
  const incidents = result.incidentCount ?? result.incidents.filter((item) => item.active).length;
  $("incident-count").textContent = `실제 미해결 장애 ${reading(incidents)}건`;
  renderFeed(result.events, gap);
  scene?.setSnapshot({ ...result, events: fresh }, { animate });
}

async function load() {
  if (polling) return;
  polling = true;
  try {
    // Refresh the bounded public feed as a whole so a repo removed from
    // public scope disappears from the current display on the next poll.
    const response = await fetch(`./api/v1/state${demo ? "?demo=1" : ""}`, {
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error("State request failed");
    const result = await response.json();
    if (result.version !== 2 || !result.world || !result.infrastructure?.health ||
        !result.infrastructure?.resources || !result.infrastructure?.traffic ||
        !Array.isArray(result.incidents) || !Array.isArray(result.events) ||
        !Number.isSafeInteger(result.cursor) || result.demo !== demo) {
      throw new Error("Invalid state response");
    }
    const backwards = cursor !== null && result.cursor < cursor;
    const missing = cursor > 0 && result.cursor > cursor && !result.events.some((event) => event.id === cursor);
    const gap = Boolean(result.eventGap || missing);
    const reset = Boolean(result.cursorReset || backwards);
    const animate = !document.hidden && !resumed && !connectionLost && cursor !== null && !gap && !reset;
    const fresh = reset || cursor === null ? result.events : result.events.filter((event) => event.id > cursor);
    render({ ...result, cursorReset: reset, eventGap: gap }, fresh, animate, gap);
    snapshot = result;
    cursor = result.cursor;
    resumed = false;
    connectionLost = false;
    setSync(demo ? "데모 연결됨" : "연결됨", "live");
    $("connection-error").hidden = true;
  } catch (error) {
    if (snapshot) {
      renderSources(snapshot.infrastructure, true);
      if (!connectionLost) {
        const { infrastructure } = snapshot;
        scene?.setSnapshot({
          ...snapshot, events: [], infrastructure: {
            ...infrastructure, health: { ...infrastructure.health, status: "stale" },
          },
        });
      }
    }
    connectionLost = true;
    setSync(snapshot ? "연결 지연" : "연결 실패", "stale");
    $("connection-message").textContent = snapshot
      ? "연결이 지연되어 마지막으로 받은 상태를 표시합니다."
      : "서버에 연결하지 못했습니다.";
    $("connection-error").hidden = false;
  } finally {
    polling = false;
  }
}

const theater = $("theater");
const watch = $("watch");

function updateWatch() {
  const active = document.fullscreenElement === theater || theater.classList.contains("is-watch");
  watch.setAttribute("aria-pressed", String(active));
  watch.textContent = active ? "전체 화면 닫기" : "전체 화면";
}

async function toggleWatch() {
  if (document.fullscreenElement === theater) {
    await document.exitFullscreen();
  } else if (theater.classList.contains("is-watch")) {
    theater.classList.remove("is-watch");
  } else {
    try {
      if (!theater.requestFullscreen) throw new Error("Fullscreen unavailable");
      await theater.requestFullscreen();
    } catch (error) {
      theater.classList.add("is-watch");
    }
  }
  updateWatch();
}

try {
  const canvas = $("scene");
  if (!canvas.getContext("2d")) throw new Error("Canvas unavailable");
  scene = new WorldScene(canvas, { demo });
  if ("ResizeObserver" in window) new ResizeObserver(() => scene.resize()).observe(canvas);
} catch (error) {
  $("canvas-fallback").hidden = false;
}
try { lowMotion = localStorage.getItem(motionKey) === "low"; } catch (error) { /* blocked storage */ }
setLowMotion(lowMotion);
$("motion-toggle").addEventListener("click", () => {
  setLowMotion(!lowMotion);
  try { localStorage.setItem(motionKey, lowMotion ? "low" : "auto"); } catch (error) { /* blocked storage */ }
});
$("demo-badge").hidden = !demo;
if (demo) {
  $("mode-link").href = "./";
  $("mode-link").textContent = "실시간 보기";
  // The theater is also usable fullscreen, where the global badge is hidden.
  $("theater-title").textContent = "코어 관전 · 데모";
}
watch.addEventListener("click", toggleWatch);
document.addEventListener("fullscreenchange", updateWatch);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && theater.classList.contains("is-watch")) toggleWatch();
});
$("retry").addEventListener("click", load);
window.addEventListener("online", load);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    resumed = true;
    load();
  }
});
setInterval(() => { if (!document.hidden) load(); }, pollInterval);
load();
