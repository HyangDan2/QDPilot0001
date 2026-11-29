"""Idle Ops service observations, operation dispatch and durable audit."""
import json
import socket
import subprocess
import threading
import time

from .service_systemd import ACTIONS, SOCKET, UNKNOWN, permitted, read_units
from .twin import Conflict

STATE_TTL = 75
STATES = ("active", "inactive", "failed", "unknown")
KIND = "service_control"


def local_controller(unit, action, recover=False):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(29)
        client.connect(SOCKET)
        client.sendall(json.dumps({"unit": unit, "action": action, "recover": recover}).encode() + b"\n")
        with client.makefile("rb") as reader:
            value = json.loads(reader.readline(40_001))
    if not isinstance(value, dict):
        raise ValueError("invalid controller response")
    return value


class Services:
    def __init__(self, world, policy, inspect=read_units, control=local_controller):
        self.world = world
        self.policy = policy
        self.inspect = inspect
        self.control = control
        self.sample_lock = threading.Lock()
        self.cache = (None, False, {})
        self.worker = None
        # Interrupted requests are auditable and intentionally never retried on boot.
        if policy:
            with world.transaction(write=True) as con:
                con.execute("""UPDATE audit_log SET detail_json=json_set(detail_json,'$.outcome','interrupted')
                               WHERE action=? AND json_extract(detail_json,'$.outcome')='running'""", (KIND,))

    def refresh(self, force=False):
        if not self.policy or not self.sample_lock.acquire(blocking=False):
            return
        try:
            last = self.cache[0]
            if not force and last and time.time() - last < 3:
                return
            try:
                self.cache = (time.time(), True, self.inspect(self.policy))
            except (OSError, subprocess.TimeoutExpired):
                self.cache = (self.cache[0], False, {})
        finally:
            self.sample_lock.release()

    def current(self):
        observed, available, status = self.cache
        valid = available and 0 <= time.time() - observed <= STATE_TTL
        return {"observedAt": observed, "freshness": "live" if valid else "stale" if observed else "unknown"}, (
            status if valid else {})

    def summary(self):
        freshness, status = self.current()
        groups = {}
        for unit, row in self.policy.items():
            counters = groups.setdefault(row["group"], dict.fromkeys(STATES, 0))
            counters[status.get(unit, UNKNOWN)["state"]] += 1
        totals = {state: sum(group[state] for group in groups.values()) for state in STATES}
        return {**freshness, "total": len(self.policy), **totals,
                "groups": [{"name": name, "total": sum(count.values()), **count} for name, count in groups.items()]}

    @staticmethod
    def _entry(row):
        return {"at": row["created_at"], "actor": row["actor"], **json.loads(row["detail_json"])}

    def admin(self, refresh=False):
        if refresh:
            self.refresh()
        freshness, status = self.current()
        units = []
        for unit, row in self.policy.items():
            state = status.get(unit, UNKNOWN)
            units.append({"unit": unit, "name": row["name"], "group": row["group"],
                          **{key: state.get(key) for key in UNKNOWN},
                          "hold": row["hold"], "logs": row["logs"],
                          "actions": [action for action in row["actions"] if permitted(row, state, action)]})
        with self.world.transaction() as con:
            entries = [self._entry(row) for row in con.execute(
                "SELECT * FROM audit_log WHERE action=? ORDER BY id DESC LIMIT 25", (KIND,))]
        recoverable = [unit for unit, row in self.policy.items()
                       if permitted(row, status.get(unit, UNKNOWN), "start", recover=True)]
        return {**freshness, "units": units, "recoverable": recoverable, "history": entries}

    def logs(self, unit):
        if unit not in self.policy or not self.policy[unit]["logs"]:
            raise PermissionError("log scope")
        return self._invoke(unit, "logs")

    def _invoke(self, unit, action, recover=False):
        try:
            return self.control(unit, action, recover)
        except TimeoutError:
            return {"outcome": "timeout"}
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return {"outcome": "failed"}

    def submit(self, actor, op_id, action, unit):
        bulk = action == "recover-inactive"
        if bulk:
            if unit is not None:
                raise ValueError("unexpected service target")
        elif action not in ACTIONS or not isinstance(unit, str) or unit not in self.policy:
            raise PermissionError("service scope")
        elif action not in self.policy[unit]["actions"] or self.policy[unit]["hold"]:
            raise PermissionError("service policy")
        with self.world.transaction(write=True) as con:
            old = con.execute("""SELECT * FROM audit_log WHERE action=? AND json_extract(detail_json,'$.opId')=?
                                 ORDER BY id DESC LIMIT 1""", (KIND, op_id)).fetchone()
            if old:
                entry = self._entry(old)
                if (entry["actor"], entry["action"], entry["unit"]) != (actor, action, unit):
                    raise Conflict("operation ID already used")
                return entry
            if con.execute("""SELECT 1 FROM audit_log WHERE action=? AND json_extract(detail_json,'$.outcome')='running'
                              LIMIT 1""", (KIND,)).fetchone():
                raise Conflict("a service operation is still running")
            at = time.time()
            _, status = self.current()
            candidates = [u for u, row in self.policy.items() if permitted(
                row, status.get(u, UNKNOWN), "start", recover=True)] if bulk else [unit]
            record = {"opId": op_id, "action": action, "unit": unit, "outcome": "running", "targets": []}
            rowid = con.execute("INSERT INTO audit_log(created_at,actor,action,detail_json) VALUES(?,?,?,?)",
                                (at, actor, KIND, json.dumps(record))).lastrowid
        self.worker = threading.Thread(target=self._execute, args=(rowid, record, candidates), name="service-operation", daemon=True)
        self.worker.start()
        return {"at": at, "actor": actor, **record}

    def _execute(self, rowid, record, candidates):
        result = {**record, "outcome": "failed"}
        try:
            action = record["action"]
            bulk = action == "recover-inactive"
            units = {unit: self.policy[unit] for unit in candidates}
            current = self.inspect(units)
            verb = "start" if bulk else action
            targets = []
            for unit, row in units.items():
                before = current.get(unit, UNKNOWN)["state"]
                if permitted(row, current.get(unit, UNKNOWN), verb, recover=bulk):
                    response = self._invoke(unit, verb, bulk)
                    if "after" not in response:
                        try:
                            response["after"] = self.inspect({unit: row}).get(unit, UNKNOWN)["state"]
                        except (OSError, subprocess.TimeoutExpired):
                            response["after"] = "unknown"
                    targets.append({"unit": unit, "before": before, **response})
                elif not bulk:
                    targets.append({"unit": unit, "before": before, "after": before, "outcome": "denied"})
            outcomes = {target["outcome"] for target in targets}
            result.update(targets=targets, outcome=(
                "no-targets" if not targets else "success" if outcomes == {"success"} else
                "partial" if "success" in outcomes else next(iter(outcomes)) if len(outcomes) == 1 else "failed"))
        except (OSError, subprocess.TimeoutExpired):
            pass
        finally:
            self.refresh(force=True)
            with self.world.transaction(write=True) as con:
                con.execute("UPDATE audit_log SET detail_json=? WHERE id=?", (json.dumps(result), rowid))
