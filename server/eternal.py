"""Persistent Eternal Core economy. Only verified sources can award XP."""
import hashlib
import json
import math
import time

from . import telemetry, twin

DAY = 86400
KST = 9 * 3600
MAX_HEALTH_GAP = 45
UPTIME_XP = 10
CONFIRMATIONS = 3
INCIDENT_LIMIT = 48
HEAT_OPEN = 80
HEAT_CLEAR = 75

SCHEMA = """
CREATE TABLE IF NOT EXISTS r4_core (
    id INTEGER PRIMARY KEY CHECK(id=1), activated_at REAL NOT NULL, conflicts INTEGER NOT NULL,
    healthy_seconds REAL NOT NULL DEFAULT 0, boot_id TEXT, monotonic REAL, observed_at REAL,
    health TEXT NOT NULL DEFAULT 'unknown'
);
CREATE TABLE IF NOT EXISTS r4_repo_progress (
    repo INTEGER PRIMARY KEY, xp INTEGER NOT NULL, run_commits INTEGER NOT NULL,
    seed_bonus INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS r4_recent_commits (
    repo INTEGER NOT NULL, sha TEXT NOT NULL, at REAL NOT NULL,
    PRIMARY KEY(repo, sha)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS r4_recent_commits_at ON r4_recent_commits(at);
CREATE TABLE IF NOT EXISTS r4_uptime_awards (
    sequence INTEGER PRIMARY KEY, at REAL NOT NULL, xp INTEGER NOT NULL CHECK(xp=10)
);
CREATE TABLE IF NOT EXISTS r4_reboots (
    id INTEGER PRIMARY KEY, op_id TEXT UNIQUE NOT NULL, actor TEXT NOT NULL, at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS r4_reboot_scope (
    reboot INTEGER NOT NULL, repo INTEGER NOT NULL, commits INTEGER NOT NULL,
    PRIMARY KEY(reboot, repo)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS r4_incidents (
    kind TEXT PRIMARY KEY, active INTEGER NOT NULL, direction INTEGER, streak INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS r4_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, type TEXT NOT NULL,
    repo INTEGER, incident TEXT, kind TEXT, amount INTEGER, level INTEGER, tier TEXT,
    scope TEXT, reboot INTEGER
);
"""

TABLES = {
    "r4_core": {"id", "activated_at", "conflicts", "healthy_seconds", "boot_id", "monotonic", "observed_at", "health"},
    "r4_repo_progress": {"repo", "xp", "run_commits", "seed_bonus"},
    "r4_recent_commits": {"repo", "sha", "at"},
    "r4_uptime_awards": {"sequence", "at", "xp"},
    "r4_reboots": {"id", "op_id", "actor", "at"},
    "r4_reboot_scope": {"reboot", "repo", "commits"},
    "r4_incidents": {"kind", "active", "direction", "streak"},
    "r4_events": {"id", "at", "type", "repo", "incident", "kind", "amount", "level", "tier", "scope", "reboot"},
}

PUBLIC_METRICS = {"cpu", "ram", "disk", "temperature", "network"}
TRAFFIC_FIELDS = ("requests", "pageViews", "downloads", "errors5xx", "bytes", "windowSeconds", "expiresAt")


def day_start(now):
    return int((now + KST) // DAY) * DAY - KST


def numeric(value):
    return type(value) in (int, float) and math.isfinite(value)


def scope_key(repos, alias_key):
    return hashlib.blake2s(",".join(map(str, sorted(repos))).encode(), key=alias_key).hexdigest()


def git_incident_id(repo, source, alias_key):
    identity = f"{repo}/{source}".encode()
    return "git-" + hashlib.blake2s(identity, key=alias_key, digest_size=12).hexdigest()


def emit(con, at, kind, *, repo=None, incident=None, source=None, amount=None, level=None,
         tier=None, scope=None, reboot=None):
    con.execute("""
        INSERT INTO r4_events(at,type,repo,incident,kind,amount,level,tier,scope,reboot)
        VALUES(?,?,?,?,?,?,?,?,?,?)
    """, (at, kind, repo, incident, source, amount, level, tier, scope, reboot))
    # Event retention is separate from authoritative awards, snapshots and audit.
    con.execute("DELETE FROM r4_events WHERE id <= last_insert_rowid() - ?", (twin.EVENT_RETENTION,))


def progress_events(con, now, old, new, repos, alias_key, repo=None):
    level, tier = twin.level_tier(new)
    previous, old_tier = twin.level_tier(old)
    scope = scope_key(repos, alias_key)
    if tier != old_tier:
        emit(con, now, "install", repo=repo, level=level, tier=tier, scope=scope)
    if level != previous:
        emit(con, now, "levelup", repo=repo, level=level, tier=tier, scope=scope)


def source_projection(source, allowlist):
    """The public view serializes explicit aggregates, never opaque source fields."""
    health = source.get("health", {})
    resources = source.get("resources", {})
    traffic = source.get("traffic", {})
    raw_network = resources.get("network")
    network = None
    if isinstance(raw_network, dict) and "network" in allowlist:
        network = {key: raw_network.get(key) for key in ("rxBytesPerSec", "txBytesPerSec")}
    health_state = health.get("status", "unknown")
    has_metrics = any(resources.get(key) is not None for key in allowlist)
    resource_state = resources.get("state", "unknown") if has_metrics else "unknown"
    traffic_state = traffic.get("state", "unknown")
    today = traffic.get("today")
    return {
        "health": {"status": health_state, "observedAt": health.get("observedAt"),
                   "expiresAt": health.get("expiresAt"), "hostUptime": health.get("hostUptime")},
        "resources": {
            "state": resource_state, "observedAt": resources.get("observedAt") if has_metrics else None,
            **{key: resources.get(key) if key in allowlist else None for key in ("cpu", "ram", "disk", "temperature")},
            "network": network,
        },
        "traffic": {"state": traffic_state, "observedAt": traffic.get("observedAt"),
                    **{key: traffic.get(key) for key in TRAFFIC_FIELDS}, "sessions": None,
                    "today": ({key: today.get(key) for key in ("date", "coverage", "pageViews", "requests", "downloads")}
                              if isinstance(today, dict) else None)},
    }


class World(twin.Twin):
    def __init__(self, store, projects, tokens=None, discovery_policy=None, now=None, *,
                 heat_thresholds=(HEAT_OPEN, HEAT_CLEAR)):
        super().__init__(store, projects, tokens, discovery_policy)
        self.game = self  # The existing Collector invokes the game hooks in its write transaction.
        self.sources = None
        self.heat_open, self.heat_clear = heat_thresholds
        self.public_metrics = frozenset()
        at = time.time() if now is None else now
        with self.transaction(write=True) as con:
            if con.execute("SELECT 1 FROM r4_core WHERE id=1").fetchone():
                return
            approved = self.approved(con)
            conflicts = []
            for row in con.execute("SELECT repo,xp,run_commits,reboots FROM twin_projects"):
                repo, xp, run, reboots = row
                if repo not in approved:
                    continue
                ledger_xp = con.execute("SELECT coalesce(sum(xp),0) FROM twin_commits WHERE repo=?", (repo,)).fetchone()[0]
                if ledger_xp != xp:
                    conflicts.append(repo)
                con.execute("INSERT INTO r4_repo_progress VALUES(?,?,?,?)", (repo, xp, run, twin.bonus(reboots)))
                con.execute("""
                    INSERT INTO r4_recent_commits
                    SELECT o.repo,o.sha,o.collected_at FROM twin_commit_observations o
                    JOIN twin_commits c USING(repo,sha)
                    WHERE o.repo=? AND o.collected_at>=? AND o.collected_at<? AND o.reason='awarded' AND c.xp>0
                """, (repo, day_start(at), day_start(at) + DAY))
            con.execute("INSERT INTO r4_core(id,activated_at,conflicts) VALUES(1,?,?)", (at, len(conflicts)))
            progress, _ = self.economy(con, approved, at)
            con.execute("INSERT INTO audit_log(created_at,actor,action,detail_json) VALUES(?,?,?,?)", (
                at, "system", "r4_world_migration", json.dumps({
                    "public_projects": len(approved), "imported_xp": progress["commitXp"],
                    "run_commits": progress["runCommits"], "seed_bonus_bps": progress["bonusBps"],
                    "legacy_reboot_operations": con.execute("SELECT count(*) FROM twin_operations").fetchone()[0],
                    "conflicting_public_repo_ids": conflicts,
                }),
            ))

    def approved(self, con):
        configured = self.project_configs(con)
        return {row[0] for row in con.execute("SELECT repo FROM twin_projects WHERE public_verified=1")
                if row[0] in configured and configured[row[0]]["publish"]}

    def economy(self, con, approved, now):
        rows = [(repo, xp, run, seed) for repo, xp, run, seed in con.execute("SELECT * FROM r4_repo_progress")
                if repo in approved]
        eligible = sum(row[2] for row in rows)
        initial_bonus = max((row[3] for row in rows), default=10000)
        confirmations = {}
        for reboot, repo, count in con.execute("SELECT reboot,repo,commits FROM r4_reboot_scope"):
            if repo in approved:
                confirmations[reboot] = confirmations.get(reboot, 0) + count
        valid_reboots = {reboot for reboot, count in confirmations.items() if count >= twin.REBOOT_COMMITS}
        bonus = min(twin.MAX_BONUS, initial_bonus + len(valid_reboots) * twin.REBOOT_STEP)
        commit_xp = sum(row[1] for row in rows)
        uptime_awards = con.execute("SELECT coalesce(max(sequence),0) FROM r4_uptime_awards").fetchone()[0]
        uptime_xp = uptime_awards * UPTIME_XP
        healthy_seconds = con.execute("SELECT healthy_seconds FROM r4_core WHERE id=1").fetchone()[0]
        xp = commit_xp + uptime_xp
        level, tier = twin.level_tier(xp)
        start = day_start(now)
        today = sum(count for repo, count in con.execute("""
            SELECT repo,count(*) FROM r4_recent_commits WHERE at>=? AND at<? GROUP BY repo
        """, (start, start + DAY)) if repo in approved)
        return {
            "xp": xp, "level": level, "tier": tier, "levelXp": xp % twin.XP_PER_LEVEL,
            "levelXpRequired": twin.XP_PER_LEVEL, "commitXp": commit_xp, "uptimeXp": uptime_xp,
            "runCommits": eligible, "rebootRequired": twin.REBOOT_COMMITS,
            "rebootEligible": eligible >= twin.REBOOT_COMMITS, "bonusBps": bonus, "reboots": len(valid_reboots),
            "todayEligibleCommits": today, "healthySeconds": int(healthy_seconds),
            "nextUptimeRewardSeconds": max(0, math.ceil((uptime_awards + 1) * DAY - healthy_seconds)),
        }, valid_reboots

    def points(self, con, public, now):
        if not public:
            return twin.XP_PER_COMMIT
        world, _ = self.economy(con, self.approved(con), now)
        return twin.XP_PER_COMMIT * world["bonusBps"] // 10000

    def commits_collected(self, con, repo, awarded, xp, now):
        if not awarded:
            return
        approved = self.approved(con)
        if repo not in approved:
            return
        before, _ = self.economy(con, approved, now)
        con.execute("""
            INSERT INTO r4_repo_progress VALUES(?,?,?,10000)
            ON CONFLICT(repo) DO UPDATE SET xp=xp+excluded.xp, run_commits=run_commits+excluded.run_commits
        """, (repo, xp, len(awarded)))
        con.executemany("INSERT INTO r4_recent_commits VALUES(?,?,?)", ((repo, sha, now) for sha in awarded))
        con.execute("DELETE FROM r4_recent_commits WHERE at<?", (day_start(now) - DAY,))
        emit(con, now, "commit", repo=repo, amount=len(awarded))
        key = con.execute("SELECT alias_key FROM twin_clock WHERE id=1").fetchone()[0]
        progress_events(con, now, before["xp"], before["xp"] + xp, approved, key, repo)

    def reboot(self, op_id, actor, since=None, now=None):
        now = time.time() if now is None else now
        with self.transaction(write=True) as con:
            old = con.execute("SELECT actor FROM r4_reboots WHERE op_id=?", (op_id,)).fetchone()
            if old and old["actor"] != actor:
                raise twin.Conflict("opId already used")
            if not old:
                if con.execute("SELECT 1 FROM twin_operations WHERE op_id=?", (op_id,)).fetchone():
                    raise twin.Conflict("opId belongs to a legacy operation")
                approved = self.approved(con)
                world, _ = self.economy(con, approved, now)
                if not world["rebootEligible"]:
                    raise twin.Conflict("100 eligible world commits are required for Reboot")
                reboot = con.execute("INSERT INTO r4_reboots(op_id,actor,at) VALUES(?,?,?)",
                                     (op_id, actor, now)).lastrowid
                counts = [(reboot, repo, count) for repo, count in con.execute(
                    "SELECT repo,run_commits FROM r4_repo_progress WHERE run_commits>0") if repo in approved]
                con.executemany("INSERT INTO r4_reboot_scope VALUES(?,?,?)", counts)
                con.execute("UPDATE r4_repo_progress SET run_commits=0 WHERE run_commits!=0")
                emit(con, now, "reboot", reboot=reboot)
            snapshot = self._world_snapshot(con, False, since, now, self.source_snapshot(now))
            snapshot["duplicate"] = bool(old)
            return snapshot

    def ingest_health(self, *, boot_id, monotonic, observed_at, core, resources):
        """Advance only from consecutive authorized observations on the same boot."""
        if (not isinstance(boot_id, str) or not 1 <= len(boot_id) <= 128
                or not numeric(monotonic) or monotonic < 0 or not numeric(observed_at) or observed_at < 0
                or not isinstance(core, dict) or not isinstance(resources, dict)):
            raise ValueError("invalid host observation")
        values = list(core.values())
        health = ("unhealthy" if "unhealthy" in values
                  else "healthy" if values and all(value == "healthy" for value in values) else "unknown")
        with self.transaction(write=True) as con:
            prior = con.execute("SELECT * FROM r4_core WHERE id=1").fetchone()
            same_boot = boot_id == prior["boot_id"]
            if same_boot and monotonic <= prior["monotonic"]:
                return False
            elapsed = monotonic - prior["monotonic"] if same_boot else 0
            wall = observed_at - prior["observed_at"] if prior["observed_at"] is not None else 0
            contiguous = same_boot and 0 < elapsed <= MAX_HEALTH_GAP and 0 < wall <= MAX_HEALTH_GAP
            seconds = prior["healthy_seconds"]
            if contiguous and prior["health"] == health == "healthy":
                seconds += elapsed
            con.execute("""
                UPDATE r4_core SET healthy_seconds=?,boot_id=?,monotonic=?,observed_at=?,health=? WHERE id=1
            """, (seconds, boot_id, monotonic, observed_at, health))
            if not contiguous:
                con.execute("UPDATE r4_incidents SET direction=NULL,streak=0")
            self.observe_incident(con, "health", {"healthy": False, "unhealthy": True}.get(health), observed_at)
            temp = resources.get("temperature")
            high = None
            if numeric(temp):
                if temp >= self.heat_open:
                    high = True
                elif temp <= self.heat_clear:
                    high = False
            self.observe_incident(con, "heat", high, observed_at)
            step = int(seconds // DAY)
            if step > int(prior["healthy_seconds"] // DAY):
                approved = self.approved(con)
                before, _ = self.economy(con, approved, observed_at)
                con.execute("INSERT INTO r4_uptime_awards VALUES(?,?,?)", (step, observed_at, UPTIME_XP))
                emit(con, observed_at, "uptime_xp", amount=UPTIME_XP)
                key = con.execute("SELECT alias_key FROM twin_clock WHERE id=1").fetchone()[0]
                progress_events(con, observed_at, before["xp"], before["xp"] + UPTIME_XP, approved, key)
        return True

    @staticmethod
    def observe_incident(con, kind, direction, now):
        row = con.execute("SELECT * FROM r4_incidents WHERE kind=?", (kind,)).fetchone()
        active = bool(row and row["active"])
        streak = 0
        if direction is not None and direction != active:
            streak = row["streak"] + 1 if row and row["direction"] == direction else 1
        if streak >= CONFIRMATIONS:
            active = direction
            streak = 0
            emit(con, now, "incident_opened" if active else "incident_resolved",
                 incident="infra-" + kind, source=kind)
        con.execute("INSERT OR REPLACE INTO r4_incidents VALUES(?,?,?,?)", (kind, active, direction, streak))

    @staticmethod
    def git_incident(con, repo, transition, now):
        if transition is None:
            return
        kind, key, source = transition
        alias_key = con.execute("SELECT alias_key FROM twin_clock WHERE id=1").fetchone()[0]
        emit(con, now, kind, repo=repo, incident=git_incident_id(repo, key, alias_key), source=source)

    def source_snapshot(self, now):
        return self.sources.snapshot(now) if self.sources else {}

    def snapshot(self, public=False, since=None, now=None):
        now = time.time() if now is None else now
        source = self.source_snapshot(now)
        with self.transaction() as con:
            return self._world_snapshot(con, public, since, now, source)

    def _world_snapshot(self, con, public, since, now, source):
        approved = self.approved(con)
        world, reboots = self.economy(con, approved, now)
        clock = con.execute("SELECT * FROM twin_clock WHERE id=1").fetchone()
        scope = scope_key(approved, clock["alias_key"])
        incidents = [{"id": "infra-" + row[0], "kind": row[0], "active": True}
                     for row in con.execute("SELECT kind FROM r4_incidents WHERE active=1 ORDER BY kind")]
        incident_count = len(incidents)
        since_bound = ",".join("?" for _ in approved)
        if approved:
            incident_count += con.execute(
                f"""SELECT count(*) FROM twin_signals WHERE repo IN ({since_bound})
                    AND status='open' AND kind IN ({twin.BUG_KIND_SQL})""", (*approved, *twin.BUG_KINDS)
            ).fetchone()[0]
            issues = con.execute(
                f"""SELECT repo,key,kind FROM twin_signals WHERE repo IN ({since_bound})
                    AND status='open' AND kind IN ({twin.BUG_KIND_SQL})
                    ORDER BY updated DESC,key LIMIT ?""", (*approved, *twin.BUG_KINDS, INCIDENT_LIMIT)
            )
            for row in issues:
                incidents.append({"id": git_incident_id(row["repo"], row["key"], clock["alias_key"]),
                                  "kind": "ci" if row["kind"] == "ci" else "issue", "active": True})
        # Up to 1,200 event rows are retained; filter before computing the public cursor
        # so a private or revoked repository cannot change the current feed.
        visible = [row for row in con.execute("SELECT * FROM r4_events ORDER BY id DESC")
                   if (row["repo"] is None or row["repo"] in approved)
                   and (row["scope"] is None or row["scope"] == scope)
                   and (row["reboot"] is None or row["reboot"] in reboots)]
        cursor = visible[0]["id"] if visible else 0
        reset = since is not None and (since > cursor or (visible and 0 < since < visible[-1]["id"]))
        lower = 0 if since is None or reset else since
        newer = [row for row in visible if row["id"] > lower]
        events = []
        for row in reversed(newer[:twin.EVENT_LIMIT]):
            event = {"id": row["id"], "type": row["type"], "at": row["at"]}
            for field, name in (("incident", "incidentId"), ("kind", "kind"), ("amount", "amount"),
                                ("level", "level"), ("tier", "tier")):
                if row[field] is not None:
                    event[name] = row[field]
            events.append(event)
        metrics = self.public_metrics if public else PUBLIC_METRICS
        infrastructure = source_projection(source, metrics)
        snapshot = {
            "version": 2, "revision": cursor, "cursor": cursor, "cursorReset": bool(reset),
            "eventGap": since is not None and not reset and len(newer) > twin.EVENT_LIMIT,
            "world": world, "infrastructure": infrastructure, "incidents": incidents, "incidentCount": incident_count,
            "events": events, "demo": False, "serverTime": now,
        }
        if not public:
            core = con.execute("SELECT activated_at,conflicts FROM r4_core WHERE id=1").fetchone()
            snapshot["migration"] = {"status": "applied", "at": core[0], "conflicts": core[1]}
            scopes = {(item.agent_id, repo) for item in self.tokens.values() for repo in item.repositories}
            projects = self.project_configs(con)
            snapshot["telemetry"] = {
                "source": "configured" if self.tokens else "unknown",
                "agents": [dict(agent, projectId=projects[agent["projectId"]]["id"])
                           for agent in telemetry.projection(con, now)
                           if agent["projectId"] in projects and (agent["id"], agent["projectId"]) in scopes],
            }
            snapshot["sourceDetails"] = {"health": source.get("health", {}).get("core", {}),
                                         "storageHealth": source.get("resources", {}).get("storageHealth"),
                                         "diskBytes": source.get("resources", {}).get("diskBytes")}
        return snapshot


def demo_snapshot(since=None, now=None):
    """Scripted examples with their own cursor, never a source of live XP."""
    now = time.time() if now is None else now
    cursor = int(now // 12)
    reset = since is not None and (since > cursor or since < cursor - 12)
    level, tier = twin.level_tier(1290)
    slate = (
        ("commit", {"amount": 3}),
        ("incident_opened", {"incidentId": "demo-ci", "kind": "ci"}),
        ("incident_resolved", {"incidentId": "demo-ci", "kind": "ci"}),
        ("uptime_xp", {"amount": 10}),
        ("install", {"level": level, "tier": tier}),
        ("levelup", {"level": level, "tier": tier}),
        ("incident_opened", {"incidentId": "demo-heat", "kind": "heat"}),
        ("incident_resolved", {"incidentId": "demo-heat", "kind": "heat"}),
    )
    start = cursor - 5 if since is None or reset else since + 1
    events = []
    for event_id in range(start, cursor + 1):
        kind, values = slate[event_id % len(slate)]
        events.append({"id": event_id, "type": kind, "at": event_id * 12, **values})
    xp = 1290
    current_incident = slate[cursor % len(slate)]
    active = ([{"id": current_incident[1]["incidentId"], "kind": current_incident[1]["kind"], "active": True}]
              if current_incident[0] == "incident_opened" else [])
    return {
        "version": 2, "revision": cursor, "cursor": cursor, "cursorReset": reset, "eventGap": False,
        "demo": True, "serverTime": now,
        "world": {"xp": xp, "level": level, "tier": tier, "levelXp": xp % twin.XP_PER_LEVEL,
                  "levelXpRequired": twin.XP_PER_LEVEL, "commitXp": 1280, "uptimeXp": 10,
                  "runCommits": 28, "rebootRequired": twin.REBOOT_COMMITS, "rebootEligible": False,
                  "bonusBps": 10000, "reboots": 0, "todayEligibleCommits": 18, "healthySeconds": 120000,
                  "nextUptimeRewardSeconds": 52800},
        "infrastructure": {
            "health": {"status": "healthy", "observedAt": now, "expiresAt": now + 45, "hostUptime": 181220},
            "resources": {"state": "live", "observedAt": now, "cpu": 24, "ram": 52, "disk": 35,
                          "temperature": 45, "network": {"rxBytesPerSec": 1350, "txBytesPerSec": 2700}},
            "traffic": {"state": "live", "observedAt": now, "requests": 120, "pageViews": 32,
                        "downloads": 3, "errors5xx": 0, "bytes": 502141, "sessions": None,
                        "windowSeconds": 60, "expiresAt": now + 120},
        },
        "incidents": active, "incidentCount": len(active), "events": events,
    }
