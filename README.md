# QDPilot0001 · Idle Ops

Idle Ops R4 is one shared HD2Lab server world. Approved GitHub commits and
verified healthy uptime grow the Eternal Core. The same Canvas2D world
contains Development, Web Gate, Power/Cooling and Data Storage and reuses
the six 향단이 V3.1 animation states.

- `/idle-ops/` provides the read-only world, observed infrastructure and
  web activity. The separately labeled `?demo=1` mode uses synthetic data.
- `/admin/idle-ops/` keeps the existing Admiral SSO boundary. It provides
  one World Reboot and retains repository, Collector and agent diagnostics.
- The existing SQLite DB keeps repository/SHA identity, baseline and
  audit history. A one-time v9 migration opens the shared economy.

## Local preview

```sh
python3 -m server --dev-user hd2service --static-root static --public-root static/public \
  --port 8123 --db /tmp/idle-ops-r4.sqlite3
```

Open [the demo](http://127.0.0.1:8123/idle-ops/?demo=1) or the
[admin console](http://127.0.0.1:8123/admin/idle-ops/). Use `--dev-user`
only for local testing.

## Guides

- [R4 work order](docs/R4_SUPERVISOR_WORK_ORDER.md)
- [R4.3 High-Tech World: map manifest, effects, OG and QA](docs/R4_3_HIGHTECH_WORLD.md)
- [R4 API, source configuration and release procedures](docs/R4_OPERATIONS.md)
- [R4 integrated QA](docs/R4_QA.md) and [browser screenshots](docs/R4_BROWSER_QA.md)
- [Game rules](docs/GAME_DESIGN.md), [economy](docs/ECONOMY_SPEC.md) and [animation](docs/ANIMATION_SPEC.md)
- [DB migration and recovery](docs/DB_MIGRATION.md#r4-schema-v9-and-rollback)
- [GitHub integration](docs/R3_INTEGRATIONS.md) and [agent telemetry](docs/R3_AGENTS.md)

## Focused verification

```sh
python3 -m unittest tests.test_eternal tests.test_infrastructure
node --test tests/js/*.test.mjs
node tools/qa_r4_browser.mjs
```
