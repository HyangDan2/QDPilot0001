import { WorldScene } from "./engine.js";

const $ = (id) => document.getElementById(id);
const demo = new URLSearchParams(location.search).get("demo") === "1";
const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
const motionKey = "idle-ops-motion";
const pollInterval = 8000;
const feedLimit = 14;
const uptimeRewardSeconds = 86400;
const formatter = new Intl.NumberFormat("ko-KR");
const compactNumber = new Intl.NumberFormat("ko-KR", { notation: "compact", maximumFractionDigits: 1 });
const SUMMARY_FULL = 240;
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
  if (text !== undefined) element.textContent = text;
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
  $("sync").dataset.indicator = indicator;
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
  $("detail-commits").textContent = reading(world.todayEligibleCommits);
  $("detail-commit-xp").textContent = reading(world.commitXp, (xp) => `${formatter.format(xp)} XP`);
  $("detail-level").textContent = reading(world.level);
  $("detail-xp").textContent = reading(world.xp, (xp) => `${formatter.format(xp)} XP`);
  $("detail-bonus").textContent = reading(world.bonusBps, (bps) => `×${decimal.format(bps / 10000)}`);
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
  const diskState = Number.isFinite(resource.disk) ? resourceState : "unknown";
  sourceState($("storage-freshness"), diskState, freshnessLabels[diskState] ?? freshnessLabels.unknown,
    diskState === "unknown" ? null : resources.observedAt);
  $("resource-temperature").textContent = reading(resource.temperature, (number) => `${decimal.format(number)} °C`);
  const rate = (number) => reading(number, (value) => `${bytes(value)}/s`);
  $("resource-network").textContent = resource.network
    ? `${rate(resource.network.rxBytesPerSec)} · ${rate(resource.network.txBytesPerSec)}`
    : "—";

  const expiredTraffic = Number.isFinite(traffic.expiresAt) && now() > traffic.expiresAt;
  const trafficState = (disconnected || expiredTraffic) && traffic.state === "live" ? "stale" : traffic.state;
  sourceState($("traffic-freshness"), trafficState, freshnessLabels[trafficState] ?? freshnessLabels.unknown,
    traffic.observedAt);
  sourceState($("sync-traffic"), trafficState, freshnessLabels[trafficState] ?? freshnessLabels.unknown,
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

function renderServiceStatus(summary, disconnected = false) {
  const counts = (entry) => summary.freshness !== "live" || disconnected
    ? `확인 불가 ${reading(entry.total)}`
    : `정상 ${reading(entry.active)} · 비가동 ${reading(entry.inactive)} · 장애 ${reading(entry.failed)} · 확인 불가 ${reading(entry.unknown)}`;
  $("public-service-count").textContent = summary?.total
    ? `전체 ${reading(summary.total)} · ${counts(summary)}` : "관측 없음";
  $("public-service-time").textContent = Number.isFinite(summary?.observedAt)
    ? `마지막 갱신 ${new Date(summary.observedAt * 1000).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul" })} KST${disconnected || summary.freshness !== "live" ? " · 관측 지연" : ""}`
    : "";
  $("public-service-groups").replaceChildren(...(summary?.groups ?? []).map((group) => {
    const cell = node("div");
    cell.append(node("dt", group.name), node("dd", counts(group)));
    return cell;
  }));
}

function summaryCard(id, state, value, note) {
  const card = document.querySelector(`.summary-card[data-room="${id}"]`);
  card.dataset.state = state;
  $(`sum-${id}`).textContent = state === "unknown" ? "미관측" : value;
  $(`sum-${id}-note`).textContent = note;
}

// Mobile portrait summary: the same observations as the detail sheets,
// unobserved sources say so instead of showing zero.
function renderSummary(result, disconnected = false) {
  const { world, infrastructure } = result;
  const { health, resources, traffic } = infrastructure;
  const live = (state) => (disconnected && state === "live" ? "stale" : state === "live" || state === "stale" ? state : "unknown");
  const commits = Number.isFinite(world.todayEligibleCommits);
  summaryCard("development", commits ? (disconnected ? "stale" : "live") : "unknown",
    reading(world.todayEligibleCommits), `오늘 커밋 · 개발 XP ${reading(world.commitXp, compactNumber.format)}`);

  const trafficState = live(traffic.state);
  const today = traffic.today ?? {};
  const dayKnown = (today.coverage === "continuous" || today.coverage === "partial") && Number.isFinite(today.requests);
  const requests = dayKnown ? today.requests : traffic.requests;
  summaryCard("web", Number.isFinite(requests) ? trafficState : "unknown", reading(requests, compactNumber.format),
    `${dayKnown ? "오늘 요청" : "최근 요청"} · 5xx ${reading(trafficState === "unknown" ? NaN : traffic.errors5xx)}`);

  const resourceState = live(resources.state);
  const resource = resourceState === "unknown" ? {} : resources;
  const temperature = reading(resource.temperature, (number) => `${decimal.format(number)}°C`);
  summaryCard("cooling", Number.isFinite(resource.cpu) ? resourceState : "unknown",
    reading(resource.cpu, (number) => `${decimal.format(number)}%`),
    `CPU · ${temperature} · 가동 ${duration(health.hostUptime)}`);
  summaryCard("storage", Number.isFinite(resource.disk) ? resourceState : "unknown",
    reading(resource.disk, (number) => `${decimal.format(number)}%`), "디스크 사용량");

  const incidents = result.incidentCount ?? result.incidents.filter((item) => item.active).length;
  const line = $("sum-incidents");
  line.dataset.state = !Number.isFinite(incidents) ? "unknown" : incidents > 0 ? "active" : "clear";
  $("sum-incidents-text").textContent = !Number.isFinite(incidents) ? "실제 장애 확인 중"
    : incidents > 0 ? `실제 미해결 장애 ${formatter.format(incidents)}건 · 향단이 대응 중` : "실제 미해결 장애 없음";

  const items = [];
  for (const event of [...result.events].reverse()) {
    const title = eventTitle(event);
    if (!title) continue;
    const item = node("li");
    if (event.type === "incident_opened") item.className = "is-incident";
    if (event.type === "incident_resolved") item.className = "is-resolved";
    item.append(node("span", title), node("time", age(event.at)));
    items.push(item);
    if (items.length >= 6) break;
  }
  $("sum-feed").replaceChildren(...items);
  fitSummary();
}

// Drop feed rows that would be cut off so the panel never scrolls or clips mid-row.
function fitSummary() {
  const panel = $("summary");
  if (panel.hidden) return;
  const feed = panel.querySelector(".summary-feed");
  feed.hidden = panel.dataset.tier !== "full";
  if (feed.hidden) return;
  const rows = [...feed.querySelectorAll("li")];
  for (const row of rows) row.hidden = false;
  const limit = feed.getBoundingClientRect().bottom - 4;
  for (const row of rows) row.hidden = row.getBoundingClientRect().bottom > limit;
  feed.hidden = rows.length > 0 && rows.every((row) => row.hidden);
}

function placeSummary({ summarySpace = 0, offsetY, height, scale }) {
  const panel = $("summary");
  panel.hidden = !summarySpace;
  if (!summarySpace) return;
  panel.style.top = `${offsetY + height * scale}px`;
  panel.dataset.tier = summarySpace >= SUMMARY_FULL ? "full" : "compact";
  fitSummary();
}

function render(result, fresh, animate, gap) {
  renderWorld(result.world);
  $("last-sync").textContent = Number.isFinite(result.serverTime)
    ? new Date(result.serverTime * 1000).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul" }) + " KST" : "—";
  $("sync-development").textContent = "집계 연결됨";
  renderSources(result.infrastructure, false);
  renderServiceStatus(result.serviceStatus);
  const incidents = result.incidentCount ?? result.incidents.filter((item) => item.active).length;
  $("incident-count").textContent = `실제 미해결 장애 ${reading(incidents)}건`;
  renderFeed(result.events, gap);
  renderSummary(result);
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
      renderServiceStatus(snapshot.serviceStatus, true);
      renderSummary(snapshot, true);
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
    $("sync-development").textContent = snapshot ? "마지막 집계 표시 중" : "연결 대기 중";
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

const dialog = $("world-details");
const detailTitles = {
  development: "개발", web: "웹 게이트", cooling: "전력·냉각", storage: "데이터 저장",
  core: "중앙 코어", sync: "연결 상태", feed: "월드 기록",
};
const detailSections = dialog.querySelectorAll("[data-detail]");
const facilityButtons = new Map(
  [...$("facilities").querySelectorAll("[data-room]")].map((button) => [button.dataset.room, button]),
);
let pointerOnBackdrop = false;

function openDetail(id) {
  for (const section of detailSections) section.hidden = section.dataset.detail !== id;
  $("detail-title").textContent = detailTitles[id];
  dialog.showModal();
  dialog.querySelector(".detail-body").scrollTop = 0;
}

for (const button of [...facilityButtons.values(), ...$("summary").querySelectorAll("button[data-room]")]) {
  button.addEventListener("click", () => openDetail(button.dataset.room));
}
$("sync").addEventListener("click", () => openDetail("sync"));
$("feed-button").addEventListener("click", () => openDetail("feed"));
dialog.addEventListener("pointerdown", (event) => { pointerOnBackdrop = event.target === dialog; });
dialog.addEventListener("click", (event) => {
  if (pointerOnBackdrop && event.target === dialog) dialog.close();
  pointerOnBackdrop = false;
});

const boxRegion = (id, { left, top, right, bottom }) => ({ id, left, top, width: right - left, height: bottom - top });

function alignFacilities(room) {
  const { facilities, core, offsetX, offsetY, scale } = room;
  // Themed worlds carry hitboxes from the map manifest. The fitted room
  // includes the visible labels and a few logical pixels of screen shake.
  const regions = facilities.map(({ id, x, y, w, h, hitbox }) => hitbox ? boxRegion(id, hitbox) : ({
    id, left: x - w / 2 - 5, top: y - h / 2 - 23, width: w + 10, height: h + 28,
  }));
  regions.push(core.hitbox ? boxRegion("core", core.hitbox) : {
    id: "core", left: core.x - 95, top: core.y - core.radius - 32,
    width: 190, height: 2 * core.radius + 38,
  });
  for (const { id, left, top, width, height } of regions) {
    Object.assign(facilityButtons.get(id).style, {
      left: `${offsetX + left * scale}px`, top: `${offsetY + top * scale}px`,
      width: `${width * scale}px`, height: `${height * scale}px`,
    });
  }
  placeSummary(room);
}

try {
  const canvas = $("scene");
  if (!canvas.getContext("2d")) throw new Error("Canvas unavailable");
  scene = new WorldScene(canvas, { demo, onLayout: alignFacilities });
  if ("ResizeObserver" in window) new ResizeObserver(() => scene.resize()).observe(canvas);
  document.addEventListener("fullscreenchange", scene.resize);
} catch (error) {
  $("canvas-fallback").hidden = false;
  $("facilities").classList.add("is-fallback");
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
}
watch.addEventListener("click", toggleWatch);
document.addEventListener("fullscreenchange", updateWatch);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !dialog.open && theater.classList.contains("is-watch")) toggleWatch();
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
