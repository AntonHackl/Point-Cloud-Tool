"""The SNAP service: segments objects in a plot from clicks, for the viewer's Segment tool.

  cd sam
  uv run service.py            # or: scripts/t3-dev.ps1 sam

It listens on 127.0.0.1 only, at POINT_CLOUD_SAM_PORT, else POINT_CLOUD_PORT + 100, else 3100.
The Point Cloud Tool's server talks to it; the browser never does.

  GET  /status                      whether the model is ready, and on which device
  PUT  /clouds/{id}                 a plot's positions: little-endian float32 x, y, z per point
  POST /clouds/{id}/segment         {"clicks": [point, ...], "domain": "Outdoor"}
                                    -> little-endian uint32 indices of the object's points

Segment answers 404 for a cloud it doesn't have (the server then sends it). The first click
of an object chooses a square tile around it, as large as fits in GPU memory, and runs the
backbone on it; further clicks inside that tile reuse it and only run the small decoder.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import torch

from snap_runtime import GRID, Prepared, Snap

CHECKPOINT = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "point-cloud-tool" / "models" / "snap" / "SNAP_C.pth"
#: Height of the KITTI lidar above the road: Outdoor clouds are shifted to look like SemanticKITTI.
KITTI_SENSOR_HEIGHT = 1.73
#: Grid cells per tile. On an 8 GB GPU, 700k leaves room for clicks and for other programs;
#: near a million, Windows moves GPU memory into system RAM and everything gets several
#: times slower (sam/README.md).
MAX_CELLS = 700_000
#: The largest tile side in metres, even when more would fit.
MAX_SIDE = 100.0
#: Plots kept in memory, most recent first.
MAX_CLOUDS = 2


def default_port() -> int:
    if os.environ.get("POINT_CLOUD_SAM_PORT"):
        return int(os.environ["POINT_CLOUD_SAM_PORT"])
    if os.environ.get("POINT_CLOUD_PORT"):
        return int(os.environ["POINT_CLOUD_PORT"]) + 100
    return 3100


def tile_side(xyz: np.ndarray, centre: np.ndarray, grid: float, max_cells: int, max_side: float) -> float:
    """The side of the largest square tile around `centre` (x, y) whose points fill at most `max_cells` grid cells."""
    reach = np.abs(xyz[:, :2] - centre).max(axis=1)
    near = reach <= max_side / 2
    if not near.any():
        return max_side
    reach = reach[near]
    cells = np.floor(xyz[near] / grid).astype(np.int64)
    cells -= cells.min(axis=0)
    keys = (cells[:, 0] << 42) | (cells[:, 1] << 21) | cells[:, 2]
    # Each cell enters the tile at the distance of its nearest point.
    order = np.argsort(reach, kind="stable")
    _, first = np.unique(keys[order], return_index=True)
    entering = np.sort(reach[order][first])
    if len(entering) <= max_cells:
        return max_side
    return float(2 * entering[max_cells])


def to_model_frame(xyz: np.ndarray, centre: np.ndarray, domain: str) -> np.ndarray:
    """Coordinates as SNAP's domain expects: Outdoor like a car's lidar 1.73 m above the ground at the centre."""
    out = (xyz - np.r_[centre, 0]).astype(np.float32)
    if domain == "Outdoor":
        out[:, 2] -= np.percentile(out[:, 2], 2) + KITTI_SENSOR_HEIGHT
    return out


@dataclass
class Tile:
    cloud: str
    domain: str
    centre: np.ndarray
    side: float
    #: The cloud's points in the tile, ascending.
    index: np.ndarray
    prepared: Prepared
    #: The box the tile's points fill: the square, clipped to the points, over their full height.
    low: np.ndarray
    high: np.ndarray

    def contains(self, xyz: np.ndarray) -> bool:
        return bool(np.all(np.abs(xyz[:, :2] - self.centre) < self.side / 2))


class Service:
    def __init__(self, checkpoint: Path, max_cells: int):
        started = time.perf_counter()
        self.snap = Snap(checkpoint)
        self.device = torch.cuda.get_device_name() if torch.cuda.is_available() else "CPU"
        self.max_cells = max_cells
        self.clouds: OrderedDict[str, np.ndarray] = OrderedDict()
        self.tile: Tile | None = None
        #: One request at a time on the GPU.
        self.lock = threading.Lock()
        print(f"SNAP loaded on {self.device} in {time.perf_counter() - started:.1f} s", flush=True)

    def warm_up(self) -> None:
        """Runs the model once on a made-up cloud. The first run picks GPU kernels and takes several
        seconds longer than later ones; done here, it doesn't slow down the first click."""
        started = time.perf_counter()
        rng = np.random.default_rng(0)
        # A ground plane with trunks, 300k points over 30 x 30 m.
        ground = np.c_[rng.uniform(-15, 15, (200_000, 2)), rng.normal(0, 0.05, 200_000)]
        trunks = np.repeat(rng.uniform(-15, 15, (100, 2)), 1000, axis=0) + rng.normal(0, 0.2, (100_000, 2))
        cloud = np.r_[ground, np.c_[trunks, rng.uniform(0, 15, 100_000)]].astype(np.float32)
        with self.lock:
            prepared = self.snap.prepare(to_model_frame(cloud, np.zeros(2), "Outdoor"), "Outdoor")
            self.snap.segment(prepared, np.array([0]))
            del prepared
            torch.cuda.empty_cache()
        print(f"Warmed up in {time.perf_counter() - started:.1f} s", flush=True)

    def status(self) -> dict:
        return {"ready": True, "device": self.device, "model": "SNAP-C", "maxCells": self.max_cells}

    def put_cloud(self, cloud: str, body: bytes) -> None:
        if len(body) % 12:
            raise ValueError("Positions must be 3 float32 values per point.")
        xyz = np.frombuffer(body, dtype="<f4").reshape(-1, 3).copy()
        with self.lock:
            known = self.clouds.get(cloud)
            if known is not None and np.array_equal(known, xyz):
                # Sent again, for example when the plot is opened again: keep its tile.
                self.clouds.move_to_end(cloud, last=False)
                return
            if self.tile and self.tile.cloud == cloud:
                self.drop_tile()
            self.clouds[cloud] = xyz
            self.clouds.move_to_end(cloud, last=False)
            while len(self.clouds) > MAX_CLOUDS:
                self.clouds.popitem()

    def drop_tile(self) -> None:
        self.tile = None
        torch.cuda.empty_cache()

    def segment(self, cloud: str, clicks: list[int], domain: str) -> tuple[np.ndarray, dict]:
        with self.lock:
            xyz = self.clouds.get(cloud)
            if xyz is None:
                raise KeyError(cloud)
            self.clouds.move_to_end(cloud, last=False)
            clicked = np.asarray(clicks, dtype=np.int64)
            if not len(clicked) or clicked.min() < 0 or clicked.max() >= len(xyz):
                raise ValueError("Clicks must be point indices of the plot.")
            tile = self.tile
            prepared_now = tile is None or tile.cloud != cloud or tile.domain != domain or not tile.contains(xyz[clicked])
            if prepared_now:
                tile = self.prepare(cloud, xyz, xyz[clicked, :2].mean(axis=0), domain)
            positions = np.searchsorted(tile.index, clicked)
            if np.any(positions >= len(tile.index)) or np.any(tile.index[np.minimum(positions, len(tile.index) - 1)] != clicked):
                raise ValueError("The clicks are too far apart: they don't fit in one tile.")
            probability, score, seconds = self.snap.segment(tile.prepared, positions)
            points = tile.index[probability > 0.5].astype("<u4")
            info = {
                "score": round(score, 3), "points": len(points), "clicks": len(clicks),
                "tile": {"side": round(tile.side, 1), "cells": tile.prepared.cells, "points": len(tile.index),
                         "min": [round(float(value), 3) for value in tile.low],
                         "max": [round(float(value), 3) for value in tile.high]},
                "preparedSeconds": round(tile.prepared.seconds, 2) if prepared_now else None,
                "segmentSeconds": round(seconds, 3),
            }
            return points, info

    def prepare(self, cloud: str, xyz: np.ndarray, centre: np.ndarray, domain: str) -> Tile:
        self.drop_tile()
        budget = self.max_cells
        for attempt in range(3):
            side = tile_side(xyz, centre, GRID[domain], budget, MAX_SIDE)
            index = np.flatnonzero(np.all(np.abs(xyz[:, :2] - centre) < side / 2, axis=1))
            try:
                prepared = self.snap.prepare(to_model_frame(xyz[index], centre, domain), domain)
            except (torch.OutOfMemoryError, torch.AcceleratorError):
                # Other programs may hold GPU memory: try a smaller tile.
                torch.cuda.empty_cache()
                budget = budget * 6 // 10
                if attempt == 2:
                    raise
                continue
            inside = xyz[index]
            low = np.maximum(inside.min(axis=0), np.r_[centre - side / 2, -np.inf])
            high = np.minimum(inside.max(axis=0), np.r_[centre + side / 2, np.inf])
            self.tile = Tile(cloud, domain, centre, side, index, prepared, low, high)
            print(f"{cloud}: {domain} tile of {side:.1f} m, {len(index):,} points, {prepared.cells:,} cells, "
                  f"{prepared.seconds:.2f} s", flush=True)
            return self.tile
        raise RuntimeError("unreachable")


CLOUD = re.compile(r"^/clouds/([A-Za-z0-9_-]{1,64})(/segment)?$")


def handler(service: Service):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):  # noqa: A002  (quiet: the server logs requests)
            pass

        def reply(self, status: HTTPStatus, body: bytes = b"", content_type: str = "application/json", headers=None):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def error(self, status: HTTPStatus, message: str):
            self.reply(status, json.dumps({"error": message}).encode())

        def body(self) -> bytes:
            return self.rfile.read(int(self.headers.get("Content-Length", 0)))

        def do_GET(self):
            if self.path == "/status":
                self.reply(HTTPStatus.OK, json.dumps(service.status()).encode())
            else:
                self.error(HTTPStatus.NOT_FOUND, "Unknown path.")

        def do_PUT(self):
            match = CLOUD.match(self.path)
            if not match or match.group(2):
                return self.error(HTTPStatus.NOT_FOUND, "Unknown path.")
            try:
                service.put_cloud(match.group(1), self.body())
            except ValueError as error:
                return self.error(HTTPStatus.BAD_REQUEST, str(error))
            self.reply(HTTPStatus.NO_CONTENT)

        def do_POST(self):
            match = CLOUD.match(self.path)
            if not match or not match.group(2):
                return self.error(HTTPStatus.NOT_FOUND, "Unknown path.")
            try:
                request = json.loads(self.body())
                domain = request.get("domain", "Outdoor")
                if domain not in GRID:
                    raise ValueError(f"Unknown domain {domain!r}.")
                points, info = service.segment(match.group(1), [int(click) for click in request["clicks"]], domain)
            except KeyError:
                return self.error(HTTPStatus.NOT_FOUND, "Unknown cloud.")
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                return self.error(HTTPStatus.BAD_REQUEST, str(error))
            except (torch.OutOfMemoryError, torch.AcceleratorError):
                torch.cuda.empty_cache()
                return self.error(HTTPStatus.INSUFFICIENT_STORAGE, "The GPU ran out of memory. Close other programs that use it.")
            self.reply(HTTPStatus.OK, points.tobytes(), "application/octet-stream", {"X-Snap": json.dumps(info)})

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--port", type=int, default=default_port())
    parser.add_argument("--checkpoint", type=Path, default=CHECKPOINT)
    parser.add_argument("--max-cells", type=int, default=MAX_CELLS, help="grid cells per tile; lower it on a smaller GPU")
    args = parser.parse_args()
    if not args.checkpoint.exists():
        raise SystemExit(f"No checkpoint at {args.checkpoint}. See sam/README.md for the download.")
    service = Service(args.checkpoint, args.max_cells)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler(service))
    print(f"SNAP service is running at http://127.0.0.1:{args.port}", flush=True)
    # Requests that arrive meanwhile wait for it.
    threading.Thread(target=service.warm_up, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
