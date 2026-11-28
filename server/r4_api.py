"""The single-world HTTP projection over the existing authenticated routes."""
from urllib.parse import parse_qs, urlsplit

from .api import OP_ID, PUBLIC_API
from .eternal import demo_snapshot
from .r3_api import TwinHandler


class WorldHandler(TwinHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == PUBLIC_API + "/state" and parse_qs(url.query).get("demo") == ["1"]:
            self._json(200, demo_snapshot(self._since(self.path)))
        else:
            super().do_GET()

    def _reboot(self):
        body = self._read_json()
        if body.get("action") != {"type": "reboot"}:
            raise ValueError("invalid action")
        op_id = body.get("opId")
        if not isinstance(op_id, str) or not OP_ID.fullmatch(op_id):
            raise ValueError("invalid opId")
        since = body.get("since")
        if type(since) is not int or since < 0:
            since = None
        return self.twin.reboot(op_id, self._username(), since)


def make_world_handler(world, webhook_secret=None, **kwargs):
    return type("BoundWorldHandler", (WorldHandler,), {
        **kwargs, "twin": world, "store": world.store, "webhook_secret": webhook_secret,
    })
