"""Where does preparing a region spend its time? Prepares crops repeatedly in one process.

  sam/.venv/Scripts/python.exe sam/timing.py PLOT.laz --crops 10,10,10,15 [--domain Outdoor]

The first run includes one-time costs (CUDA start-up, spconv picking kernels for new sizes);
later runs of the same size show the steady state.
"""

from __future__ import annotations

import argparse
import subprocess
import time
from pathlib import Path

import torch

from snap_runtime import Snap
from spike import CHECKPOINT, load, to_frame


def gpu_state() -> str:
    query = "memory.used,utilization.gpu,clocks.sm,power.draw"
    out = subprocess.run(["nvidia-smi", f"--query-gpu={query}", "--format=csv,noheader"], capture_output=True, text=True)
    return out.stdout.strip()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("plot", type=Path)
    parser.add_argument("--crops", default="10,10,10")
    parser.add_argument("--domain", default="Outdoor")
    parser.add_argument("--full", action="store_true")
    args = parser.parse_args()

    start = time.perf_counter()
    snap = Snap(CHECKPOINT, half=not args.full)
    print(f"model loaded in {time.perf_counter() - start:.1f} s | GPU {gpu_state()}", flush=True)
    for size in [float(value) for value in args.crops.split(",")]:
        xyz, _, _, color, _ = load(args.plot, size or None)
        frame = to_frame(xyz, "sensor")
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()
        prepared = snap.prepare(frame, args.domain, None, None, color)
        # Split the time: grid sampling on the CPU, then the network on the GPU.
        torch.cuda.synchronize()
        print(f"crop {size:4.0f} m: {len(xyz):>9,} points -> {prepared.cells:>9,} cells | "
              f"prepare {prepared.seconds:6.2f} s (CPU {prepared.cpu_seconds:5.2f} s, GPU {prepared.seconds - prepared.cpu_seconds:6.2f} s) | "
              f"peak {torch.cuda.max_memory_allocated() / 2**30:4.2f} GB | GPU {gpu_state()}", flush=True)
        del prepared


if __name__ == "__main__":
    main()
