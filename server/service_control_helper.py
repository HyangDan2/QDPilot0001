"""Systemd socket-activated entry point. Trust only the dedicated local peer."""
import fcntl
import json
import pwd
import socket
import struct
import subprocess

from service_systemd import ACTIONS, load_policy, perform


def serve(connection, policy, uid):
    credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    if struct.unpack("3i", credentials)[1] != uid:
        return
    connection.settimeout(2)
    reader = connection.makefile("rb")
    try:
        request = json.loads(reader.readline(1025))
        if (not isinstance(request, dict) or set(request) != {"unit", "action", "recover"}
                or not isinstance(request["unit"], str) or not isinstance(request["action"], str)
                or request["action"] not in ACTIONS | {"logs"} or type(request["recover"]) is not bool):
            raise ValueError("invalid request")
        if request["action"] == "logs":
            response = perform(policy, request["unit"], "logs", False)
        else:
            with open("/var/lib/hd2lab-idle-ops-control/operation.lock", "a", encoding="ascii") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    response = {"outcome": "busy"}
                else:
                    response = perform(policy, request["unit"], request["action"], request["recover"])
    except (ValueError, OSError, subprocess.TimeoutExpired):
        response = {"outcome": "failed"}
    finally:
        reader.close()
    connection.settimeout(2)
    connection.sendall(json.dumps(response, ensure_ascii=True).encode() + b"\n")


if __name__ == "__main__":
    with socket.socket(fileno=0) as connected:
        serve(connected, load_policy(), pwd.getpwnam("hd2lab-idle-ops").pw_uid)
