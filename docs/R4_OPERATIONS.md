# Idle Ops R4 operations

## Routes and API

Existing Nginx locations, Unix socket, SSO, service role and Collector timer
remain the deployment interfaces. The state payload at both
`/idle-ops/api/v1/state` and `/admin/idle-ops/api/v1/state` is now
`version: 2`. Serve the R4 Python runtime and both static roots together.

- `world` contains lifetime XP and its commit/uptime split, level/tier and
  progress, KST collector-day eligible commit count, the verified uptime
  accumulator, the remaining seconds to the next reward and Reboot
  eligibility.
- `infrastructure` holds separately timed health, resources and web activity.
  Numeric zero is an observation. Unavailable fields are `null` and sources
  can be `unknown` or `stale`. Compare host uptime with verified service
  uptime separately. Traffic keeps its latest window and `today` with the KST date,
  three observed daily counts and `continuous`, `partial` or `unknown` coverage.
  Health includes `expiresAt` so disconnected clients can
  stop showing live activity when the last source observation expires.
- `incidents` carries stable opaque identities and kinds `issue`, `ci`,
  `health` and `heat`. `incidentCount` is the aggregate. The visual snapshot
  holds at most 48 GitHub incidents plus two infrastructure incidents.
- `events` contains aggregate commits, uptime rewards, incidents, level/tier
  transitions and World Reboot events. An initial read uses the snapshot.
  Subsequent requests use `?since=<cursor>`. A reset or event gap replaces the
  client snapshot without replaying historical combat.
- The public endpoint supports read-only `?demo=1`. Its scripted source and
  cursor are separate from the live source. Admin state includes source
  details, scoped agent records and migration audit status. Existing
  `GET /admin/idle-ops/api/v1/integrations`, its repository reconciliation
  endpoint, and authenticated internal integrations remain available.
- The only growth mutation is Admiral
  `POST /admin/idle-ops/api/v1/actions` with
  `{"opId":"your-operation-id","action":{"type":"reboot"}}`.
  A reused operation ID with the same actor is idempotent. A legacy project
  ID, purchase, upgrade, reset or direct XP action is rejected. Existing
  proxy CSRF and trusted-header controls still protect admin requests.

## Source availability and configuration

The existing `IDLE_OPS_CONFIG` JSON can have an optional `infrastructure`
object ([source example](../deploy/r4-sources.json.example)) and an optional
`public_metrics` array. The latter defaults to empty. Allowed aggregate
keys are `cpu`, `ram`, `disk`, `temperature` and `network`. Choose only
metrics explicitly approved for public display. Source paths and core
readiness details stay admin-side. The collector reads its existing registry
and discovery settings from the same config.

| Source | Cadence and behavior | Baseline production availability |
| --- | --- | --- |
| Idle Ops readiness and admin-auth Unix health | 30 s. Both checks healthy and same boot are required for verified uptime. Admin-auth requires its configured socket and trusted Host. | Both endpoints verified on the host. Production R4 config still requires release approval. |
| CPU, memory and host uptime | 10 s resource snapshots. CPU is a delta of Linux counters. Memory uses MemAvailable. Host uptime reports the kernel clock, separately from game uptime. | Linux probes available. |
| Disk, temperature, network | 10 s. Use only configured volume, temperature sensor and network interfaces. Counter reset, a new boot and stale observations invalidate rates. | Optional paths and interface scope require operator selection. |
| Storage Manager health | Reuses the existing JSON producer if a path is configured. Aged samples remain stale. | Producer was inactive and its existing snapshot stale at audit. |
| Web requests, views, downloads, 5xx, body bytes | 60 s. Requires an approved minimized Nginx log. | Current Nginx uses access logs with private fields. No approved aggregate stream was present. |
| Sessions, AI request volume and GitHub Pages | No verified aggregate source. | Unavailable. |

Only two designated service checks gate uptime XP. A different service
degrading or a transient CPU peak has no effect. An infrastructure incident
requires three successive observations. The temperature rule opens at
80°C or above and clears at 75°C or below. Use optional `heat_open_c` and
`heat_clear_c` settings to tune those thresholds. Unknown readings cannot open or
clear a real incident.

## Optional web traffic source

See the [source audit and Nginx setup](R4_SOURCES.md#nginx-트래픽-범위)
for route approval, exclusion rules, count semantics, bounded retention,
rotation and rollback. This source never contributes to XP. The release-approved homepage scope uses the [HTTPS root-only
configuration](../deploy/nginx-r4-home-http.conf.example) and [dedicated
rotation](../deploy/logrotate-r4-home.conf.example).

## Release and rollback

R4 feature QA uses an isolated worktree and a Pi scratch runtime. After
release approval, coordinate web and Collector startup around the same
backup boundary. Use the existing service identity, Unix socket, SSO and
Collector cadence. Stage a new release without modifying existing release
files. Back up and verify the live DB, preserve the current release pointer
and configuration, and confirm the rollback sequence in the
[DB migration guide](DB_MIGRATION.md#r4-schema-v9-and-rollback).
Confirm public read-only and admin SSO access, migration totals and awards
on the new release before enabling ordinary Collector operation. Configure
the auth readiness probe before expecting uptime accrual. Public resource
publication and Nginx traffic measurement are operator choices.
