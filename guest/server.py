#!/usr/bin/env python3
"""Counter server: one JSON line/second with boot_id, pid, counter, time.

These three prove a real migration: restore-from-memory keeps them (same boot_id,
same pid, counter continues 5->6); a reboot/restart would reset all three.

Background ticker + per-connection threads (not one blocking loop): migration
snapshots this mid-send, and the destination's TCP stack still thinks the old
connection is alive (no FIN), so a single-connection server would keep writing to
the dead socket and never accept the proxy's new one. accept() must stay ready
and the counter must be independent of any socket.
"""
import json, os, socket, threading, time

PORT = 8080
with open("/proc/sys/kernel/random/boot_id") as f:
    BOOT_ID = f.read().strip()
PID = os.getpid()
counter = 0


def ticker():
    global counter
    while True:
        time.sleep(1)
        counter += 1


def handle(conn):
    last = -1
    try:
        while True:
            if counter != last:
                last = counter
                line = json.dumps({
                    "boot_id": BOOT_ID, "pid": PID, "counter": counter,
                    "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                }) + "\n"
                conn.sendall(line.encode())
            time.sleep(0.2)
    except OSError:
        pass  # client/proxy went away (e.g. old connection after cutover)
    finally:
        conn.close()


def main():
    threading.Thread(target=ticker, daemon=True).start()
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("0.0.0.0", PORT))
    s.listen(8)
    while True:  # always ready to accept a fresh connection (incl. after migration)
        conn, _ = s.accept()
        threading.Thread(target=handle, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
