"""Configured unit inventory shared by the unprivileged reader and local controller."""
import calendar
import json
import re
import subprocess
import time

SYSTEMCTL = "/usr/bin/systemctl"
JOURNALCTL = "/usr/bin/journalctl"
POLICY = "/etc/hd2lab/idle-ops-services.json"
SOCKET = "/run/hd2lab-idle-ops-control.sock"
UNIT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}\.(?:service|timer)")
FIELDS = ("Id", "LoadState", "ActiveState", "SubState", "UnitFileState", "Type", "Unit",
          "Result", "ExecMainStatus", "ExecMainExitTimestamp", "ExecMainStartTimestamp",
          "NextElapseUSecRealtime", "NextElapseUSecMonotonic")
ACTIONS = {"start", "restart", "run-now"}
ENABLED = {"enabled", "enabled-runtime"}
UNKNOWN = {"state": "unknown", "enabled": None, "lastAt": None, "result": None, "nextAt": None}
SPAN = re.compile(r"(\d+(?:\.\d+)?)(month|min|ms|us|y|w|d|h|s)")
SCALE = {"y": 31557600, "month": 2629800, "w": 604800, "d": 86400, "h": 3600,
         "min": 60, "s": 1, "ms": .001, "us": .000001}


def load_policy(path=POLICY):
    with open(path, encoding="utf-8") as stream:
        rows = json.load(stream)
    if not isinstance(rows, list) or len(rows) > 32:
        raise ValueError("invalid service policy")
    result = {}
    for row in rows:
        if not isinstance(row, dict) or set(row) - {"unit", "name", "group", "task", "actions", "recover", "hold", "logs"}:
            raise ValueError("invalid service definition")
        unit = row.get("unit")
        if not isinstance(unit, str) or not UNIT.fullmatch(unit) or unit in result:
            raise ValueError("invalid service unit")
        if any(not isinstance(row.get(key), str) or not 0 < len(row[key]) <= 64 for key in ("name", "group")):
            raise ValueError("invalid service label")
        task = row.get("task")
        valid_task = isinstance(task, str) and UNIT.fullmatch(task) and task.endswith(".service")
        if (unit.endswith(".timer") and not valid_task) or (unit.endswith(".service") and task is not None):
            raise ValueError("invalid timer task")
        actions = row.get("actions", [])
        if (not isinstance(actions, list) or any(not isinstance(action, str) or action not in ACTIONS for action in actions)
                or ("run-now" in actions and not task)):
            raise ValueError("invalid service actions")
        flags = {key: row.get(key, False) for key in ("recover", "hold", "logs")}
        if any(type(value) is not bool for value in flags.values()) or (flags["recover"] and "start" not in actions):
            raise ValueError("invalid recovery policy")
        result[unit] = {"unit": unit, "name": row["name"], "group": row["group"], "task": task,
                        "actions": tuple(actions), **flags}
    return result


def system_run(args, timeout):
    return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                          timeout=timeout, check=False, env={"LC_ALL": "C", "TZ": "UTC", "PATH": "/usr/bin:/bin"})


def timestamp(value):
    if value and re.fullmatch(r"@\d{1,11}(?:\.\d+)?", value):
        return float(value[1:])
    return None


def next_timer(raw, wall, monotonic):
    realtime = raw.get("NextElapseUSecRealtime", "")
    scheduled = timestamp(realtime)
    if scheduled is None and realtime.endswith(" UTC"):
        try:
            scheduled = calendar.timegm(time.strptime(realtime, "%a %Y-%m-%d %H:%M:%S UTC"))
        except ValueError:
            pass
    span = raw.get("NextElapseUSecMonotonic", "")
    # systemctl prints the monotonic timestamp as a duration since boot.
    tokens = list(SPAN.finditer(span))
    candidate = None
    if tokens and not SPAN.sub("", span).strip():
        elapsed = sum(float(item[1]) * SCALE[item[2]] for item in tokens)
        if elapsed > monotonic:
            candidate = wall + elapsed - monotonic
    times = [value for value in (scheduled, candidate) if value is not None and value >= wall]
    return min(times, default=None)


def read_units(policy, run=system_run):
    ids = sorted({field for row in policy.values() for field in (row["unit"], row["task"]) if field})
    if not ids:
        return {}
    output = run([SYSTEMCTL, "--no-pager", "--timestamp=unix", "show",
                  *(f"--property={field}" for field in FIELDS), "--", *ids], 4)
    # A missing unit can make the batched call nonzero while other records are valid.
    raw = {}
    for record in output.stdout.strip().split("\n\n"):
        props = dict(line.split("=", 1) for line in record.splitlines() if "=" in line)
        if props.get("Id") in ids:
            raw[props["Id"]] = props
    if not raw and output.returncode:
        raise OSError("systemd status unavailable")
    wall, monotonic = time.time(), time.monotonic()
    return {unit: project_unit(raw.get(unit, {}), raw.get(row["task"], {}), row, wall, monotonic)
            for unit, row in policy.items()}


def project_unit(raw, task, row, wall, monotonic):
    if not raw or raw.get("LoadState") != "loaded":
        return UNKNOWN.copy()
    file_state = raw.get("UnitFileState")
    enabled = True if file_state in ENABLED else False if file_state in {"disabled", "masked", "masked-runtime"} else None
    timer = bool(row["task"])
    pairing = not timer or (raw.get("Unit") == row["task"] and task.get("LoadState") == "loaded")
    worker = task if timer else raw
    result = worker.get("Result") or None
    ended = timestamp(worker.get("ExecMainExitTimestamp"))
    started = timestamp(worker.get("ExecMainStartTimestamp"))
    actual_state = raw.get("ActiveState")
    worker_failed = result not in (None, "success") or worker.get("ActiveState") == "failed"
    if not pairing:
        state = "unknown"
    elif actual_state == "failed" or (timer and worker_failed):
        state = "failed"
    elif actual_state == "active" or (actual_state == "inactive" and raw.get("Type") == "oneshot" and ended and result == "success"):
        state = "active"
    elif actual_state == "inactive":
        state = "inactive"
    else:
        state = "unknown"
    return {"state": state, "enabled": enabled, "lastAt": ended or started,
            "result": result if ended or started or worker_failed else None,
            "nextAt": next_timer(raw, wall, monotonic) if timer and actual_state == "active" else None,
            "actualState": actual_state, "taskState": worker.get("ActiveState"), "pairing": pairing,
            "jobResult": worker.get("ExecMainStatus")}


def permitted(row, status, action, *, recover=False):
    if (row["hold"] or action not in row["actions"] or status.get("enabled") is not True
            or not status.get("pairing") or (recover and not row["recover"])):
        return False
    if action == "start":
        return status.get("actualState") == "inactive"
    if action == "restart":
        return status.get("actualState") in {"active", "inactive", "failed"}
    return status.get("taskState") in {"inactive", "failed"}


def manager_logs(row, run=system_run):
    output = run([JOURNALCTL, "--no-pager", "--quiet", "--lines=25", "--output=json",
                  "--output-fields=MESSAGE,PRIORITY,__REALTIME_TIMESTAMP", "--unit", row["task"] or row["unit"],
                  "_PID=1"], 4)
    if output.returncode:
        return {"outcome": "failed", "entries": []}
    entries = []
    for line in output.stdout.splitlines()[-25:]:
        try:
            data = json.loads(line)
            if isinstance(data.get("MESSAGE"), str):
                entries.append({"at": int(data["__REALTIME_TIMESTAMP"]) / 1e6,
                                "priority": int(data.get("PRIORITY", "6")), "message": data["MESSAGE"][:400]})
        except (TypeError, KeyError, ValueError):
            continue
    return {"outcome": "success", "entries": entries}


def perform(policy, unit, action, recover, run=system_run):
    row = policy.get(unit)
    if not row or (action == "logs" and not row["logs"]):
        return {"outcome": "denied"}
    if action == "logs":
        try:
            return manager_logs(row, run)
        except (OSError, subprocess.TimeoutExpired):
            return {"outcome": "failed", "entries": []}
    before = read_units({unit: row}, run)[unit]
    if not permitted(row, before, action, recover=recover):
        return {"outcome": "denied", "before": before["state"]}
    target = row["task"] if action == "run-now" else unit
    verb = "restart" if action == "restart" else "start"
    # Policy picks the target. A fixed job mode prevents replacement of existing jobs.
    command = [SYSTEMCTL, "--no-ask-password", "--job-mode=fail", verb, "--", target]
    try:
        completed = run(command, 18)
        outcome = "success" if completed.returncode == 0 else "failed"
    except subprocess.TimeoutExpired:
        outcome = "timeout"
    except OSError:
        outcome = "failed"
    try:
        after = read_units({unit: row}, run)[unit]
    except (OSError, subprocess.TimeoutExpired):
        after = UNKNOWN
    return {"outcome": outcome, "before": before["state"], "after": after["state"],
            "result": after.get("result"), "exitStatus": after.get("jobResult")}
