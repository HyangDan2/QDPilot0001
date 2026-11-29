"""Run the Idle Ops API over a Unix socket (production) or TCP (local dev)."""

from __future__ import annotations

import argparse
import os
import signal
import socketserver
import stat
import sys

from .api import Server
from .eternal import PUBLIC_METRICS, World
from .infrastructure import Sampler, load_sources
from .r4_api import make_world_handler
from .r3_config import load_deployment, read_config
from .store import Store
from .services import Services
from .service_systemd import load_policy


class ThreadingUnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128


def _prepare_socket(path):
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    if os.path.lexists(path):
        if not stat.S_ISSOCK(os.lstat(path).st_mode):
            raise SystemExit(f"refusing to replace non-socket path: {path}")
        os.unlink(path)


def main(argv=None):
    parser = argparse.ArgumentParser(description="HD2Lab Idle Ops API")
    parser.add_argument("--db", default=os.environ.get("IDLE_OPS_DB", "./data/idle-ops.sqlite3"))
    parser.add_argument("--uds", help="Unix socket path (production)")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8123)
    parser.add_argument("--socket-mode", type=lambda value: int(value, 8), default=0o660)
    parser.add_argument("--dev-user", help="fallback X-HD2Lab-User for local preview only")
    parser.add_argument("--dev-role", help="fallback X-HD2Lab-Role for local preview only")
    parser.add_argument("--dev-account-role", help="fallback X-HD2Lab-Account-Role for local preview only")
    parser.add_argument("--static-root", help="serve the admin UI from this folder (local preview only)")
    parser.add_argument("--public-root", help="serve the public world UI from this folder (local preview only)")
    args = parser.parse_args(argv)

    config = read_config()
    projects, tokens, webhook_secret, policy = load_deployment(config)
    sources = load_sources(config.get("infrastructure"), state_dir=os.path.dirname(os.path.abspath(args.db)))
    public_metrics = config.get("public_metrics", [])
    if (not isinstance(public_metrics, list)
            or any(not isinstance(key, str) or key not in PUBLIC_METRICS for key in public_metrics)):
        raise ValueError("invalid public_metrics allowlist")
    store = Store(args.db, preserve_legacy=True)
    # ``server.backup restore`` refuses to replace the file while this lock is
    # held, so an accidental online restore cannot race the running service.
    service_lock = store.acquire_service_lock()
    world = World(store, projects, tokens, policy, heat_thresholds=(sources.heat_open_c, sources.heat_clear_c))
    world.public_metrics = frozenset(public_metrics)
    sampler = Sampler(sources, store.readiness, world.ingest_health)
    world.sources = sampler
    policy_path = config.get('service_policy')
    services = Services(world, load_policy(policy_path) if policy_path else {})
    sampler.sample_services = services.refresh if policy_path else None
    handler = make_world_handler(
        world, webhook_secret, services=services,
        dev_user=args.dev_user,
        dev_role=args.dev_role or ("admiral" if args.dev_user else None),
        dev_account_role=args.dev_account_role,
        static_root=args.static_root,
        public_root=args.public_root,
    )
    if args.uds:
        _prepare_socket(args.uds)
        server = ThreadingUnixHTTPServer(args.uds, handler)
        os.chmod(args.uds, args.socket_mode)
        print(f"idle-ops listening on unix:{args.uds} db={args.db}", file=sys.stderr)
    else:
        server = Server((args.host, args.port), handler)
        print(f"idle-ops listening on http://{args.host}:{args.port} db={args.db}", file=sys.stderr)

    def stop(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    try:
        sampler.start()
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        sampler.stop()
        server.server_close()
        if args.uds and os.path.exists(args.uds):
            os.unlink(args.uds)
        service_lock.close()


if __name__ == "__main__":
    main()
