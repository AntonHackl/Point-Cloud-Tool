"""The SNAP service: segments objects in a plot from clicks, for the viewer's Segment tool.

  cd sam
  uv run service.py            # or: scripts/t3-dev.ps1 sam

It listens on 127.0.0.1 only, at POINT_CLOUD_SAM_PORT, else POINT_CLOUD_PORT + 100, else 3100.
The Point Cloud Tool's server talks to it; the browser never does.

  GET  /status                      whether the model is ready, and on which device
  PUT  /clouds/{id}                 a plot's positions: little-endian float32 x, y, z per point
  POST /clouds/{id}/map             {"domain": "Outdoor"}: starts preparing the plot unless it is
                                    already; answers the progress (MapStatus below)
  POST /clouds/{id}/segment         {"clicks": [point, ...], "domain": "Outdoor"}
                                    -> little-endian uint32 indices of the object's points

The service holds one plot. Map and segment answer 404 for another one (the server then sends
it). Preparing runs SNAP's backbone over the whole plot in the background, tile by tile, and
keeps every grid cell's features in RAM (snap_runtime.FeatureMap). A click then copies a window
of up to `max_cells` cells around the object's clicks to the GPU and runs only the small decoder;
further clicks inside that window reuse it. A click in a part not prepared yet moves its window's
tiles to the front of the queue, waits only for those holding the clicks, and uses the window
without the rest; the next click takes the window again once more of it is done.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import threading
import time
import traceback
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import torch

from snap_runtime import GRID, FeatureMap, Snap

CHECKPOINT = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "point-cloud-tool" / "models" / "snap" / "SNAP_C.pth"
#: Grid cells per tile and per click window. On an 8 GB GPU, 700k leaves room for other programs;
#: near a million, Windows moves GPU memory into system RAM and everything gets several times
#: slower (sam/README.md).
MAX_CELLS = 700_000
#: The largest click window side in metres, even when more would fit.
MAX_SIDE = 100.0


def checkpoint_identity(checkpoint: Path) -> dict:
    """The checkpoint's file name and SHA-256, so each mask records which model computed it.
    Hashing a large checkpoint takes seconds, so the result is kept next to it as
    `<name>.sha256.json` and reused while the file keeps its size and modification time."""
    stat = checkpoint.stat()
    cache = checkpoint.with_name(checkpoint.name + ".sha256.json")
    try:
        cached = json.loads(cache.read_text())
        if cached["size"] == stat.st_size and cached["mtime_ns"] == stat.st_mtime_ns:
            return {"file": checkpoint.name, "sha256": cached["sha256"]}
    except (OSError, ValueError, KeyError, TypeError):
        pass
    digest = hashlib.sha256()
    with checkpoint.open("rb") as file:
        while chunk := file.read(1 << 20):
            digest.update(chunk)
    sha256 = digest.hexdigest()
    try:
        cache.write_text(json.dumps({"size": stat.st_size, "mtime_ns": stat.st_mtime_ns, "sha256": sha256}))
    except OSError:
        pass  # Hashed again next time.
    return {"file": checkpoint.name, "sha256": sha256}


def default_port() -> int:
    if os.environ.get("POINT_CLOUD_SAM_PORT"):
        return int(os.environ["POINT_CLOUD_SAM_PORT"])
    if os.environ.get("POINT_CLOUD_PORT"):
        return int(os.environ["POINT_CLOUD_PORT"]) + 100
    return 3100


class Cancelled(Exception):
    """Another plot or scan type took the request's place."""


class MapFailed(Exception):
    """Preparing the plot failed; the message says why."""


GPU_FULL = "The GPU ran out of memory. Close other programs that use it, then click again."


@dataclass
class Build:
    """Preparing one plot for one scan type."""

    cloud: str
    domain: str
    started: float
    map: FeatureMap | None = None
    error: str | None = None
    seconds: float | None = None
    #: Tiles a waiting click needs, first.
    urgent: tuple[int, ...] = ()

    def pending(self) -> bool:
        return self.error is None and (self.map is None or self.map.done < len(self.map.tiles))

    def next_tile(self) -> int:
        tiles = self.map.tiles
        for number in self.urgent:
            if not tiles[number].done:
                return number
        return next(number for number, tile in enumerate(tiles) if not tile.done)

    def status(self) -> dict:
        tiles = self.map.tiles if self.map else []
        state = "failed" if self.error else "planning" if self.map is None else "building" if self.pending() else "ready"
        return {
            "domain": self.domain, "state": state, "done": sum(tile.done for tile in tiles), "total": len(tiles),
            "error": self.error,
            "seconds": round(self.seconds if self.seconds is not None else time.perf_counter() - self.started, 1),
            "tiles": [{"min": [round(float(value), 3) for value in (*tile.low, tile.bottom)],
                       "max": [round(float(value), 3) for value in (*tile.high, tile.top)], "done": tile.done}
                      for tile in tiles],
        }


@dataclass
class Window:
    """Cells of a feature map on the GPU, for the clicks on one object."""

    build: Build
    side: float
    #: The cells, ascending.
    index: np.ndarray
    feat: torch.Tensor
    coord: torch.Tensor
    points: int
    #: The box the window's points fill.
    low: np.ndarray
    high: np.ndarray
    #: Tiles in the window's square that weren't prepared yet, so their cells are left out.
    missing: frozenset[int] = frozenset()

    def info(self) -> dict:
        return {"side": round(self.side, 1), "cells": len(self.index), "points": self.points,
                "min": [round(float(value), 3) for value in self.low], "max": [round(float(value), 3) for value in self.high]}


class Service:
    def __init__(self, snap: Snap, max_cells: int = MAX_CELLS, model: dict | None = None):
        self.snap = snap
        #: The checkpoint's file name and SHA-256 (`checkpoint_identity`), reported with each mask.
        self.model = model
        self.device = torch.cuda.get_device_name() if torch.cuda.is_available() else "CPU"
        self.max_cells = max_cells
        #: The plot: its id and positions.
        self.cloud: tuple[str, np.ndarray] | None = None
        self.build: Build | None = None
        self.window: Window | None = None
        #: Guards the fields above; notified whenever a build changes.
        self.state = threading.Condition()
        #: One model run at a time on the GPU.
        self.gpu = threading.Lock()
        #: Clicks waiting for the GPU; the background work lets them go first.
        self.waiting = 0
        #: Tiles each click waits for; once they are done, the click goes before the next tile.
        self.needs: list[tuple[Build, list[int]]] = []
        threading.Thread(target=self.work, daemon=True, name="snap-map").start()

    @classmethod
    def load(cls, checkpoint: Path, max_cells: int = MAX_CELLS) -> Service:
        started = time.perf_counter()
        service = cls(Snap(checkpoint), max_cells, checkpoint_identity(checkpoint))
        print(f"SNAP loaded on {service.device} in {time.perf_counter() - started:.1f} s", flush=True)
        return service

    def warm_up(self) -> None:
        """Runs the model once on a made-up cloud. The first run picks GPU kernels and takes several
        seconds longer than later ones; done here, it doesn't slow down the first plot."""
        started = time.perf_counter()
        rng = np.random.default_rng(0)
        # A ground plane with trunks, 300k points over 30 x 30 m.
        ground = np.c_[rng.uniform(-15, 15, (200_000, 2)), rng.normal(0, 0.05, 200_000)]
        trunks = np.repeat(rng.uniform(-15, 15, (100, 2)), 1000, axis=0) + rng.normal(0, 0.2, (100_000, 2))
        cloud = np.r_[ground, np.c_[trunks, rng.uniform(0, 15, 100_000)]].astype(np.float32)
        feature_map = FeatureMap(cloud, "Outdoor", self.max_cells)
        with self.gpu:
            for number in range(len(feature_map.tiles)):
                self.snap.run_tile(feature_map, number)
            feat, coord = feature_map.load(np.arange(len(feature_map.cells.xyz)), self.snap.device)
            self.snap.decode(feat, coord, torch.zeros(1, dtype=torch.long, device=coord.device))
            del feat, coord
            torch.cuda.empty_cache()
        print(f"Warmed up in {time.perf_counter() - started:.1f} s", flush=True)

    def status(self) -> dict:
        return {"ready": True, "device": self.device, "model": "SNAP-C", "maxCells": self.max_cells}

    def put_cloud(self, cloud: str, body: bytes) -> None:
        """Takes a plot's positions in place of the previous plot."""
        if len(body) % 12:
            raise ValueError("Positions must be 3 float32 values per point.")
        xyz = np.frombuffer(body, dtype="<f4").reshape(-1, 3).copy()
        with self.state:
            if self.cloud and self.cloud[0] == cloud and np.array_equal(self.cloud[1], xyz):
                # Sent again, for example when the plot is opened again: keep what is prepared.
                return
            self.cloud = (cloud, xyz)
            self.build = None
            self.window = None
            self.state.notify_all()

    def positions(self, cloud: str) -> np.ndarray:
        if not self.cloud or self.cloud[0] != cloud:
            raise KeyError(cloud)
        return self.cloud[1]

    def ensure(self, cloud: str, domain: str, retry: bool) -> Build:
        """The build for the plot and scan type, started unless it runs. With `retry`, a failed one starts again."""
        build = self.build
        if build is None or build.cloud != cloud or build.domain != domain or (retry and build.error):
            build = self.build = Build(cloud, domain, time.perf_counter())
            self.window = None
            self.state.notify_all()
        return build

    def map(self, cloud: str, domain: str) -> dict:
        """Starts preparing the plot unless it is already, and answers the progress."""
        with self.state:
            self.positions(cloud)
            return self.ensure(cloud, domain, retry=False).status()

    def check(self, build: Build) -> None:
        if build is not self.build:
            raise Cancelled("Another plot or scan type was opened meanwhile.")
        if build.error:
            raise MapFailed(build.error)

    def work(self) -> None:
        """Prepares the current build, tile by tile, in the background."""
        while True:
            with self.state:
                self.state.wait_for(lambda: self.build is not None and self.build.pending())
                build, xyz = self.build, self.cloud[1]
                number = None if build.map is None else build.next_tile()
            if number is None:
                self.plan(build, xyz)
                continue
            with self.state:
                self.state.wait_for(lambda: self.waiting == 0 and not self.click_ready())
            with self.gpu:
                if build is not self.build:
                    continue
                try:
                    self.snap.run_tile(build.map, number)
                    error = None
                except (torch.OutOfMemoryError, torch.AcceleratorError):
                    torch.cuda.empty_cache()
                    error = GPU_FULL
                except Exception as failure:  # noqa: BLE001  (reported to the viewer)
                    traceback.print_exc()
                    error = f"SNAP failed to prepare the plot: {failure}"
            with self.state:
                if error:
                    build.error = error
                else:
                    build.map.tiles[number].done = True
                    if not build.pending():
                        build.seconds = time.perf_counter() - build.started
                        print(f"{build.cloud}: prepared in {build.seconds:.1f} s", flush=True)
                self.state.notify_all()

    def click_ready(self) -> bool:
        """A click has the tiles it waits for and is about to take the GPU."""
        return any(build.map and all(build.map.tiles[number].done for number in need) for build, need in self.needs)

    def plan(self, build: Build, xyz: np.ndarray) -> None:
        try:
            feature_map, error = FeatureMap(xyz, build.domain, self.max_cells), None
        except (ValueError, MemoryError) as failure:
            feature_map, error = None, str(failure)
        except Exception as failure:  # noqa: BLE001
            traceback.print_exc()
            feature_map, error = None, f"SNAP failed to prepare the plot: {failure}"
        with self.state:
            build.map, build.error = feature_map, error
            if feature_map:
                print(f"{build.cloud}: {build.domain} map of {len(feature_map.cells.xyz):,} cells in "
                      f"{len(feature_map.tiles)} tiles, {feature_map.bytes / 2**30:.1f} GB", flush=True)
            else:
                print(f"{build.cloud}: {error}", flush=True)
            self.state.notify_all()

    def segment(self, cloud: str, clicks: list[int], domain: str) -> tuple[np.ndarray, dict]:
        started = time.perf_counter()
        with self.state:
            xyz = self.positions(cloud)
            clicked = np.asarray(clicks, dtype=np.int64)
            if not len(clicked) or clicked.min() < 0 or clicked.max() >= len(xyz):
                raise ValueError("Clicks must be point indices of the plot.")
            # A click tries again after a failure, for example once other programs freed the GPU.
            build = self.ensure(cloud, domain, retry=True)
            self.state.wait_for(lambda: build.map is not None or build.error or build is not self.build)
            self.check(build)
            feature_map = build.map
            cells = feature_map.cells.inverse[clicked]
            tiles = feature_map.tiles
            window = self.window
            if window is not None and (window.build is not build or not np.all(np.isin(cells, window.index))
                                       or any(tiles[number].done for number in window.missing)):
                window = None
            if window is None:
                centre, index, side = feature_map.window(cells, MAX_SIDE)
                needed = [int(number) for number in np.unique(feature_map.tile_of[index])]
                # The window's tiles go next, nearest first; the click waits only for those it is in.
                build.urgent = tuple(sorted(
                    (number for number in needed if not tiles[number].done),
                    key=lambda number: float(np.linalg.norm((tiles[number].low + tiles[number].high) / 2 - centre))))
                near = [int(number) for number in np.unique(feature_map.tile_of[cells])]
                need = (build, near)
                self.needs.append(need)
                self.state.notify_all()
                try:
                    self.state.wait_for(lambda: all(tiles[number].done for number in near) or build.error
                                        or build is not self.build)
                finally:
                    self.needs.remove(need)
                self.check(build)
                missing = frozenset(number for number in needed if not tiles[number].done)
                if missing:
                    index = index[~np.isin(feature_map.tile_of[index], list(missing))]
            self.waiting += 1
        try:
            self.gpu.acquire()
        finally:
            with self.state:
                self.waiting -= 1
                self.state.notify_all()
        try:
            if window is None:
                self.window = None
                torch.cuda.empty_cache()
                window = self.window = self.open_window(build, index, side, xyz, missing)
                waited = time.perf_counter() - started
            else:
                waited = None
            decoded = time.perf_counter()
            position = torch.from_numpy(np.searchsorted(window.index, cells)).to(window.coord.device)
            probability, score = self.snap.decode(window.feat, window.coord, position)
            selected = np.zeros(len(feature_map.cells.xyz), dtype=bool)
            selected[window.index[(probability > 0.5).cpu().numpy()]] = True
            seconds = time.perf_counter() - decoded
        finally:
            self.gpu.release()
        points = np.flatnonzero(selected[feature_map.cells.inverse]).astype("<u4")
        info = {
            "score": round(score, 3), "points": len(points), "clicks": len(clicks), "window": window.info(),
            "waitSeconds": None if waited is None else round(waited, 2), "segmentSeconds": round(seconds, 3),
        }
        if self.model:
            info["model"] = self.model
        return points, info

    def open_window(self, build: Build, index: np.ndarray, side: float, xyz: np.ndarray,
                    missing: frozenset[int]) -> Window:
        feature_map = build.map
        feat, coord = feature_map.load(index, self.snap.device)
        inside = np.zeros(len(feature_map.cells.xyz), dtype=bool)
        inside[index] = True
        points = xyz[inside[feature_map.cells.inverse]]
        return Window(build, side, index, feat, coord, len(points), points.min(axis=0), points.max(axis=0), missing)


CLOUD = re.compile(r"^/clouds/([A-Za-z0-9_-]{1,64})(/segment|/map)?$")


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
                if match.group(2) == "/map":
                    return self.reply(HTTPStatus.OK, json.dumps(service.map(match.group(1), domain)).encode())
                points, info = service.segment(match.group(1), [int(click) for click in request["clicks"]], domain)
            except KeyError:
                return self.error(HTTPStatus.NOT_FOUND, "Unknown cloud.")
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                return self.error(HTTPStatus.BAD_REQUEST, str(error))
            except Cancelled as error:
                return self.error(HTTPStatus.CONFLICT, str(error))
            except MapFailed as error:
                return self.error(HTTPStatus.INSUFFICIENT_STORAGE, str(error))
            except (torch.OutOfMemoryError, torch.AcceleratorError):
                torch.cuda.empty_cache()
                return self.error(HTTPStatus.INSUFFICIENT_STORAGE, GPU_FULL)
            self.reply(HTTPStatus.OK, points.tobytes(), "application/octet-stream", {"X-Snap": json.dumps(info)})

    return Handler


def exit_with(parent: int) -> None:
    """Exits once process `parent` has ended, however it ended, even when it was killed."""
    if sys.platform == "win32":
        import ctypes

        kernel = ctypes.windll.kernel32
        synchronize, infinite = 0x00100000, 0xFFFFFFFF
        handle = kernel.OpenProcess(synchronize, False, parent)
        if handle:
            kernel.WaitForSingleObject(handle, infinite)
    else:
        while True:
            try:
                os.kill(parent, 0)
            except ProcessLookupError:
                break
            except PermissionError:
                pass
            time.sleep(2)
    # The output went to the server, so it may be gone too.
    try:
        print("The server stopped, so SNAP stops too.", flush=True)
    finally:
        os._exit(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--port", type=int, default=default_port())
    parser.add_argument("--checkpoint", type=Path, default=CHECKPOINT)
    parser.add_argument("--max-cells", type=int, default=MAX_CELLS, help="grid cells per tile; lower it on a smaller GPU")
    parser.add_argument("--parent", type=int, help="exit when this process (the server that started the service) ends")
    args = parser.parse_args()
    if args.parent:
        threading.Thread(target=exit_with, args=(args.parent,), daemon=True).start()
    if not args.checkpoint.exists():
        raise SystemExit(f"No checkpoint at {args.checkpoint}. See sam/README.md for the download.")
    service = Service.load(args.checkpoint, args.max_cells)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler(service))
    print(f"SNAP service is running at http://127.0.0.1:{args.port}", flush=True)
    # Requests and the first plot's tiles wait for it.
    threading.Thread(target=service.warm_up, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
