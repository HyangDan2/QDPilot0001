"""Focused R4.2 service scope, audit and unchanged economy contracts."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import json
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest

from server import services, service_systemd as systemd, twin
from server.api import Server
from server.eternal import World
from server.r4_api import make_world_handler
from server.store import Store

TIMER = "lab-metrics.timer"
TASK = "lab-metrics.service"
MANUAL = "lab-manual.service"
DISABLED = "lab-disabled.service"
HELD = "lab-held.service"
HEALTHY = "lab-live.service"
AUTH = {"X-HD2Lab-User": "operator", "X-HD2Lab-Role": "admiral"}


def status(state="inactive", enabled=True):
    return {**systemd.UNKNOWN, "state": state, "actualState": state, "enabled": enabled,
            "taskState": "inactive", "pairing": True}


class ServicesTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.file = Path(scratch.name) / "services.json"
        rows = [{"unit": unit, "name": "Private " + unit, "group": "Storage",
                 "actions": ["start", "restart"], "recover": unit != MANUAL}
                for unit in (TIMER, MANUAL, DISABLED, HELD, HEALTHY)]
        rows[0].update(task=TASK, logs=True, actions=["start", "restart", "run-now"])
        rows[3]["hold"] = True
        self.file.write_text(json.dumps(rows))
        self.policy = systemd.load_policy(self.file)
        self.world = World(Store(self.file.with_name("world.sqlite3"), preserve_legacy=True), {})
        self.units = {unit: status() for unit in self.policy}
        self.units[DISABLED] = status(enabled=False)
        self.units[HEALTHY] = status("active")
        self.calls = []

        def inspect(policy):
            return {unit: self.units[unit] for unit in policy}

        def control(unit, action, recover):
            self.calls.append((unit, action, recover))
            before = self.units[unit]["state"]
            self.units[unit] = status("active")
            return {"outcome": "success", "before": before, "after": "active"}

        self.controller = services.Services(self.world, self.policy, inspect, control)
        self.controller.refresh()

    def finish(self):
        self.controller.worker.join(timeout=3)
        self.assertFalse(self.controller.worker.is_alive())
        return self.controller.admin()["history"][0]

    def test_bulk_excludes_held_disabled_manual_and_active(self):
        self.assertEqual(self.controller.admin()["recoverable"], [TIMER])
        self.controller.submit("qa", "op-bulk", "recover-inactive", None)
        audit = self.finish()
        self.assertEqual(self.calls, [(TIMER, "start", True)])
        self.assertEqual((audit["actor"], audit["unit"], audit["outcome"]), ("qa", None, "success"))
        self.assertEqual(audit["targets"], [{"unit": TIMER, "before": "inactive", "after": "active", "outcome": "success"}])

    def test_idempotency_concurrent_execution_and_retry_actor(self):
        entered, release = threading.Event(), threading.Event()
        def control(*args):
            entered.set()
            release.wait(2)
            self.calls.append(args)
            return {"outcome": "success", "before": "inactive", "after": "active"}
        self.controller.control = control
        self.controller.submit("qa", "op-start", "start", TIMER)
        self.assertTrue(entered.wait(1))
        with ThreadPoolExecutor(max_workers=2) as pool:
            duplicate = pool.submit(self.controller.submit, "qa", "op-start", "start", TIMER)
            new = pool.submit(self.controller.submit, "qa", "op-new", "start", TIMER)
            self.assertEqual(duplicate.result()["outcome"], "running")
            with self.assertRaises(twin.Conflict):
                new.result()
        release.set()
        self.finish()
        self.assertEqual(self.controller.submit("qa", "op-start", "start", TIMER)["outcome"], "success")
        with self.assertRaises(twin.Conflict):
            self.controller.submit("different", "op-start", "start", TIMER)
        self.assertEqual(len(self.calls), 1)

    def test_individual_restart_run_failure_timeout_and_database_replay(self):
        self.controller.submit("qa", "op-start", "start", MANUAL)
        self.assertEqual(self.finish()["outcome"], "success")
        self.controller.submit("qa", "op-restart", "restart", MANUAL)
        self.assertEqual(self.finish()["outcome"], "success")
        self.controller.submit("qa", "op-run", "run-now", TIMER)
        self.assertEqual(self.finish()["outcome"], "success")
        for error, expected in ((TimeoutError, "timeout"), (OSError, "failed")):
            def control(*args):
                raise error()
            self.controller.control = control
            self.controller.submit("qa", "op-" + expected, "restart", MANUAL)
            self.assertEqual(self.finish()["outcome"], expected)
        restarted = services.Services(self.world, self.policy)
        self.assertEqual(restarted.submit("qa", "op-run", "run-now", TIMER)["outcome"], "success")
        self.assertEqual(self.world.snapshot(public=True)["world"]["xp"], 0)

    def test_public_projection_and_stale_unknown(self):
        summary = self.controller.summary()
        self.assertEqual((summary["total"], summary["active"], summary["inactive"]), (5, 1, 4))
        self.assertNotIn(".timer", json.dumps(summary))
        self.assertNotIn("Private", json.dumps(summary))
        self.controller.cache = (1, True, self.units)
        self.assertEqual(self.controller.summary()["unknown"], 5)
        self.assertEqual(self.controller.summary()["freshness"], "stale")

    def test_http_auth_private_boundaries_and_existing_reboot(self):
        server = Server(("127.0.0.1", 0), make_world_handler(self.world, services=self.controller))
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        admin = "/admin/idle-ops/api/v1"
        public = "/idle-ops/api/v1"

        def request(method, path, payload=None, headers=None):
            with closing(http.client.HTTPConnection(*server.server_address, timeout=3)) as client:
                client.request(method, path, json.dumps(payload) if payload else None, headers=headers or {})
                response = client.getresponse()
                body = response.read()
                return response.status, json.loads(body) if body else None

        valid = {"opId": "test-release", "unit": TIMER, "action": "start"}
        self.assertEqual(request("POST", admin + "/services/actions", valid)[0], 401)
        self.assertEqual(request("POST", admin + "/services/actions", valid, {"X-HD2Lab-User": "guest"})[0], 403)
        self.assertEqual(request("POST", public + "/services/actions", valid, AUTH)[0], 405)
        self.assertEqual(request("GET", public + "/services/logs", headers=AUTH)[0], 404)
        self.assertEqual(request("GET", admin + "/services/logs?unit=nginx.service", headers=AUTH)[0], 403)
        for payload in ({**valid, "unit": "nginx.service"}, {**valid, "action": "stop"},
                        {**valid, "action": "start; touch /tmp/fail"}, {**valid, "unit": "--system"},
                        {**valid, "unit": TIMER + "\nnginx.service"}):
            self.assertEqual(request("POST", admin + "/services/actions", payload, AUTH)[0], 403)
        self.assertEqual(request("POST", admin + "/services/actions", {**valid, "command": "whoami"}, AUTH)[0], 400)
        live = request("GET", public + "/state")[1]
        self.assertEqual(live["serviceStatus"]["total"], 5)
        self.assertNotIn(TIMER, json.dumps(live))
        self.assertNotIn("serviceStatus", request("GET", public + "/state?demo=1")[1])
        self.assertEqual(request("POST", admin + "/actions", {"opId": "game-only", "action": {"type": "reboot"}}, AUTH)[0], 409)
        self.assertEqual(request("POST", admin + "/services/actions", valid, AUTH)[0], 202)
        self.finish()
        self.assertEqual(request("GET", admin + "/services", headers=AUTH)[1]["history"][0]["outcome"], "success")
        self.assertEqual(request("GET", public + "/state")[1]["world"]["xp"], live["world"]["xp"])

    def test_systemd_oneshot_timer_projection_and_fixed_command(self):
        timer = {"Id": TIMER, "LoadState": "loaded", "Unit": TASK, "UnitFileState": "enabled",
                 "ActiveState": "active", "SubState": "waiting", "NextElapseUSecMonotonic": "10min 30s"}
        worker = {"Id": TASK, "LoadState": "loaded", "Type": "oneshot", "ActiveState": "inactive",
                  "Result": "success", "ExecMainExitTimestamp": "@1009", "ExecMainStatus": "0"}
        row = self.policy[TIMER]
        projected = systemd.project_unit(timer, worker, row, 1000, 600)
        self.assertEqual((projected["state"], projected["lastAt"], projected["nextAt"]), ("active", 1009, 1030))
        self.assertEqual(systemd.project_unit(worker, {}, {"task": None}, 1000, 600)["state"], "active")
        self.assertEqual(systemd.project_unit(timer, {**worker, "Result": "exit-code"}, row, 1000, 600)["state"], "failed")
        self.assertEqual(systemd.project_unit({**timer, "Unit": MANUAL}, worker, row, 1000, 600)["state"], "unknown")
        called = []

        def command(args, timeout):
            called.append(args)
            if "show" in args:
                output = "\n\n".join("\n".join(f"{key}={value}" for key, value in unit.items()) for unit in (timer, worker))
                return subprocess.CompletedProcess(args, 0, output, "")
            raise subprocess.TimeoutExpired(args, timeout)
        self.assertEqual(systemd.perform(self.policy, TIMER, "run-now", False, command)["outcome"], "timeout")
        self.assertEqual(called[1], [systemd.SYSTEMCTL, "--no-ask-password", "--job-mode=fail", "start", "--", TASK])
        self.assertEqual(systemd.perform(self.policy, "nginx; cat", "start", False, command)["outcome"], "denied")
        self.assertEqual(len(called), 3)
