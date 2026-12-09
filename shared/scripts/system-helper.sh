#!/bin/bash
# The server authenticates the socket peer; this client grants no privileges.
set -euo pipefail
if [ "$#" -ne 1 ]; then
  echo 'Use one of: facts, free-space, refresh-packages, restart-tunnel.' >&2
  exit 2
fi
case "$1" in
  facts|free-space|refresh-packages|restart-tunnel) ;;
  *) echo 'Use one of: facts, free-space, refresh-packages, restart-tunnel.' >&2; exit 2 ;;
esac
house="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
exec /usr/bin/python3 -I - "$house" "$1" <<'PY'
import json
import os
import re
import socket
import sys

prefix = os.path.basename(sys.argv[1])
if not re.fullmatch(r"embervy(?:-[a-z0-9-]{2,20})?", prefix):
    print("The system helper is not available for this house.", file=sys.stderr)
    sys.exit(3)
path = "/run/embervy-helper/" + prefix + ".sock"
try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(3320)
        connection.connect(path)
        connection.sendall((sys.argv[2] + "\n").encode("ascii"))
        connection.shutdown(socket.SHUT_WR)
        answer = b""
        while len(answer) <= 4096:
            part = connection.recv(4097 - len(answer))
            if not part:
                break
            answer += part
            if b"\n" in answer:
                break
        if len(answer) > 4096 or not answer.endswith(b"\n") or answer.count(b"\n") != 1:
            raise ValueError("Invalid helper response")
        result = json.loads(answer)
        print(answer.decode("utf-8"), end="")
        sys.exit(0 if result.get("ok") is True else 1)
except (FileNotFoundError, ConnectionRefusedError):
    print("The system helper is not available for this house.", file=sys.stderr)
    sys.exit(3)
except (OSError, ValueError):
    print("The system helper could not complete the request.", file=sys.stderr)
    sys.exit(4)
PY
