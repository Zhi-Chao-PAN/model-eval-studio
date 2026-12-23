"""Hold the local queue directory itself across exec into the Next server."""
import fcntl
import os
from pathlib import Path
import sys


def fail(message):
    sys.exit("[local-worker] " + message)


if len(sys.argv) != 1:
    fail("configure WORKFLOW_LOCAL_DATA_DIR and PORT in the environment")
hosted = any(os.environ.get(name) for name in ("VERCEL", "VERCEL_ENV", "VERCEL_DEPLOYMENT_ID"))
if (os.environ.get("NODE_ENV") == "production" or hosted
        or os.environ.get("WORKFLOW_TARGET_WORLD") not in (None, "local")):
    fail("this command requires a local development environment")
directory = os.environ.get("WORKFLOW_LOCAL_DATA_DIR")
if not directory:
    fail("set WORKFLOW_LOCAL_DATA_DIR to the queue directory to recover")
try:
    directory = Path(directory).resolve()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    fail("queue directory already owned")
except OSError:
    fail("cannot open or lock the local queue directory")

# No PID file or supervising process. The kernel releases this flock when the
# server exits, including SIGKILL. Keep the directory FD open across this exec.
os.set_inheritable(fd, True)
os.environ["WORKFLOW_LOCAL_DATA_DIR"] = str(directory)
os.environ["WORKFLOW_TARGET_WORLD"] = "local"
os.environ["NODE_ENV"] = "development"
try:
    os.execvp("node", ["node", str(Path(__file__).with_suffix(".mjs")), str(fd)])
except OSError:
    fail("cannot execute Node.js")
