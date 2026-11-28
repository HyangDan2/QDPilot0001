"""Read only the versioned privacy-minimized traffic stream.

The checkpoint contains file offsets and short-lived random request IDs.
Neither access log records nor request IDs enter the game database or API.
"""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time


MAX_BATCH_BYTES = 512 * 1024
MAX_STATE_BYTES = 1152 * 1024
MAX_RECENT = 16384
MAX_WINDOW = 90
MAX_RECORD_SKEW = 5
DEDUP_AGE = 120
MAX_SAFE_INT = (1 << 53) - 1
ANCHOR_BYTES = 120
DAY = 86400
KST = 9 * 3600
DAILY_FIELDS = ("requests", "pageViews", "downloads")
RECORD = re.compile(rb"r4v1 ([0-9]{1,13}(?:\.[0-9]{1,3})?) ([a-f0-9]{32}) "
                    rb"(request|page|download) ([1-5][0-9]{2}) ([0-9]{1,16})")
DIGEST = re.compile(r"[a-f0-9]{64}")
REQUEST_ID = re.compile(r"[a-f0-9]{32}")


class TrafficGap(ValueError):
    pass


def unknown_traffic(reason="unconfigured", observed_at=None):
    return {
        "state": "unknown", "observedAt": observed_at, "reason": reason,
        "requests": None, "pageViews": None, "downloads": None, "errors5xx": None,
        "bytes": None, "sessions": None, "windowSeconds": None,
    }


@contextmanager
def _regular_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        meta = os.fstat(stream.fileno())
        if not stat.S_ISREG(meta.st_mode):
            raise TrafficGap("not a regular file")
        yield stream, meta


def _anchor(stream, offset):
    length = min(offset, ANCHOR_BYTES)
    stream.seek(offset - length)
    data = stream.read(length)
    if len(data) != length:
        raise TrafficGap("source truncated")
    return hashlib.sha256(data).hexdigest()


def _cursor(stream, meta, offset):
    return [meta.st_dev, meta.st_ino, offset, _anchor(stream, offset)]


def _tail(stream, meta):
    length = min(meta.st_size, 2 * ANCHOR_BYTES)
    start = meta.st_size - length
    stream.seek(start)
    data = stream.read(length)
    if len(data) != length:
        raise TrafficGap("source truncated")
    last_newline = data.rfind(b"\n")
    before_last = data.rfind(b"\n", 0, last_newline) if last_newline >= 0 else -1
    if (start and before_last < 0
            or last_newline >= 0 and not RECORD.fullmatch(data[before_last + 1:last_newline])):
        raise TrafficGap("tail does not identify the minimized log format")
    return _cursor(stream, meta, start + last_newline + 1)


def _regular_checkpoint(cursor):
    return (isinstance(cursor, list) and len(cursor) == 4
            and all(type(n) is int and n >= 0 for n in cursor[:3])
            and isinstance(cursor[3], str) and DIGEST.fullmatch(cursor[3]))


def _records(stream, meta, old, budget):
    offset = old[2]
    if meta.st_size < offset or _anchor(stream, offset) != old[3]:
        raise TrafficGap("source reset")
    size = meta.st_size - offset
    if size > budget:
        raise TrafficGap("read budget exceeded")
    stream.seek(offset)
    data = stream.read(size)
    if len(data) != size:
        raise TrafficGap("source truncated")
    boundary = data.rfind(b"\n") + 1
    if size - boundary >= ANCHOR_BYTES:
        raise TrafficGap("invalid record boundary")
    return data[:boundary].splitlines(), _cursor(stream, meta, offset + boundary), budget - size


def _totals(records, recent, previous, now, daily):
    counts = dict.fromkeys(("requests", "pageViews", "downloads", "errors5xx", "bytes"), 0)
    for raw in records:
        match = RECORD.fullmatch(raw)
        if not match:
            raise TrafficGap("unknown log format")
        stamp, event_id, kind, status, bytes_sent = match.groups()
        seen_at = float(stamp)
        event_id = event_id.decode("ascii")
        if event_id in recent:
            continue
        if not previous - MAX_RECORD_SKEW <= seen_at <= now + MAX_RECORD_SKEW:
            raise TrafficGap("record outside the collection interval")
        recent[event_id] = seen_at
        status, bytes_sent = int(status), int(bytes_sent)
        delta = (1, int(kind == b"page" and (200 <= status < 300 or status == 304)),
                 int(kind == b"download" and status in (200, 206)))
        day = str(_day(seen_at))
        entry = daily.setdefault(day, _empty_day(partial=previous > int(day) * DAY - KST))
        for field, amount in zip(DAILY_FIELDS, delta):
            counts[field] += amount
            entry[field] += amount
        entry["observed"] = True
        counts["errors5xx"] += status >= 500
        counts["bytes"] += bytes_sent
        if counts["bytes"] > MAX_SAFE_INT or len(recent) > MAX_RECENT:
            raise TrafficGap("aggregation budget exceeded")
    return counts


def _day(wall):
    return int((wall + KST) // DAY)


def _empty_day(partial):
    return {**dict.fromkeys(DAILY_FIELDS, 0), "partial": partial, "observed": False}


def kst_date(wall):
    return time.strftime("%Y-%m-%d", time.gmtime(wall + KST))


def _today(daily, now, window_observed):
    day = str(_day(now))
    entry = daily.get(day, _empty_day(True))
    coverage = "unknown"
    if entry["observed"]:
        coverage = "continuous" if window_observed and not entry["partial"] else "partial"
    return {
        "date": kst_date(now), "coverage": coverage,
        **{field: entry[field] if entry["observed"] else None for field in DAILY_FIELDS},
    }


def _number(value):
    return type(value) in (int, float) and 0 <= value < 1e12


class TrafficSampler:
    def __init__(self, source, checkpoint):
        self.source = Path(source)
        self.archive = self.source.with_name(self.source.name + ".1")
        self.checkpoint = Path(checkpoint)
        self.state = self._load()

    def _load(self):
        try:
            with _regular_file(self.checkpoint) as (stream, _):
                raw = stream.read(MAX_STATE_BYTES + 1)
                value = json.loads(raw) if len(raw) <= MAX_STATE_BYTES else None
        except (ValueError, OSError, RecursionError):
            return None
        if not isinstance(value, dict) or value.get("version") not in (1, 2):
            return None
        if (not _regular_checkpoint(value.get("active"))
                or (value.get("retired") is not None and not _regular_checkpoint(value["retired"]))
                or not isinstance(value.get("boot"), str)
                or not _number(value.get("wall")) or not _number(value.get("mono"))):
            return None
        recent = value.get("recent")
        if (not isinstance(recent, dict) or len(recent) > MAX_RECENT
                or not all(REQUEST_ID.fullmatch(k) and _number(v) for k, v in recent.items())):
            return None
        daily = value.get("daily", {})
        if (not isinstance(daily, dict) or len(daily) > 3
                or not all(day.isascii() and day.isdecimal() and len(day) <= 9 and isinstance(entry, dict)
                           and type(entry.get("partial")) is bool and type(entry.get("observed")) is bool
                           and all(type(entry.get(key)) is int and 0 <= entry[key] <= MAX_SAFE_INT
                                   for key in DAILY_FIELDS) for day, entry in daily.items())):
            return None
        return value

    def _save(self, value):
        fd, path = tempfile.mkstemp(prefix=".r4-traffic-", dir=self.checkpoint.parent)
        try:
            with os.fdopen(fd, "w", encoding="ascii") as stream:
                json.dump(value, stream, separators=(",", ":"), allow_nan=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(path, self.checkpoint)
        finally:
            if os.path.exists(path):
                os.unlink(path)
        self.state = value

    def _read_window(self, stream, meta, prior):
        active = prior["active"]
        current = [meta.st_dev, meta.st_ino]
        budget = MAX_BATCH_BYTES
        records = []
        retired = None
        if current != active[:2] or prior.get("retired") is not None:
            # With rename/create and delayed compression, .1 is the exact old
            # inode. Sample it one more time next interval for late reopen writes.
            if current != active[:2] and prior.get("retired") is not None:
                raise TrafficGap("multiple rotations before the old inode drained")
            previous_file = active if current != active[:2] else prior["retired"]
            try:
                with _regular_file(self.archive) as (old_stream, old_meta):
                    if [old_meta.st_dev, old_meta.st_ino] != previous_file[:2]:
                        raise TrafficGap("rotated inode does not match")
                    archived, drained, budget = _records(old_stream, old_meta, previous_file, budget)
                    records.extend(archived)
            except OSError as exc:
                raise TrafficGap("rotated inode unavailable") from exc
            if current != active[:2]:
                retired = drained
                active = _cursor(stream, meta, 0)
        incoming, active, _ = _records(stream, meta, active, budget)
        records.extend(incoming)
        return records, active, retired

    def sample(self, now, monotonic, boot_id):
        prev = self.state
        day = _day(now)
        day_key = str(day)
        daily = {key: entry.copy() for key, entry in (prev or {}).get("daily", {}).items()
                 if day - 1 <= int(key) <= day + 1}
        if not boot_id:
            return {**unknown_traffic("boot_unknown", now), "today": _today(daily, now, False)}
        try:
            with _regular_file(self.source) as (stream, meta):
                elapsed = monotonic - prev["mono"] if prev else 0
                wall_elapsed = now - prev["wall"] if prev else 0
                valid = (prev and prev["boot"] == boot_id and 0 < elapsed <= MAX_WINDOW
                         and 0 < wall_elapsed <= MAX_WINDOW and abs(elapsed - wall_elapsed) <= MAX_RECORD_SKEW)
                if not valid:
                    reason = "gap" if prev else "baseline"
                    # A log rotation or host restart has no historical backfill.
                    active, retired, recent = _tail(stream, meta), None, {}
                    result = unknown_traffic(reason, now)
                else:
                    recent = {key: stamp for key, stamp in prev["recent"].items() if stamp >= now - DEDUP_AGE}
                    try:
                        records, active, retired = self._read_window(stream, meta, prev)
                        updated = {key: entry.copy() for key, entry in daily.items()}
                        counts = _totals(records, recent, prev["wall"], now, updated)
                        current = updated.setdefault(day_key, _empty_day(prev["wall"] > day * DAY - KST))
                        current["observed"] = True
                        daily = updated
                        result = {
                            **counts, "state": "live", "observedAt": now, "sessions": None,
                            "windowSeconds": round(elapsed, 3),
                        }
                    except TrafficGap:
                        active, retired = _tail(stream, meta), None
                        result = unknown_traffic("gap", now)
            window_observed = result["state"] == "live"
            if not window_observed:
                daily.setdefault(day_key, _empty_day(True))["partial"] = True
            self._save({"version": 2, "boot": boot_id, "wall": now, "mono": monotonic,
                        "active": active, "retired": retired, "recent": recent, "daily": daily})
            return {**result, "today": _today(daily, now, window_observed)}
        except (OSError, TrafficGap):
            # A missing/replaced file or failed write cannot prove a zero.
            return {**unknown_traffic("unavailable", now), "today": _today(daily, now, False)}
