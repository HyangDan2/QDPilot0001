from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
from socketserver import UnixStreamServer
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch

from server.infrastructure import Sampler, load_sources
from server.traffic import TrafficSampler


BOOT_A = "b2cb7cbc-6b36-4a46-9f29-71b51733b523"
BOOT_B = "5a5ae223-bedf-4479-a617-63cbc141ca6f"


class SourceTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="idle-sample-", dir="/tmp")
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.temp = self.folder / "temp"
        self.temp.write_text("49125")
        self.storage = self.folder / "storage.json"
        self.storage.write_text(json.dumps({
            "checked_at": 600, "device_health": "passed", "io_errors": 2,
            "legacy": {"private": 10},
        }))
        self.write("sys/kernel/random/boot_id", BOOT_A + "\n")
        self.write("uptime", "500.00 856.27\n")
        self.write("stat", "cpu 20 0 10 30 0 0 0 0 10000 0\n")
        self.write("meminfo", "MemTotal: 4000 kB\nMemAvailable: 1000 kB\n")
        self.counter("rx_bytes", 100)
        self.counter("tx_bytes", 50)

    def write(self, name, data):
        path = self.folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data)

    def counter(self, name, value):
        self.write("eth0/statistics/" + name, f"{value}\n")

    def sampler(self, callback=lambda **kwargs: None, **extra):
        config = load_sources({
            "temperature_path": str(self.temp),
            "storage_metrics_path": str(self.storage),
            "network_interfaces": ["eth0"],
            "disk_path": "/",
            **extra,
        })
        return Sampler(config, lambda: {"ok": True}, callback, proc_root=self.folder, net_root=self.folder)

    def test_linux_deltas_availability_and_staleness(self):
        source = self.sampler()
        with patch("server.infrastructure.time.time", return_value=1000), patch(
                "server.infrastructure.time.monotonic", return_value=200):
            initial = source.sample_resources()
        self.assertEqual((initial["cpu"], initial["ram"], initial["temperature"]), (None, 75, 49.12))
        self.assertIsNone(initial["network"])
        self.assertGreaterEqual(initial["disk"], 0)
        self.assertEqual(initial["storageHealth"], {
            "state": "stale", "observedAt": 600, "deviceHealth": "passed", "ioErrors": 2,
        })
        self.write("stat", "cpu 40 0 20 70 10 0 0 0 50000 0\n")
        self.counter("rx_bytes", 1100)
        self.counter("tx_bytes", 250)
        with patch("server.infrastructure.time.time", return_value=1010), patch(
                "server.infrastructure.time.monotonic", return_value=210):
            delta = source.sample_resources()
        self.assertEqual(delta["cpu"], 37.5)
        self.assertEqual(delta["network"], {"rxBytesPerSec": 100, "txBytesPerSec": 20})
        self.assertEqual(source.snapshot(1070)["resources"]["state"], "stale")

    def test_counter_reset_boot_change_and_unavailable_fields(self):
        source = self.sampler()
        with patch("server.infrastructure.time.monotonic", return_value=300):
            source.sample_resources()
        self.write("stat", "cpu 1 0 1 1\n")
        self.counter("rx_bytes", 1)
        self.write("meminfo", "MemTotal:\n")
        self.temp.write_text("err")
        with patch("server.infrastructure.time.monotonic", return_value=310):
            reset = source.sample_resources()
        self.assertEqual([reset[k] for k in ("cpu", "ram", "temperature", "network")], [None] * 4)
        self.write("sys/kernel/random/boot_id", BOOT_B)
        self.write("stat", "cpu 20 0 20 20\n")
        self.counter("rx_bytes", 101)
        with patch("server.infrastructure.time.monotonic", return_value=320):
            reboot = source.sample_resources()
        self.assertIsNone(reboot["cpu"])
        self.assertIsNone(reboot["network"])

    def test_designated_health_works_over_real_unix_socket(self):
        path = str(self.folder / "s.sock")

        class AuthHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/health" and self.headers.get("Host") == "auth.example.test":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"status":"ok"}')
                else:
                    self.send_error(400)

            def log_message(self, *_):
                pass

        calls = []
        with UnixStreamServer(path, AuthHandler) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                source = self.sampler(lambda **values: calls.append(values),
                                      admin_auth_socket=path, admin_auth_host="auth.example.test")
                source.sample_resources()
                reading = source.sample_health()
                self.assertEqual((reading["status"], reading["hostUptime"]), ("healthy", 500))
                self.assertEqual(calls[0]["core"], {"idleOps": "healthy", "adminAuth": "healthy"})
                self.assertEqual(calls[0]["boot_id"], BOOT_A)
                self.assertAlmostEqual(calls[0]["resources"]["temperature"], 49.12)
                self.assertEqual(source.snapshot(reading["expiresAt"] + 1)["health"]["status"], "stale")
                source = self.sampler(admin_auth_socket=path, admin_auth_host="other.example.test")
                self.assertEqual(source.sample_health()["status"], "unknown")
                self.assertEqual(source.snapshot()["health"]["hostUptime"], 500)
            finally:
                server.shutdown()
                thread.join()

    def test_config_rejects_unpaired_and_unsuitable_sources(self):
        custom = load_sources({"heat_open_c": 88, "heat_clear_c": 82})
        self.assertEqual((custom.heat_open_c, custom.heat_clear_c), (88, 82))
        with self.assertRaises(ValueError):
            load_sources({"heat_open_c": 76, "heat_clear_c": 78})
        for raw in (
            {"network_interfaces": ["lo"]},
            {"network_interfaces": ["eth0", "eth0"]},
            {"disk_path": "../test"},
            {"traffic_log_path": "/private/metrics"},
            {"admin_auth_socket": "/private/sock"},
            {"admin_auth_socket": "/private/sock", "admin_auth_host": "n\r\nHost:x"},
        ):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                load_sources(raw)
        config = load_sources({"traffic_log_path": "/private/access.r4"}, state_dir=self.folder)
        self.assertEqual(config.traffic_state_path, self.folder / "r4-traffic.json")


class TrafficTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="idle-traffic-", dir="/tmp")
        self.addCleanup(folder.cleanup)
        self.source = Path(folder.name) / "access.r4"
        self.checkpoint = Path(folder.name) / "cursor.json"
        self.log = TrafficSampler(self.source, self.checkpoint)
        self.source.touch()

    def record(self, timestamp, id, kind="request", status=200, sent=10, *, path=None):
        path = self.source if path is None else path
        with path.open("a", encoding="ascii") as stream:
            stream.write(f"r4v1 {timestamp:.3f} {id:032x} {kind} {status} {sent}\n")

    def test_zero_after_baseline_and_count_semantics(self):
        self.record(980, 1)
        self.assertEqual(self.log.sample(1000, 500, BOOT_A)["reason"], "baseline")
        zero = self.log.sample(1060, 560, BOOT_A)
        self.assertEqual((zero["state"], zero["requests"], zero["sessions"]), ("live", 0, None))
        self.record(1062, 2, "page", 200, 200)
        self.record(1063, 3, "page", 304, 0)
        self.record(1065, 4, "page", 500, 40)
        self.record(1066, 5, "download", 206, 300)
        self.record(1067, 6, "request", 204, 0)
        stats = self.log.sample(1120, 620, BOOT_A)
        self.assertEqual([stats[k] for k in ("requests", "pageViews", "downloads", "errors5xx", "bytes")],
                         [5, 2, 1, 1, 540])

    def test_rotate_drain_reopen_and_deduplicate_across_restart(self):
        self.log.sample(1000, 500, BOOT_A)
        self.record(1010, 1)
        self.log.sample(1060, 560, BOOT_A)
        self.record(1070, 2)
        archive = self.source.with_name(self.source.name + ".1")
        self.source.rename(archive)
        self.record(1070, 2)
        self.record(1100, 3)
        restored = TrafficSampler(self.source, self.checkpoint)
        self.assertEqual(restored.sample(1120, 620, BOOT_A)["requests"], 2)
        self.record(1130, 4, path=archive)
        self.record(1150, 5)
        self.assertEqual(restored.sample(1180, 680, BOOT_A)["requests"], 2)
        self.assertEqual(restored.sample(1240, 740, BOOT_A)["requests"], 0)

    def test_daily_boundary_persists_without_duplicate_and_marks_gap(self):
        midnight = 86400 - 9 * 3600
        self.assertEqual(self.log.sample(midnight - 70, 500, BOOT_A)["today"]["coverage"], "unknown")
        self.record(midnight - 15, 1, "download", 200)
        previous = self.log.sample(midnight - 10, 560, BOOT_A)["today"]
        self.assertEqual(previous, {"date": "1970-01-01", "coverage": "partial",
                                    "pageViews": 0, "requests": 1, "downloads": 1})
        self.record(midnight - 1, 2, "page", 200)
        self.record(midnight + 2, 3, "page", 200)
        rotated = self.source.with_name(self.source.name + ".1")
        self.source.rename(rotated)
        self.record(midnight + 2, 3, "page", 200)
        self.record(midnight + 3, 4, "download", 206)
        resumed = TrafficSampler(self.source, self.checkpoint)
        result = resumed.sample(midnight + 50, 620, BOOT_A)
        self.assertEqual(result["requests"], 3)
        self.assertEqual(result["today"], {"date": "1970-01-02", "coverage": "continuous",
                                           "pageViews": 1, "requests": 2, "downloads": 1})
        result = resumed.sample(midnight + 200, 770, BOOT_A)
        self.assertIsNone(result["requests"])
        self.assertEqual((result["today"]["coverage"], result["today"]["requests"]), ("partial", 2))
        self.record(midnight + 220, 5, "page", 304)
        next_window = TrafficSampler(self.source, self.checkpoint).sample(midnight + 260, 830, BOOT_A)
        self.assertEqual(next_window["requests"], 1)
        self.assertEqual(next_window["today"], {"date": "1970-01-02", "coverage": "partial",
                                                "pageViews": 2, "requests": 3, "downloads": 1})

    def test_old_checkpoint_reuses_offset_and_marks_unobserved_history(self):
        self.log.sample(1000, 500, BOOT_A)
        self.record(1010, 1, "page")
        self.log.sample(1060, 560, BOOT_A)
        old = json.loads(self.checkpoint.read_text())
        old["version"] = 1
        old.pop("daily")
        self.checkpoint.write_text(json.dumps(old))
        self.record(1010, 1, "page")
        self.record(1070, 2, "page")
        result = TrafficSampler(self.source, self.checkpoint).sample(1120, 620, BOOT_A)
        self.assertEqual((result["requests"], result["today"]["requests"], result["today"]["coverage"]),
                         (1, 1, "partial"))

    def test_resets_and_missing_coverage_are_never_zero(self):
        self.log.sample(1000, 500, BOOT_A)
        self.record(1010, 1)
        self.log.sample(1060, 560, BOOT_A)
        self.source.write_text("")
        self.record(1070, 2, sent=20)
        self.record(1100, 3, sent=30)
        self.assertEqual(self.log.sample(1120, 620, BOOT_A)["reason"], "gap")
        self.assertEqual(self.log.sample(1240, 740, BOOT_A)["reason"], "gap")
        self.assertEqual(self.log.sample(1230, 750, BOOT_A)["reason"], "gap")
        self.assertEqual(self.log.sample(1300, 810, BOOT_B)["reason"], "gap")
        self.source.rename(self.source.with_name("moved-elsewhere"))
        self.record(1310, 4)
        result = self.log.sample(1360, 870, BOOT_B)
        self.assertEqual((result["reason"], result["requests"]), ("gap", None))

    def test_raw_logs_and_unavailable_paths_are_rejected(self):
        result = self.log.sample(1000, 500, BOOT_A)
        self.assertEqual(result["state"], "unknown")
        self.source.write_text("raw confidential combined log fixture\n")
        result = self.log.sample(1060, 560, BOOT_A)
        self.assertEqual((result["state"], result["bytes"]), ("unknown", None))
        self.assertNotIn("confidential", self.checkpoint.read_text())
        self.source.unlink()
        self.assertEqual(self.log.sample(1120, 620, BOOT_A)["reason"], "unavailable")

    def test_partial_line_waits_for_complete_record(self):
        self.log.sample(1000, 500, BOOT_A)
        with self.source.open("a") as output:
            output.write("r4v1 1058.000 " + f"{42:032x}")
        self.assertEqual(self.log.sample(1060, 560, BOOT_A)["requests"], 0)
        with self.source.open("a") as output:
            output.write(" page 200 32\n")
        self.assertEqual(self.log.sample(1120, 620, BOOT_A)["pageViews"], 1)
