"""Milestone 1: does SNAP work on our plots, and what does it cost?

Simulates clicks on ground-truth objects of a LAS/LAZ plot and reports IoU after each click,
GPU memory and timings. With --sweep it only prepares square crops of growing size to find
how much fits in GPU memory.

  sam/.venv/Scripts/python.exe -I sam/spike.py PLOT.laz --domain Outdoor --frame sensor
  sam/.venv/Scripts/python.exe -I sam/spike.py PLOT.laz --sweep 10,20,30,40

Click protocol: the first click on the object's point nearest its centroid (SNAP's
`--use_centroid`); every further click on the missing point farthest from the edge of the
missing region (as AGILE3D). SNAP has positive clicks only, so clicks can't remove extra points.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

import laspy
import numpy as np
import torch
from scipy.spatial import cKDTree

from snap_runtime import Snap

CHECKPOINT = Path(os.environ.get("LOCALAPPDATA", "")) / "point-cloud-tool" / "models" / "snap" / "SNAP_C.pth"
#: Height of the KITTI lidar above the road, so "sensor" frames look like SemanticKITTI.
KITTI_SENSOR_HEIGHT = 1.73


def load(path: Path, crop: float | None):
    las = laspy.read(path)
    xyz = np.c_[las.x, las.y, las.z]
    names = set(las.point_format.dimension_names)
    field = next((name for name in ("instance_id", "treeID", "treeid") if name in names), None)
    instance = np.asarray(las[field]).astype(np.int64) if field else None
    intensity = np.asarray(las.intensity).astype(np.float32) if "intensity" in names else None
    color = np.c_[las.red, las.green, las.blue].astype(np.float32) / 257 if "red" in names and las.red.any() else None
    classes = np.asarray(las.classification).astype(np.int64)
    if crop:
        centre = (xyz[:, :2].min(0) + xyz[:, :2].max(0)) / 2
        keep = np.all(np.abs(xyz[:, :2] - centre) <= crop / 2, axis=1)
        xyz, intensity, color = xyz[keep], intensity[keep] if intensity is not None else None, color[keep] if color is not None else None
        instance = instance[keep] if instance is not None else None
        classes = classes[keep]
    return xyz, instance, intensity, color, classes


def to_frame(xyz: np.ndarray, frame: str) -> np.ndarray:
    """Outdoor uses coordinates as given, so choose the frame here. Indoor and Aerial centre the cloud themselves."""
    out = xyz - np.r_[(xyz[:, :2].min(0) + xyz[:, :2].max(0)) / 2, 0]
    ground = np.percentile(out[:, 2], 2)
    if frame == "sensor":
        out[:, 2] -= ground + KITTI_SENSOR_HEIGHT
    elif frame == "ground0":
        out[:, 2] -= ground
    return out.astype(np.float32)


def nearest_to_centroid(xyz: np.ndarray, members: np.ndarray) -> int:
    points = xyz[members]
    return int(members[np.argmin(((points - points.mean(0)) ** 2).sum(1))])


def deepest_missing(xyz: np.ndarray, missing: np.ndarray, region: np.ndarray | None = None) -> int:
    """The missing point farthest from any point that isn't missing: the middle of the largest error.

    `region` (a mask) limits the points that aren't missing to those near the missing ones, which is much
    faster on a large cloud; the missing points must lie inside it."""
    others = np.ones(len(xyz), bool) if region is None else region.copy()
    others[missing] = False
    distance, _ = cKDTree(xyz[others]).query(xyz[missing], k=1, workers=-1)
    return int(missing[np.argmax(distance)])


def object_classes(instance: np.ndarray, classes: np.ndarray) -> dict[int, int]:
    """The most common class of each object."""
    order = np.lexsort((classes, instance))
    pairs, counts = np.unique(np.c_[instance[order], classes[order]], axis=0, return_counts=True)
    best: dict[int, tuple[int, int]] = {}
    for (object_id, value), count in zip(pairs.tolist(), counts.tolist()):
        if object_id > 0 and count > best.get(object_id, (0, -1))[1]:
            best[object_id] = (value, count)
    return {object_id: value for object_id, (value, _) in best.items()}


def evaluate(snap: Snap, xyz, instance, region, objects: int, clicks: int, min_points: int, seed: int,
             classes: np.ndarray | None = None, only: set[int] | None = None):
    """`region(first_click)` returns (prepared, indices of the cloud it covers): the whole cloud, or a tile.

    With `only`, evaluates only objects whose most common class is in it."""
    ids, counts = np.unique(instance[instance > 0], return_counts=True)
    ids = ids[counts >= min_points]
    kind = object_classes(instance, classes) if classes is not None else {}
    if only:
        ids = np.array([object_id for object_id in ids if kind.get(int(object_id)) in only], dtype=ids.dtype)
    rng = np.random.default_rng(seed)
    chosen = rng.choice(ids, size=min(objects, len(ids)), replace=False)
    rows, decode, prepares = [], [], []
    for object_id in chosen:
        truth = instance == object_id
        members = np.flatnonzero(truth)
        first = nearest_to_centroid(xyz, members)
        prepared, covered = region(first)
        prepares.append((prepared.seconds, prepared.cells))
        position = np.full(len(xyz), -1)
        position[covered] = np.arange(len(covered))
        inside = np.zeros(len(xyz), bool)
        inside[covered] = True
        picked = [first]
        ious, scores = [], []
        for _ in range(clicks):
            probability, score, seconds = snap.segment(prepared, position[np.array(picked)])
            decode.append(seconds)
            predicted = np.zeros(len(xyz), bool)
            predicted[covered] = probability > 0.5
            ious.append(float((predicted & truth).sum() / max(1, (predicted | truth).sum())))
            scores.append(score)
            # Only points in the region can be clicked.
            missing = np.flatnonzero(truth & ~predicted & inside)
            if len(missing):
                picked.append(deepest_missing(xyz, missing, inside))
            else:
                # Nothing missing, only extra points: like SNAP's evaluation, click the object again,
                # here on its point farthest from the earlier clicks.
                reachable = np.flatnonzero(truth & inside)
                distance, _ = cKDTree(xyz[picked]).query(xyz[reachable], k=1)
                picked.append(int(reachable[np.argmax(distance)]))
        rows.append({"id": int(object_id), "class": kind.get(int(object_id)), "points": int(truth.sum()),
                     "covered": round(float(inside[members].mean()), 3), "iou": ious, "score": scores[0]})
    return rows, decode, prepares


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("plot", type=Path)
    parser.add_argument("--domain", default="Outdoor", choices=["Outdoor", "Aerial", "Indoor"])
    parser.add_argument("--frame", default="sensor", choices=["sensor", "ground0", "raw"])
    parser.add_argument("--grid", type=float)
    parser.add_argument("--crop", type=float, help="square crop side in metres around the plot centre")
    parser.add_argument("--intensity", action="store_true", help="give the model intensity (scaled to 0-1)")
    parser.add_argument("--objects", type=int, default=15)
    parser.add_argument("--clicks", type=int, default=5)
    parser.add_argument("--min-points", type=int, default=500)
    parser.add_argument("--classes", help="comma-separated classes: only objects mostly of these")
    parser.add_argument("--sweep", help="comma-separated crop sizes in metres: prepare only, report memory")
    parser.add_argument("--json", type=Path, help="append the result as one JSON line")
    parser.add_argument("--full", action="store_true", help="full precision instead of half")
    parser.add_argument("--tile", type=float, help="prepare a square tile of this side (m) around each object's first click")
    args = parser.parse_args()

    snap = Snap(CHECKPOINT, half=not args.full)
    if args.sweep:
        for size in [float(value) for value in args.sweep.split(",")]:
            xyz, _, intensity, color, _ = load(args.plot, size)
            torch.cuda.empty_cache()
            torch.cuda.reset_peak_memory_stats()
            try:
                prepared = snap.prepare(to_frame(xyz, args.frame), args.domain, args.grid, None, color)
                peak = torch.cuda.max_memory_allocated() / 2**30
                print(f"crop {size:5.0f} m: {len(xyz):>9,} points -> {prepared.cells:>9,} cells, "
                      f"prepare {prepared.seconds:5.2f} s, peak GPU {peak:4.2f} GB")
                del prepared
            except (torch.OutOfMemoryError, torch.AcceleratorError):
                print(f"crop {size:5.0f} m: {len(xyz):>9,} points -> out of GPU memory")
                break
        return

    xyz, instance, intensity, color, classes = load(args.plot, args.crop)
    if instance is None:
        raise SystemExit("The plot has no instance field.")
    strength = (intensity / max(1.0, float(intensity.max())))[:, None] if args.intensity and intensity is not None else None
    torch.cuda.reset_peak_memory_stats()
    pick = lambda array, index: None if array is None else array[index]

    def region(first: int):
        if args.tile:
            # As the tool will: a square tile around the first click, full height.
            index = np.flatnonzero(np.all(np.abs(xyz[:, :2] - xyz[first, :2]) <= args.tile / 2, axis=1))
        else:
            index = np.arange(len(xyz))
            if region.whole is not None:
                return region.whole, index
        prepared = snap.prepare(to_frame(xyz[index], args.frame), args.domain, args.grid, pick(strength, index), pick(color, index))
        if not args.tile:
            region.whole = prepared
        return prepared, index

    region.whole = None
    only = {int(value) for value in args.classes.split(",")} if args.classes else None
    rows, decode, prepares = evaluate(snap, xyz, instance, region, args.objects, args.clicks, args.min_points, seed=0,
                                      classes=classes, only=only)
    mean = np.mean([row["iou"] for row in rows], axis=0)
    by_class = {}
    for row in rows:
        by_class.setdefault(str(row["class"]), []).append(row["iou"])
    result = {
        "plot": args.plot.name, "domain": args.domain, "frame": args.frame, "grid": args.grid, "crop": args.crop,
        "tile": args.tile, "intensity": args.intensity, "half": not args.full, "points": len(xyz),
        "cells": int(np.mean([cells for _, cells in prepares])), "objects": len(rows),
        "covered": round(float(np.mean([row["covered"] for row in rows])), 3),
        "prepare_s": round(float(np.mean([seconds for seconds, _ in prepares])), 2), "click_s": round(float(np.mean(decode)), 3),
        "peak_gb": round(torch.cuda.max_memory_allocated() / 2**30, 2),
        "iou": [round(float(value) * 100, 1) for value in mean],
        "by_class": {key: {"objects": len(values), "iou": [round(float(value) * 100, 1) for value in np.mean(values, axis=0)]}
                     for key, values in sorted(by_class.items())},
    }
    print(json.dumps(result))
    if args.json:
        with args.json.open("a") as out:
            out.write(json.dumps({**result, "rows": rows}) + "\n")


if __name__ == "__main__":
    main()
