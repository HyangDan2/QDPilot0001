const $ = (id) => document.getElementById(id);
const labels = { start: "Start", restart: "Restart", "run-now": "Run Now", "recover-inactive": "Recover Inactive" };
const states = { active: "Active", inactive: "Inactive", failed: "Failed", unknown: "Unknown" };
const outcomes = { running: "실행 중", success: "성공", failed: "실패", timeout: "시간 초과 · 완료 여부 확인 필요",
  denied: "정책상 차단", partial: "일부 성공", "no-targets": "대상 없음", interrupted: "중단 · 상태 확인 필요", busy: "다른 명령 실행 중" };
const dateFormat = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "medium" });

function date(at) {
  return Number.isFinite(at) ? dateFormat.format(new Date(at * 1000)) + " KST" : "—";
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function bindServices({ request, path, storage, authRequired }) {
  const dialog = $("services-dialog");
  const confirm = $("services-confirm");
  const operations = window.HD2OperationCoordinator.createOperationCoordinator({
    fetch: request, storage, key: "hd2lab-idle-ops-service-control", isSuccess: (data) => Boolean(data?.opId),
  });
  let snapshot = null;
  let fetching = false;
  let sending = false;
  let intent;
  let tracking = null;

  function button(text, handler) {
    const control = element("button", text, "button");
    control.type = "button";
    control.addEventListener("click", handler);
    return control;
  }

  const resume = button("이전 요청 확인", () => execute(true));
  resume.hidden = true;
  $("services-refresh").after(resume);

  function show(snapshotData) {
    const locked = sending || operations.hasPending() || snapshotData.history.some((row) => row.outcome === "running");
    const filter = $("services-filter").value;
    $("services-recover").disabled = locked || !snapshotData.recoverable.length;
    resume.hidden = !operations.hasPending();
    resume.disabled = sending;
    $("services-list").replaceChildren(...snapshotData.units.filter((row) => !filter || row.state === filter).map((row) => {
      const controls = element("div", undefined, "reboot-actions");
      const content = element("div");
      content.append(element("strong", row.name), element("p", row.unit),
        element("p", `${states[row.state]} · ${row.enabled === true ? "Enabled" : row.enabled === false ? "Disabled" : "Enabled 상태 미확인"}${row.hold ? " · 운영 보류" : ""}`),
        element("p", `마지막 ${date(row.lastAt)} · ${row.result ?? "결과 없음"}`),
        element("p", `다음 ${date(row.nextAt)}`));
      for (const action of row.actions) {
        const control = button(labels[action], () => ask(action, row.unit));
        control.disabled = locked;
        controls.append(control);
      }
      if (row.logs) controls.append(button("Logs", () => logs(row)));
      const item = element("li");
      item.append(content, controls);
      return item;
    }));
    $("services-history").replaceChildren(...snapshotData.history.map((row) => {
      const content = element("div");
      content.append(element("strong", `${labels[row.action]} · ${outcomes[row.outcome] ?? row.outcome}`),
        element("p", `${date(row.at)} · ${row.actor} · ${row.unit ?? "일괄 복구"}`));
      for (const target of row.targets) {
        content.append(element("p", `${target.unit} · ${states[target.before] ?? "—"} → ${states[target.after] ?? "—"} · ${outcomes[target.outcome] ?? target.outcome}`));
      }
      const item = element("li");
      item.append(content);
      return item;
    }));
  }

  async function refresh(force = false) {
    if (fetching) return;
    fetching = true;
    try {
      const response = await request(path + (force ? "?refresh=1" : ""));
      if (response.status === 401) return authRequired();
      if (!response.ok) throw Error("status");
      snapshot = await response.json();
      const completed = tracking && snapshot.history.find((row) => row.opId === tracking && row.outcome !== "running");
      if (completed) tracking = null;
      const freshness = snapshot.freshness === "live" ? "관측됨" : snapshot.freshness === "stale" ? "관측 지연" : "확인 불가";
      $("services-state").textContent = `${completed ? outcomes[completed.outcome] + " · " : ""}${freshness} · ${date(snapshot.observedAt)}`;
      show(snapshot);
    } catch (error) {
      $("services-state").textContent = "상태를 조회할 수 없습니다.";
      $("services-recover").disabled = true;
      $("services-list").replaceChildren();
    } finally {
      fetching = false;
    }
  }

  function ask(action, unit) {
    intent = { action, unit };
    $("services-dialog-title").textContent = labels[action] + " 실행 확인";
    $("services-intent").textContent = unit ?? "활성화된 운영 정책 대상 중 현재 비가동 유닛을 복구합니다.";
    $("services-logs").hidden = true;
    confirm.hidden = false;
    dialog.showModal();
  }

  async function execute(recover = false) {
    if (sending || (!recover && !intent)) return;
    sending = true;
    confirm.disabled = true;
    if (snapshot) show(snapshot);
    try {
      const result = recover ? await operations.recover() : await operations.submit({
        path: path + "/actions", signature: JSON.stringify(intent), fields: intent,
      });
      if (result.status === "auth") return authRequired();
      if (result.status === "ok") tracking = result.data.opId;
      const message = { ok: "서버 상태를 다시 조회합니다.", rejected: "서비스 제어 요청이 거부되었습니다.",
        retry: "응답을 확인할 수 없습니다. 이전 요청 확인에서 이어서 확인할 수 있습니다." };
      $("services-state").textContent = message[result.status] ?? "요청 상태를 확인해 주세요.";
    } finally {
      sending = false;
      confirm.disabled = false;
      if (dialog.open) dialog.close();
      if (snapshot) show(snapshot);
      await refresh(true);
    }
  }

  async function logs(row) {
    $("services-dialog-title").textContent = "Logs";
    $("services-intent").textContent = row.unit;
    $("services-logs").textContent = "로그를 조회하고 있습니다.";
    $("services-logs").hidden = false;
    confirm.hidden = true;
    dialog.showModal();
    try {
      const response = await request(path + "/logs?" + new URLSearchParams({ unit: row.unit }));
      if (!response.ok) throw Error("logs");
      const body = await response.json();
      $("services-logs").textContent = body.outcome !== "success" ? "로그를 조회할 수 없습니다."
        : body.entries.map((entry) => `${date(entry.at)} · ${entry.message}`).join("\n") || "최근 실행 기록이 없습니다.";
    } catch (error) {
      $("services-logs").textContent = "로그를 조회할 수 없습니다.";
    }
  }

  $("services-menu").addEventListener("click", () => refresh());
  $("services-refresh").addEventListener("click", () => refresh(true));
  $("services-filter").addEventListener("change", () => { if (snapshot) show(snapshot); });
  $("services-recover").addEventListener("click", () => ask("recover-inactive", null));
  confirm.addEventListener("click", () => execute());
  if (operations.hasPending()) {
    resume.hidden = false;
    refresh();
  } else if (location.hash === "#services") {
    refresh();
  }
  setInterval(() => {
    if (!document.hidden && (tracking || snapshot?.history.some((row) => row.outcome === "running"))) refresh();
  }, 2500);
  setInterval(() => {
    if (!document.hidden && snapshot) refresh();
  }, 30000);
}
