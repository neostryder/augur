"""Copy the Laya server and trainer scripts to the machines that run them.

    python deploy.py                 this PC:   %LOCALAPPDATA%/Augur/laya/lora and run-laya.ps1
    python deploy.py --sync          the second machine: ~/laya-serve/lora over ssh

Both hosts run the same files from a `lora` folder inside their Laya home, so the scripts find the
adapters, data and logs one level up without any setting.
"""

import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "src")
FILES = ["browser_guard.py", "calib.py", "env.py", "lora.py", "ctxutil.py", "loadgate.py", "pool.py", "sync.py", "selftrain.py", "serve_lora.py", "train.py"]
sys.path.insert(0, os.path.join(HERE, "src"))
from pool import load_config  # noqa: E402

SYNC_HOST = os.environ.get("LAYA_SYNC_HOST") or os.environ.get("LAYA_BILBO") or load_config().get("syncHost") or ""


def local_home() -> str:
    return os.environ.get("LAYA_HOME") or os.path.join(os.environ["LOCALAPPDATA"], "Augur", "laya")


def main() -> None:
    if "--sync" in sys.argv or "--charlie" in sys.argv:
        if not SYNC_HOST:
            sys.exit("No second machine is set. Put syncHost (user@host) in ~/.augur/laya.json, or set LAYA_SYNC_HOST.")
        for f in FILES:
            subprocess.run(["scp", "-q", os.path.join(SRC, f), f"{SYNC_HOST}:laya-serve/lora/{f}"], check=True)
        print(f"copied {len(FILES)} files to {SYNC_HOST}:laya-serve/lora")
        return
    dest = os.path.join(local_home(), "lora")
    os.makedirs(dest, exist_ok=True)
    for f in FILES:
        shutil.copyfile(os.path.join(SRC, f), os.path.join(dest, f))
    shutil.copyfile(os.path.join(HERE, "windows", "run-laya.ps1"), os.path.join(local_home(), "run-laya.ps1"))
    print(f"copied {len(FILES)} files to {dest}, and the launcher beside it")


if __name__ == "__main__":
    main()
