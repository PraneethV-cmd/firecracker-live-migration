#!/usr/bin/env python3
"""Guest agent: a tiny control channel the worker reaches over the VM network.

Backs the control-plane's files.write and commands.run. Newline-delimited JSON
in, one JSON reply out. This lives in guest memory, so it survives a snapshot/
restore just like the counter server does.
"""
import base64, json, os, socket, subprocess, threading

HOST, PORT = "0.0.0.0", 9000


def handle(conn):
    f = conn.makefile("rwb")
    for line in f:
        try:
            req = json.loads(line)
            op = req.get("op")
            if op == "write":
                path = req["path"]
                os.makedirs(os.path.dirname(path) or "/", exist_ok=True)
                with open(path, "wb") as out:
                    out.write(base64.b64decode(req["content_b64"]))
                reply = {"ok": True}
            elif op == "exec":
                cmd = req["command"]
                if req.get("background"):
                    p = subprocess.Popen(cmd, shell=True)
                    reply = {"ok": True, "pid": p.pid}
                else:
                    r = subprocess.run(cmd, shell=True, capture_output=True, text=True)
                    reply = {"ok": r.returncode == 0, "code": r.returncode,
                             "stdout": r.stdout, "stderr": r.stderr}
            else:
                reply = {"ok": False, "error": f"unknown op {op}"}
        except Exception as e:  # ponytail: coarse catch — a demo agent, not an RPC framework
            reply = {"ok": False, "error": str(e)}
        f.write((json.dumps(reply) + "\n").encode())
        f.flush()


def main():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((HOST, PORT))
    s.listen(8)
    while True:
        conn, _ = s.accept()
        threading.Thread(target=handle, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
