"""Focused R4 economy, migration and HTTP contracts."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

from server import backup, eternal, github, twin
from server.api import Server
from server.r4_api import make_world_handler
from server.store import Store
from tests.test_twin import NOW, Source, iso, make_commit, registry


class EternalTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "idle.sqlite3"
        self.store = Store(self.path, preserve_legacy=True)
        self.projects = registry()

    def world(self):
        return eternal.World(self.store, self.projects, now=NOW)

    def record(self, world, seconds, health="healthy", temperature=50, boot="first", wall=None):
        return world.ingest_health(
            boot_id=boot, monotonic=seconds, observed_at=NOW + (seconds if wall is None else wall),
            core={"idleOps": health, "adminAuth": "healthy"}, resources={"temperature": temperature},
        )

    def test_v8_upgrade_preserves_history_and_records_conflict_once(self):
        legacy = twin.Twin(self.store, self.projects)
        with legacy.transaction(write=True) as con:
            con.execute("UPDATE twin_projects SET xp=1320,reboots=2,run_commits=104,public_verified=1 WHERE repo=1")
            con.execute("UPDATE twin_projects SET xp=3000,reboots=9,run_commits=300 WHERE repo=2")
            con.execute("INSERT INTO twin_commits VALUES(1,?,?),(2,?,?)", ("secretA", 1310, "secretB", 3000))
            con.execute("INSERT INTO audit_log(created_at,actor,action,detail_json) VALUES(?,?,?,?)",
                        (NOW, "system", "previous_recovery", "{}"))
            for table in eternal.TABLES:
                con.execute("DROP TABLE " + table)
            con.execute("PRAGMA user_version=8")
        self.assertTrue(backup.verify_database(self.path)["ok"])
        before = self.store.backup(kind="pre-deploy", now=NOW)
        self.store = Store(self.path, preserve_legacy=True)
        first = self.world().snapshot(now=NOW)
        second = self.world().snapshot(now=NOW)
        self.assertEqual(first, second)
        self.assertEqual(first["migration"], {"status": "applied", "at": NOW, "conflicts": 1})
        self.assertEqual((first["world"]["xp"], first["world"]["runCommits"], first["world"]["bonusBps"]),
                         (1320, 104, 12000))
        self.assertEqual(backup.verify_database(self.path)["schemaVersion"], 9)
        with self.world().transaction() as con:
            self.assertEqual(con.execute("SELECT count(*) FROM audit_log WHERE action='r4_world_migration'").fetchone()[0], 1)
            self.assertEqual(con.execute("SELECT sum(xp) FROM twin_commits").fetchone()[0], 4310)
        with closing(sqlite3.connect(before)) as con:
            self.assertEqual(con.execute("PRAGMA user_version").fetchone()[0], 8)

    def test_real_commit_dedup_world_reboot_and_revocation(self):
        world = self.world()
        source, private = Source(), Source(repo=2)
        self.assertEqual(github.collect(world, 1, source, NOW)["xp"], 0)
        self.assertEqual(github.collect(world, 2, private, NOW)["xp"], 0)
        commits = [make_commit(f"{i:040x}", NOW + 1) for i in range(100, 200)]
        source.commits, source.head = commits, commits[-1]["sha"]
        self.assertEqual(github.collect(world, 1, source, NOW + 30)["xp"], 1000)
        self.assertEqual(github.collect(world, 1, source, NOW + 60, recover=True)["xp"], 0)
        private.commits, private.head = commits, commits[-1]["sha"]
        github.collect(world, 2, private, NOW + 90)
        self.assertEqual(world.snapshot(public=True, now=NOW + 90)["world"]["todayEligibleCommits"], 100)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: world.reboot("first-reboot", "admin", now=NOW + 100), range(2)))
        self.assertEqual({ret["duplicate"] for ret in results}, {True, False})
        self.assertTrue(all(ret["world"]["xp"] == 1000 for ret in results))
        self.assertTrue(all(ret["world"]["runCommits"] == 0 for ret in results))
        with self.assertRaises(twin.Conflict):
            world.reboot("first-reboot", "different", now=NOW + 100)
        source.head = "a" * 40
        source.commits.append(make_commit(source.head, NOW + 110))
        self.assertEqual(github.collect(world, 1, source, NOW + 120)["xp"], 11)
        self.assertEqual(world.snapshot(public=True, now=NOW + 120)["world"]["xp"], 1011)
        self.assertEqual(world.snapshot(now=NOW + eternal.DAY)["world"]["todayEligibleCommits"], 0)
        world.hide(1)
        hidden = world.snapshot(public=True, since=1, now=NOW + 130)
        self.assertEqual((hidden["world"]["xp"], hidden["world"]["runCommits"], hidden["world"]["bonusBps"]),
                         (0, 0, 10000))
        self.assertEqual(hidden["events"], [])
        self.assertTrue(hidden["cursorReset"])
        with world.transaction() as con:
            self.assertEqual(con.execute("SELECT xp FROM r4_repo_progress WHERE repo=1").fetchone()[0], 1011)

    def test_complete_day_fractional_restart_and_concurrent_last_sample(self):
        world = self.world()
        for tick in range(2880):
            self.record(world, tick * 30.0)
        self.record(world, 86399.75)
        self.assertEqual(world.snapshot(now=NOW + 86399.75)["world"]["uptimeXp"], 0)
        world = self.world()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.record(world, 86400.25), range(2)))
        self.assertEqual({True, False}, set(results))
        result = world.snapshot(now=NOW + 86400.25)
        self.assertEqual(result["world"]["uptimeXp"], 10)
        self.assertEqual(result["world"]["runCommits"], 0)
        self.assertEqual(result["world"]["nextUptimeRewardSeconds"], 86400)
        self.assertEqual([event["type"] for event in result["events"]], ["uptime_xp"])
        with world.transaction() as con:
            self.assertEqual(con.execute("SELECT healthy_seconds FROM r4_core").fetchone()[0], 86400.25)
            self.assertEqual(con.execute("SELECT count(*) FROM r4_uptime_awards").fetchone()[0], 1)

    def test_unknown_outage_gap_clock_rollback_and_matching_incidents(self):
        world = self.world()
        for seconds in (0, 30):
            self.record(world, seconds)
        for seconds in (60, 90, 120):
            self.record(world, seconds, "unhealthy", 83)
        state = world.snapshot(now=NOW + 120)
        ids = {item["id"] for item in state["incidents"]}
        self.assertEqual(ids, {"infra-health", "infra-heat"})
        self.record(world, 150, "unknown", None)
        self.record(world, 180, "healthy", 78)
        self.record(world, 240, "healthy", 74)
        self.record(world, 270, "healthy", 74, wall=215)
        self.record(world, 300, "healthy", 74, wall=245)
        self.assertEqual(world.snapshot(now=NOW + 300)["world"]["healthySeconds"], 60)
        self.record(world, 330, "healthy", 74, wall=275)
        self.record(world, 360, "healthy", 74, wall=305)
        result = world.snapshot(now=NOW + 360)
        self.assertEqual(result["incidents"], [])
        self.assertEqual({event["incidentId"] for event in result["events"]
                          if event["type"] == "incident_resolved"}, ids)
        self.record(world, 1, boot="second", wall=335)
        self.assertEqual(world.snapshot(now=NOW + 390)["world"]["healthySeconds"], 120)
        self.assertEqual(world.snapshot(now=NOW + 390)["world"]["uptimeXp"], 0)

    def test_issue_incidents_and_bounded_presentation_events(self):
        world = self.world()
        source = Source()
        github.collect(world, 1, source, NOW)
        source.issues = [{"id": 77, "title": "do not disclose", "labels": [{"name": "bug"}],
                          "state": "open", "updated_at": iso(NOW + 1)}]
        github.collect(world, 1, source, NOW + 2)
        opened = world.snapshot(public=True, now=NOW + 2)
        incident_id = opened["incidents"][0]["id"]
        self.assertEqual(opened["events"][0]["incidentId"], incident_id)
        source.issues[0].update(state="closed", state_reason="completed", updated_at=iso(NOW + 3))
        github.collect(world, 1, source, NOW + 4)
        closed = world.snapshot(public=True, since=opened["cursor"], now=NOW + 4)
        self.assertEqual(closed["incidents"], [])
        self.assertEqual([(e["type"], e["incidentId"]) for e in closed["events"]], [("incident_resolved", incident_id)])
        self.assertNotIn("do not disclose", json.dumps(closed))
        with world.transaction(write=True) as con:
            for tick in range(twin.EVENT_RETENTION + 5):
                eternal.emit(con, NOW + 10 + tick, "commit", repo=1, amount=1)
            self.assertEqual(con.execute("SELECT count(*) FROM r4_events").fetchone()[0], twin.EVENT_RETENTION)
            self.assertEqual(con.execute("SELECT count(*) FROM r4_core").fetchone()[0], 1)
        current = world.snapshot(public=True, since=opened["cursor"], now=NOW + 2000)
        self.assertTrue(current["cursorReset"])
        self.assertEqual(len(current["events"]), twin.EVENT_LIMIT)
        self.assertEqual(current["world"]["xp"], 0)

    def test_public_projection_and_http_mutation_boundaries(self):
        world = self.world()
        class Sources:
            def snapshot(self, now):
                return {"health": {"status": "stale", "core": {"adminAuth": "unknown"}, "path": "secret"},
                        "resources": {"state": "live", "observedAt": now, "cpu": 4, "ram": 67,
                                      "network": {"rxBytesPerSec": 15, "txBytesPerSec": 10, "interface": "secret"}},
                        "traffic": {"state": "stale", "requests": 0, "sessions": 44, "log": "secret"}}
        world.sources = Sources()
        world.public_metrics = frozenset({"cpu", "network"})
        server = Server(("127.0.0.1", 0), make_world_handler(world))
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        admin = "/admin/idle-ops/api/v1"
        public = "/idle-ops/api/v1"
        auth = {"X-HD2Lab-User": "tester", "X-HD2Lab-Role": "admiral"}
        def request(method, path, action=None, headers=None):
            connection = http.client.HTTPConnection(*server.server_address, timeout=5)
            try:
                body = json.dumps({"action": action, "opId": "test-world-op"}) if action is not None else None
                connection.request(method, path, body, headers or {})
                ret = connection.getresponse()
                content = ret.read()
                return ret.status, json.loads(content) if content else None
            finally:
                connection.close()

        result = request("GET", public + "/state")[1]
        self.assertEqual(result["version"], 2)
        payload = json.dumps(result)
        for private in ("secret", "PRIVATE-REPO", "sourceDetails", "telemetry", "migration", "projects"):
            self.assertNotIn(private, payload)
        self.assertEqual(result["infrastructure"]["resources"]["cpu"], 4)
        self.assertIsNone(result["infrastructure"]["resources"]["ram"])
        self.assertEqual(result["infrastructure"]["traffic"]["requests"], 0)
        self.assertIsNone(result["infrastructure"]["traffic"]["sessions"])
        self.assertEqual(result["infrastructure"]["health"]["status"], "stale")
        self.assertEqual(request("POST", public + "/actions", {"type": "reboot"})[0], 405)
        self.assertEqual(request("GET", admin + "/state")[0], 401)
        self.assertEqual(request("GET", admin + "/state", headers={"X-HD2Lab-User": "tester"})[0], 403)
        self.assertIn("migration", request("GET", admin + "/state", headers=auth)[1])
        self.assertIn("collection", request("GET", admin + "/integrations", headers=auth)[1])
        for action in ({"type": "reboot", "projectId": self.projects[1]["id"]},
                       {"type": "reset"}, {"type": "buyServer"}, {"type": "buyUpgrade"}, {"type": "kill"}):
            self.assertEqual(request("POST", admin + "/actions", action, auth)[0], 400)
        self.assertEqual(request("POST", admin + "/actions", {"type": "reboot"}, auth)[0], 409)
        self.assertTrue(request("GET", public + "/state?demo=1")[1]["demo"])
        self.assertEqual(request("GET", public + "/state")[1]["world"]["xp"], 0)


if __name__ == "__main__":
    unittest.main()
