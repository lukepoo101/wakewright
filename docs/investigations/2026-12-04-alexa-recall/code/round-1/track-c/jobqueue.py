"""Run training jobs from a queue file with K at a time on the one GPU (resumable).

python jobqueue.py QUEUE_FILE [-k 3]
Each line: NAME SEED ARCH [make_config args...]   ('#' comments). A job whose run folder has
`done` is skipped; an interrupted one resumes from its checkpoint (train.sh). Lines added to the
queue file while it runs are picked up. Logs: $TC_ROOT/logs/queue.log, $TC_ROOT/runs/NAME/train.log
(TC_ROOT defaults to the working directory)."""
import argparse
import os
import shlex
import subprocess
import time
from pathlib import Path

L = Path(os.environ.get("TC_ROOT", ".")).resolve()
HERE = Path(__file__).resolve().parent


def jobs(q):
    out = []
    for line in Path(q).read_text().splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            out.append(shlex.split(line))
    return out


def log(msg):
    (L / "logs").mkdir(parents=True, exist_ok=True)
    with open(L / "logs/queue.log", "a") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%S ") + msg + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("queue")
    ap.add_argument("-k", type=int, default=3)
    a = ap.parse_args()
    running = {}
    tried = set()
    while True:
        for n, p in list(running.items()):
            if p.poll() is not None:
                log(f"end {n} rc={p.returncode}")
                del running[n]
        pending = [j for j in jobs(a.queue) if not (L / "runs" / j[0] / "done").exists()
                   and j[0] not in running and j[0] not in tried]
        if not pending and not running:
            log("queue empty")
            break
        while pending and len(running) < a.k:
            name, seed, arch, *cfg = pending.pop(0)
            subprocess.run(["python", str(HERE / "make_config.py"), name, *cfg], check=True,
                           stdout=subprocess.DEVNULL)
            running[name] = subprocess.Popen(["bash", str(HERE / "train.sh"), name, seed, arch])
            tried.add(name)
            log(f"start {name} seed={seed} arch={arch} {' '.join(cfg)}")
        time.sleep(20)


if __name__ == "__main__":
    main()
