#!/usr/bin/env python3
"""Counter server. Streams one JSON line per second:

  boot_id  - /proc/sys/kernel/random/boot_id, fixed for a kernel's lifetime.
             Same kernel restored from snapshot => same boot_id. A reboot changes it.
  pid      - our process id. Restored from memory => same pid. A restart changes it.
  counter  - a background ticker, +1 per second. Restored => continues (5 -> 6).
             A restart resets it to 0.

Why a background ticker + per-connection threads (not one blocking loop): a live
migration snapshots this process mid-send. On the destination the guest's TCP
stack still believes the OLD connection is alive (it never saw a FIN), so a
single-connection server would keep writing into the dead socket and never
accept the proxy's NEW connection. Keeping accept() always ready — and the
counter independent of any socket — is what lets the stream resume after cutover.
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
