"""Milestone 4: how well does the Segment tool work, as the viewer uses it?

Simulates a user on the labelled objects of a plot, through the SNAP service's own code
(`service.Service`: the plot prepared in the background, the window around the clicks, its reuse,
the cell budget), and reports IoU after each click and how much of each object its window covered.

  cd sam
  .venv/Scripts/python.exe evaluate.py PLOT.laz [...] --domain Outdoor --json results.jsonl
  .venv/Scripts/python.exe evaluate.py PLOT.laz --negative        # with the negative-click trick

Clicks: the first on the object's point nearest its centroid; then each in the middle of the
largest missing part, as in spike.py. With --negative, when the result has more extra points than
missing ones, the next click is a "negative click" in the middle of the extra points instead: the
viewer would segment what is under it as an object of its own and remove that from the result.

Runs already in the --json file (same plot, domain, budget and trick, with the feature map;
rows without "method" are from the tile per object before it) are skipped, so an
interrupted batch continues where it stopped. Stop the SNAP service first: both need the GPU.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import torch
from scipy.spatial import cKDTree

from service import MAX_CELLS, Service
from spike import CHECKPOINT, deepest_missing, load, nearest_to_centroid, object_classes


def server_positions(xyz: np.ndarray) -> np.ndarray:
    """Positions as the server sends them: float32, relative to the centre of the bounds."""
    return (xyz - (xyz.min(axis=0) + xyz.max(axis=0)) / 2).astype("<f4")


class User:
    """One simulated user on one plot."""

    def __init__(self, service: Service, cloud: str, xyz: np.ndarray, domain: str):
        self.service, self.cloud, self.xyz, self.domain = service, cloud, xyz, domain
        self.windows = 0
        self.seconds: list[float] = []

    def segment(self, clicks: list[int]) -> tuple[np.ndarray, dict]:
        start = time.perf_counter()
        points, info = self.service.segment(self.cloud, clicks, self.domain)
        self.seconds.append(time.perf_counter() - start)
        if info["waitSeconds"] is not None:
            self.windows += 1
        mask = np.zeros(len(self.xyz), bool)
        mask[points] = True
        return mask, info

    def in_window(self, info: dict) -> np.ndarray:
        low, high = np.array(info["window"]["min"]), np.array(info["window"]["max"])
        return np.all((self.xyz[:, :2] >= low[:2] - 1e-3) & (self.xyz[:, :2] <= high[:2] + 1e-3), axis=1)

    def object(self, truth: np.ndarray, clicks: int, negative: bool) -> dict:
        members = np.flatnonzero(truth)
        positive = [nearest_to_centroid(self.xyz, members)]
        negatives: list[int] = []
        removed: dict[int, np.ndarray] = {}
        ious, kinds, covered = [], [], None
        for _ in range(clicks):
            mask, info = self.segment(positive)
            inside = self.in_window(info)
            if covered is None:
                covered = float(inside[members].mean())
            if negatives:
                for point in negatives:
                    if point not in removed:
                        removed[point], _ = self.segment([point])
                # What a negative click segments often includes the object itself, so only the points
                # nearer to a negative click than to every positive one are removed.
                candidates = np.flatnonzero(mask & np.logical_or.reduce([removed[point] for point in negatives]))
                if len(candidates):
                    clicked = positive + negatives
                    _, nearest = cKDTree(self.xyz[clicked]).query(self.xyz[candidates], k=1, workers=-1)
                    mask[candidates[nearest >= len(positive)]] = False
            ious.append(float((mask & truth).sum() / max(1, (mask | truth).sum())))
            missing = np.flatnonzero(truth & ~mask & inside)
            extra = np.flatnonzero(mask & ~truth)
            if negative and len(extra) > len(missing) and len(extra):
                negatives.append(deepest_missing(self.xyz, extra, inside | mask))
                kinds.append("-")
            elif len(missing):
                positive.append(deepest_missing(self.xyz, missing, inside))
                kinds.append("+")
            else:
                # Nothing missing: click the object again, on its point farthest from the earlier clicks.
                reachable = np.flatnonzero(truth & inside)
                distance, _ = cKDTree(self.xyz[positive]).query(self.xyz[reachable], k=1)
                positive.append(int(reachable[np.argmax(distance)]))
                kinds.append("+")
        return {"iou": [round(value, 4) for value in ious], "covered": round(covered, 3), "clicks": "".join(kinds[:-1]),
                "windowSide": info["window"]["side"]}


def done(path: Path | None, key: dict) -> bool:
    if not path or not path.exists():
        return False
    for line in path.read_text().splitlines():
        row = json.loads(line)
        if all(row.get(name) == value for name, value in key.items()):
            return True
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("plots", type=Path, nargs="+")
    parser.add_argument("--domain", default="Outdoor", choices=["Outdoor", "Indoor", "Aerial"])
    parser.add_argument("--objects", type=int, default=10)
    parser.add_argument("--clicks", type=int, default=5)
    parser.add_argument("--min-points", type=int, default=500)
    parser.add_argument("--classes", help="comma-separated classes: only objects mostly of these")
    parser.add_argument("--max-cells", type=int, default=MAX_CELLS)
    parser.add_argument("--negative", action="store_true", help="use the negative-click trick")
    parser.add_argument("--json", type=Path, help="append results here; runs already in it are skipped")
    args = parser.parse_args()

    service = None
    for path in args.plots:
        key = {"plot": path.name, "dataset": path.parent.name, "domain": args.domain, "maxCells": args.max_cells,
               "negative": args.negative, "method": "map"}
        if done(args.json, key):
            print(f"skip {path.name}", flush=True)
            continue
        service = service or Service.load(CHECKPOINT, args.max_cells)
        xyz, instance, _, _, classes = load(path, None)
        if instance is None:
            print(f"skip {path.name}: no instances", flush=True)
            continue
        xyz = server_positions(xyz)
        cloud = hashlib.sha1(str(path).encode()).hexdigest()[:16]
        service.put_cloud(cloud, xyz.tobytes())
        # Prepared before the first click, as in the viewer after a while.
        while (status := service.map(cloud, args.domain))["state"] in ("planning", "building"):
            time.sleep(0.2)
        if status["state"] == "failed":
            print(f"skip {path.name}: {status['error']}", flush=True)
            continue
        ids, counts = np.unique(instance[instance > 0], return_counts=True)
        ids = ids[counts >= args.min_points]
        kind = object_classes(instance, classes)
        if args.classes:
            wanted = {int(value) for value in args.classes.split(",")}
            ids = np.array([object_id for object_id in ids if kind.get(int(object_id)) in wanted], dtype=ids.dtype)
        chosen = np.random.default_rng(0).choice(ids, size=min(args.objects, len(ids)), replace=False)
        user = User(service, cloud, xyz, args.domain)
        rows = []
        start = time.perf_counter()
        for object_id in chosen:
            truth = instance == object_id
            row = user.object(truth, args.clicks, args.negative)
            rows.append({"id": int(object_id), "class": kind.get(int(object_id)), "points": int(truth.sum()), **row})
        if not rows:
            print(f"skip {path.name}: no objects", flush=True)
            continue
        result = {
            **key, "points": len(xyz), "objects": len(rows),
            "iou": [round(float(value) * 100, 1) for value in np.mean([row["iou"] for row in rows], axis=0)],
            "covered": round(float(np.mean([row["covered"] for row in rows])), 3),
            "cutOff": sum(row["covered"] < 0.99 for row in rows),
            "tiles": status["total"], "buildSeconds": status["seconds"], "windows": user.windows,
            "clickSeconds": round(float(np.median(user.seconds)), 3),
            "seconds": round(time.perf_counter() - start, 1),
            "peakGb": round(torch.cuda.max_memory_allocated() / 2**30, 2),
        }
        print(json.dumps(result), flush=True)
        if args.json:
            with args.json.open("a") as out:
                out.write(json.dumps({**result, "rows": rows}) + "\n")


if __name__ == "__main__":
    main()
