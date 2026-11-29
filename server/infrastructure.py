"""Bounded, unprivileged host observations for Eternal Core."""

from copy import deepcopy
from dataclasses import dataclass
import errno
import http.client
import json
import logging
import os
from pathlib import Path
import re
import socket
import sqlite3
import threading
import time
import uuid

from .traffic import TrafficSampler, kst_date, unknown_traffic


RESOURCE_INTERVAL = 10
HEALTH_INTERVAL = 30
TRAFFIC_INTERVAL = 60
RESOURCE_MAX_AGE = 25
HEALTH_MAX_AGE = 45
TRAFFIC_MAX_AGE = 90
STORAGE_MAX_AGE = 300
NETWORK_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}")
HOST_LABEL = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SourceConfig:
    disk_path: Path = None
    temperature_path: Path = None
    network_interfaces: tuple = ()
    storage_metrics_path: Path = None
    admin_auth_socket: Path = None
    admin_auth_host: str = None
    traffic_log_path: Path = None
    traffic_state_path: Path = None
    heat_open_c: float = 80
    heat_clear_c: float = 75


def load_sources(raw=None, *, state_dir=None):
    if isinstance(raw, str):
        raw = json.loads(raw)
    raw = {} if raw is None else raw
    fields = set(SourceConfig.__dataclass_fields__)
    if not isinstance(raw, dict) or raw.keys() - fields:
        raise ValueError("invalid R4 source settings")
    names = raw.get("network_interfaces", [])
    if (not isinstance(names, list) or len(names) > 8
            or not all(isinstance(name, str) and NETWORK_NAME.fullmatch(name) for name in names)
            or len(set(names)) != len(names) or "lo" in names):
        raise ValueError("invalid R4 network interface allowlist")
    host = raw.get("admin_auth_host")
    if host is not None and (not isinstance(host, str) or len(host) > 253
                             or not all(HOST_LABEL.fullmatch(label) for label in host.split("."))):
        raise ValueError("invalid R4 admin-auth hostname")
    hot, cool = raw.get("heat_open_c", 80), raw.get("heat_clear_c", 75)
    if not (_bounded(cool, 0, 110) and _bounded(hot, cool + 1, 120)):
        raise ValueError("invalid R4 temperature thresholds")
    paths = {}
    for name in fields - {"network_interfaces", "admin_auth_host", "heat_open_c", "heat_clear_c"}:
        value = raw.get(name)
        if value is not None:
            if (not isinstance(value, str) or not value.startswith("/")
                    or "\0" in value or ".." in Path(value).parts):
                raise ValueError("R4 source paths must be absolute")
            paths[name] = Path(value)
    if ("admin_auth_socket" in paths) != (host is not None):
        raise ValueError("R4 admin-auth requires both a socket and its trusted hostname")
    if "traffic_log_path" in paths:
        if "traffic_state_path" not in paths:
            if state_dir is None:
                raise ValueError("traffic requires a private checkpoint directory")
            paths["traffic_state_path"] = Path(state_dir).absolute() / "r4-traffic.json"
        if paths["traffic_log_path"] == paths["traffic_state_path"]:
            raise ValueError("traffic source and checkpoint must differ")
    elif "traffic_state_path" in paths:
        raise ValueError("traffic_state_path requires a traffic source")
    return SourceConfig(network_interfaces=tuple(names), admin_auth_host=host,
                        heat_open_c=hot, heat_clear_c=cool, **paths)


def _read(path, limit=65536):
    try:
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
        return data.decode("ascii") if len(data) <= limit else None
    except (OSError, UnicodeError):
        return None


def _bounded(value, low, high):
    return type(value) in (int, float) and low <= value <= high


def _stamp(wall, value, max_age):
    return _bounded(value, wall - max_age, wall)


def _cpu(path):
    data = _read(path)
    if data is None:
        return None
    try:
        fields = data.splitlines()[0].split()
        if fields[0] != "cpu":
            return None
        values = tuple(int(field) for field in fields[1:9])
        return values if len(values) >= 4 and min(values) >= 0 else None
    except (IndexError, ValueError):
        return None


def _cpu_usage(current, prior):
    if current is None or prior is None or len(current) != len(prior):
        return None
    delta = [value - previous for value, previous in zip(current, prior)]
    total = sum(delta)
    if total <= 0 or min(delta) < 0:
        return None
    return round(100 * (total - sum(delta[3:5])) / total, 2)


def _memory(path):
    data = _read(path)
    if data is None:
        return None
    totals = {}
    for line in data.splitlines():
        key, _, fields = line.partition(":")
        if key in ("MemAvailable", "MemTotal"):
            parts = fields.split()
            if len(parts) != 2 or parts[1] != "kB" or not parts[0].isdecimal() or len(parts[0]) > 16:
                return None
            totals[key] = int(parts[0])
    total, available = totals.get("MemTotal", 0), totals.get("MemAvailable")
    return round(100 * (total - available) / total, 2) if total and _bounded(available, 0, total) else None


def _disk(path):
    if path is None or not os.path.ismount(path):
        return None
    try:
        size = os.statvfs(path)
        if size.f_blocks <= 0 or size.f_frsize <= 0 or not (0 <= size.f_bavail <= size.f_bfree <= size.f_blocks):
            return None
        total = size.f_blocks * size.f_frsize
        used = (size.f_blocks - size.f_bfree) * size.f_frsize
        return {"percent": round(100 * used / total, 2), "usedBytes": used, "totalBytes": total,
                "availableBytes": size.f_bavail * size.f_frsize}
    except OSError:
        return None


def _boot(path):
    data = _read(path, 64)
    try:
        return str(uuid.UUID(data.strip())) if data else None
    except ValueError:
        return None


def _uptime(path):
    data = _read(path, 128)
    try:
        seconds = float(data.split()[0]) if data else None
        return seconds if _bounded(seconds, 0, 100 * 365.25 * 86400) else None
    except (IndexError, ValueError):
        return None


def _temperature(path):
    data = _read(path, 32) if path else None
    try:
        value = int(data.strip()) / 1000 if data else None
        return round(value, 2) if _bounded(value, -50, 150) else None
    except ValueError:
        return None


def _network(root, names):
    counters = {}
    for name in names:
        values = []
        for field in ("rx_bytes", "tx_bytes"):
            raw = _read(root / name / "statistics" / field, 32)
            if not raw or not raw.strip().isdecimal():
                return {}
            values.append(int(raw))
        counters[name] = values
    return counters


def _network_rate(current, previous, elapsed):
    if not current or previous.keys() != current.keys() or not 0 < elapsed <= RESOURCE_MAX_AGE:
        return None
    rx = tx = 0
    for name, (received, sent) in current.items():
        old_rx, old_tx = previous[name]
        if received < old_rx or sent < old_tx:
            return None
        rx += received - old_rx
        tx += sent - old_tx
    return {"rxBytesPerSec": round(rx / elapsed, 2), "txBytesPerSec": round(tx / elapsed, 2)}


def _storage_health(path, now):
    unknown = {"state": "unknown", "observedAt": None, "deviceHealth": None, "ioErrors": None}
    data = _read(path) if path else None
    if not data:
        return unknown
    try:
        value = json.loads(data)
    except (ValueError, RecursionError):
        return unknown
    if not isinstance(value, dict) or not _bounded(value.get("checked_at"), 0, now):
        return unknown
    when = value["checked_at"]
    status = value.get("device_health")
    io_errors = value.get("io_errors")
    return {
        "state": "live" if _stamp(now, when, STORAGE_MAX_AGE) else "stale",
        "observedAt": when,
        "deviceHealth": status if status in ("passed", "failed") else None,
        "ioErrors": io_errors if type(io_errors) is int and 0 <= io_errors <= (1 << 53) - 1 else None,
    }


class _UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=1)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def _auth_health(path, host):
    if path is None:
        return "unknown"
    conn = _UnixHTTP(path)
    try:
        conn.request("GET", "/health", headers={"Host": host, "Connection": "close"})
        response = conn.getresponse()
        if 500 <= response.status <= 599:
            return "unhealthy"
        if response.status == 200:
            raw = response.read(1025)
            if len(raw) <= 1024 and json.loads(raw) == {"status": "ok"}:
                return "healthy"
    except OSError as exc:
        if exc.errno == errno.ECONNREFUSED:
            return "unhealthy"
    except (http.client.HTTPException, ValueError, RecursionError):
        pass
    finally:
        conn.close()
    return "unknown"


def _ready_health(readiness):
    try:
        result = readiness()
        ok = result.get("ok") if isinstance(result, dict) else None
        return {True: "healthy", False: "unhealthy"}[ok] if type(ok) is bool else "unknown"
    except (OSError, sqlite3.Error):
        return "unknown"


def _blank_resources():
    return {
        "state": "unknown", "observedAt": None, "cpu": None, "ram": None, "disk": None,
        "temperature": None, "network": None, "diskBytes": None,
        "storageHealth": _storage_health(None, 0),
    }


def _blank_health():
    return {"status": "unknown", "observedAt": None, "expiresAt": None, "hostUptime": None,
            "core": {"idleOps": "unknown", "adminAuth": "unknown"}}


class Sampler:
    """Serve the latest completed observations without I/O on snapshot reads."""

    def __init__(self, config, readiness, ingest_health, *, proc_root="/proc", net_root="/sys/class/net"):
        self.config = config
        self.readiness = readiness
        self.ingest_health = ingest_health
        self.proc_root = Path(proc_root)
        self.net_root = Path(net_root)
        self.lock = threading.Lock()
        self.exit = threading.Event()
        self.thread = None
        self.resources = _blank_resources()
        self.health = _blank_health()
        self.traffic = unknown_traffic()
        self.previous = None
        self.sample_services = None
        self.traffic_source = (
            TrafficSampler(config.traffic_log_path, config.traffic_state_path)
            if config.traffic_log_path else None
        )

    def start(self):
        if self.thread is not None:
            return
        self.thread = threading.Thread(target=self._loop, name="r4-sources", daemon=True)
        self.thread.start()

    def stop(self):
        self.exit.set()
        if self.thread:
            self.thread.join(timeout=3)

    def _loop(self):
        schedule = [[0, RESOURCE_INTERVAL, self.sample_resources],
                    [0, HEALTH_INTERVAL, self.sample_health]]
        if self.sample_services:
            schedule.append([0, HEALTH_INTERVAL, self.sample_services])
        if self.traffic_source:
            schedule.append([0, TRAFFIC_INTERVAL, self.sample_traffic])
        while not self.exit.is_set():
            for task in schedule:
                now = time.monotonic()
                if task[0] <= now:
                    task[0] = now + task[1]
                    try:
                        task[2]()
                    except (OSError, sqlite3.Error, ValueError) as exc:
                        logger.warning("R4 observation failed (%s)", type(exc).__name__)
                if self.exit.is_set():
                    return
            self.exit.wait(max(0, min(task[0] for task in schedule) - time.monotonic()))

    def sample_resources(self):
        now = time.time()
        mono = time.monotonic()
        boot = _boot(self.proc_root / "sys/kernel/random/boot_id")
        cpu = _cpu(self.proc_root / "stat")
        net = _network(self.net_root, self.config.network_interfaces)
        disk = _disk(self.config.disk_path)
        first = self.previous
        valid_delta = first and boot and boot == first[0] and 0 < mono - first[1] <= RESOURCE_MAX_AGE
        metrics = {
            "observedAt": now,
            "cpu": _cpu_usage(cpu, first[2]) if valid_delta else None,
            "ram": _memory(self.proc_root / "meminfo"),
            "disk": disk["percent"] if disk else None,
            "diskBytes": {key: val for key, val in disk.items() if key != "percent"} if disk else None,
            "temperature": _temperature(self.config.temperature_path),
            "network": _network_rate(net, first[3], mono - first[1]) if valid_delta else None,
            "storageHealth": _storage_health(self.config.storage_metrics_path, now),
        }
        if any(metrics[key] is not None for key in ("cpu", "ram", "disk", "temperature", "network")):
            metrics["state"] = "live"
        else:
            metrics["state"] = "unknown"
        with self.lock:
            self.resources = metrics
        self.previous = (boot, mono, cpu, net)
        return metrics

    def sample_health(self):
        core = {
            "idleOps": _ready_health(self.readiness),
            "adminAuth": _auth_health(self.config.admin_auth_socket, self.config.admin_auth_host),
        }
        boot = _boot(self.proc_root / "sys/kernel/random/boot_id")
        now, mono = time.time(), time.monotonic()
        usable = boot is not None
        status = "unknown"
        if usable and "unhealthy" in core.values():
            status = "unhealthy"
        elif usable and all(value == "healthy" for value in core.values()):
            status = "healthy"
        health = {"status": status, "observedAt": now, "expiresAt": now + HEALTH_MAX_AGE,
                  "hostUptime": _uptime(self.proc_root / "uptime"), "core": core}
        with self.lock:
            self.health = health
        if usable:
            resources = self.snapshot(now)["resources"]
            self.ingest_health(boot_id=boot, monotonic=mono, observed_at=now, core=core,
                               resources=resources if resources["state"] == "live" else {})
        return health

    def sample_traffic(self):
        result = self.traffic_source.sample(time.time(), time.monotonic(),
                                            _boot(self.proc_root / "sys/kernel/random/boot_id"))
        with self.lock:
            self.traffic = result
        return result

    def snapshot(self, now=None):
        now = time.time() if now is None else now
        with self.lock:
            health = deepcopy(self.health)
            resources = deepcopy(self.resources)
            traffic = deepcopy(self.traffic)
        if health["status"] in ("healthy", "unhealthy") and not _stamp(now, health["observedAt"], HEALTH_MAX_AGE):
            health["lastStatus"] = health["status"]
            health["status"] = "stale"
        for values, age in ((resources, RESOURCE_MAX_AGE), (traffic, TRAFFIC_MAX_AGE),
                            (resources["storageHealth"], STORAGE_MAX_AGE)):
            if values["state"] == "live" and not _stamp(now, values["observedAt"], age):
                values["state"] = "stale"
        if traffic.get("today") and traffic["today"]["date"] != kst_date(now):
            traffic["today"] = None
        traffic["expiresAt"] = traffic["observedAt"] + TRAFFIC_MAX_AGE if traffic["state"] == "live" else None
        return {"health": health, "resources": resources, "traffic": traffic}
