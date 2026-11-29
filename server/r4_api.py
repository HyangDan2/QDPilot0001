"""The single-world HTTP projection over the existing authenticated routes."""
from urllib.parse import parse_qs, urlsplit

from .api import ADMIN_API, OP_ID, PUBLIC_API
from .eternal import demo_snapshot
from .r3_api import TwinHandler


class WorldHandler(TwinHandler):
    services = None
    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == PUBLIC_API + "/state" and parse_qs(url.query).get("demo") == ["1"]:
            self._json(200, demo_snapshot(self._since(self.path)))
        elif self.services is not None and url.path == PUBLIC_API + "/state":
            self._dispatch(lambda: {
                **self.twin.snapshot(public=True, since=self._since(self.path)),
                "serviceStatus": self.services.summary(),
            })
        elif self.services is not None and url.path in (ADMIN_API + "/services", ADMIN_API + "/services/logs"):
            if self._admin():
                query = parse_qs(url.query)
                if url.path.endswith("/logs"):
                    self._dispatch(lambda: self.services.logs(query.get("unit", [""])[0]))
                else:
                    self._dispatch(lambda: self.services.admin(query.get("refresh") == ["1"]))
        else:
            super().do_GET()

    def do_POST(self):
        if self.services is None or urlsplit(self.path).path != ADMIN_API + "/services/actions":
            return super().do_POST()
        self.close_connection = True
        if self._admin():
            self._dispatch(self._service_action, accepted=202)

    def _service_action(self):
        body = self._read_json()
        if set(body) - {"opId", "action", "unit"}:
            raise ValueError("invalid action fields")
        op_id, action = body.get("opId"), body.get("action")
        if not isinstance(op_id, str) or not OP_ID.fullmatch(op_id) or not isinstance(action, str):
            raise ValueError("invalid operation")
        return self.services.submit(self._username(), op_id, action, body.get("unit"))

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
