#!/usr/bin/env python3
"""Submit your work for one step of the <Alaan/> Hackathon (v3: the receipts incident).

Usage:
    python submit.py 1     (or any step from 2 to 7)

Run it from anywhere. It reads the TOKEN and SERVER files next to this script
and uploads the files for that step. You can resubmit; the latest one counts.
"""

import base64
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
MAX_BYTES = 3500000  # raw size; base64 grows it by 4/3, to just under the 5 MB server limit

# step -> (required files, optional files, optional folders, optional globs)
# A folder is "name" (every file) or ("name", ".ext") (only files ending in .ext, at any depth).
# 1 Triage, 2 Wrong matches, 3 Vanished receipts, 4 Code fix, 5 Infra fix, 6 Observability, 7 Postmortem
STEPS = {
    1: (["answers/step1.md"], [], [], []),
    2: (["answers/step2.md"], [], [], []),
    3: (["answers/step3.md"], [], [], []),
    4: (["worker/consumer.js"], ["worker/matcher.js", "worker/store.js", "worker/main.js", "package.json"],
        [("tests", ".js")], []),
    5: (["infra/main.tf", "answers/step5.md"], [], [], []),
    6: (["answers/step6_alerts.md"], [], [], [("dashboards", ".json")]),
    7: (["answers/step7_postmortem.md"], [], [], []),
}
SKIP_DIRS = {"__pycache__", ".git", ".venv", "venv", "node_modules", ".pytest_cache", ".ipynb_checkpoints"}
SKIP_FILES = {".DS_Store", "Thumbs.db"}


def fail(msg, code=1):
    sys.stderr.write("Error: " + msg + "\n")
    sys.exit(code)


def read_setting(name):
    path = os.path.join(HERE, name)
    try:
        with open(path, encoding="utf-8") as f:
            value = f.read().strip()
    except OSError:
        fail("The %s file is missing. It must sit next to submit.py. "
             "Download the kit again from your badge page." % name)
    if not value:
        fail("The %s file is empty. Download the kit again from your badge page." % name)
    return value


def collect(step):
    required, optional, folders, globs = STEPS[step]
    files = {}
    missing = [rel for rel in required if not os.path.isfile(os.path.join(HERE, *rel.split("/")))]
    if missing:
        fail("Step %d needs these files, and they are missing:\n  %s\n"
             "Create them in %s and run this again." % (step, "\n  ".join(missing), HERE))
    for rel in required + optional:
        full = os.path.join(HERE, *rel.split("/"))
        if os.path.isfile(full):
            files[rel] = full
    for folder in folders:
        folder, ext = folder if isinstance(folder, tuple) else (folder, "")
        top = os.path.join(HERE, *folder.split("/"))
        if not os.path.isdir(top):
            continue
        for root, dirs, names in os.walk(top):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
            for name in sorted(names):
                if name in SKIP_FILES or name.endswith(".pyc") or not name.endswith(ext):
                    continue
                full = os.path.join(root, name)
                rel = os.path.relpath(full, HERE).replace(os.sep, "/")
                files[rel] = full
    for folder, ext in globs:
        top = os.path.join(HERE, *folder.split("/"))
        if os.path.isdir(top):
            for name in sorted(os.listdir(top)):
                full = os.path.join(top, name)
                if name.endswith(ext) and os.path.isfile(full):
                    files[folder + "/" + name] = full
    return files


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in [str(n) for n in STEPS]:
        fail("Usage: python submit.py N   (N is the step, 1 to 7: 1 Triage, 2 Wrong matches, "
             "3 Vanished receipts, 4 Code fix, 5 Infra fix, 6 Observability, 7 Postmortem)", 2)
    step = int(sys.argv[1])
    token = read_setting("TOKEN")
    server = read_setting("SERVER").rstrip("/")

    files = collect(step)
    total = 0
    payload = {}
    for rel, full in files.items():
        with open(full, "rb") as f:
            data = f.read()
        total += len(data)
        payload[rel] = base64.b64encode(data).decode("ascii")
    if total > MAX_BYTES:
        fail("These files add up to %.1f MB. The limit is 3.5 MB. Remove large files and try again."
             % (total / 1048576.0))

    body = json.dumps({"token": token, "step": step, "files": payload}).encode("utf-8")
    req = urllib.request.Request(
        server + "/api/submit", data=body, method="POST",
        headers={"Content-Type": "application/json", "User-Agent": "hireathon-submit/1"})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            reply = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        try:
            detail = json.loads(detail).get("error", detail)
        except ValueError:
            pass
        fail("The server refused the submission (HTTP %d): %s" % (e.code, detail.strip()[:300]))
    except (urllib.error.URLError, OSError) as e:
        fail("Can't reach the server at %s (%s). Check your Wi-Fi and try again. "
             "If it keeps failing, tell an engineer." % (server, getattr(e, "reason", e)))
    except ValueError:
        fail("The server sent a reply this script can't read. Tell an engineer.")

    if not reply.get("ok"):
        fail("The server did not accept the submission: %s" % reply)
    print("Uploaded %d file%s:" % (len(files), "" if len(files) == 1 else "s"))
    for rel in files:
        print("  " + rel)
    print("Step %d submitted at %s. You can resubmit; the latest counts."
          % (step, datetime.now().strftime("%H:%M")))


if __name__ == "__main__":
    main()
