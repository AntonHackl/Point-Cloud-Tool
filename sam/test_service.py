"""Tests for the SNAP service without the model: `uv run python -m unittest` in sam/.

The service's background preparation runs against a stand-in for the model on the CPU.
"""

import hashlib
import tempfile
import threading
import time
import unittest
from pathlib import Path

import numpy as np
import torch

from service import GPU_FULL, Service, checkpoint_identity
from snap_runtime import FeatureMap, Frame, grid_cells, split_cores


def lattice(side: float, step: float) -> np.ndarray:
    """One point every `step` metres on a flat square of `side` metres, centred on the origin."""
    values = np.arange(-side / 2, side / 2, step) + step / 2
    x, y = np.meshgrid(values, values)
    return np.c_[x.ravel(), y.ravel(), np.zeros(x.size)].astype(np.float32)


class GridCellsTest(unittest.TestCase):
    def test_one_point_per_cell(self):
        xyz = lattice(10, 1.0)
        doubled = np.r_[xyz, xyz + np.float32([0.1, 0.1, 0])]
        cells = grid_cells(doubled, 1.0)
        self.assertEqual(len(cells.xyz), len(xyz))
        # Every point's cell holds a point within the same metre.
        np.testing.assert_array_equal(np.floor(cells.xyz[cells.inverse]), np.floor(doubled))


class SplitCoresTest(unittest.TestCase):
    def test_every_tile_fits_and_every_cell_has_one_core(self):
        xy = lattice(40, 0.5)[:, :2]
        cores, owner = split_cores(xy, 1000, 3.0)
        self.assertGreater(len(cores), 4)
        inside = np.array([np.all((xy >= low) & (xy < high), axis=1) for low, high in cores])
        np.testing.assert_array_equal(inside.sum(axis=0), 1)
        np.testing.assert_array_equal(np.argmax(inside, axis=0), owner)
        for low, high in cores:
            self.assertLessEqual(np.count_nonzero(np.all((xy >= low - 3) & (xy < high + 3), axis=1)), 1000)

    def test_one_core_when_it_fits(self):
        cores, owner = split_cores(lattice(10, 1.0)[:, :2], 1000, 3.0)
        self.assertEqual(len(cores), 1)
        np.testing.assert_array_equal(owner, 0)

    def test_refuses_a_cloud_too_dense_for_the_margin(self):
        with self.assertRaisesRegex(ValueError, "too dense"):
            split_cores(lattice(20, 0.1)[:, :2], 1000, 3.0)


class FrameTest(unittest.TestCase):
    def test_outdoor_puts_the_ground_below_a_virtual_sensor_at_the_centre(self):
        xyz = np.array([[10, 20, 100], [12, 22, 105]], dtype=np.float32)
        out = Frame.of(xyz, "Outdoor").apply(xyz)
        np.testing.assert_allclose(out[:, :2], [[-1, -1], [1, 1]])
        self.assertAlmostEqual(float(out[:, 2].min()), -1.73 - 0.1, delta=0.01)  # 2nd percentile, a little above the lowest

    def test_indoor_puts_the_floor_at_zero(self):
        xyz = np.array([[10, 20, 100], [12, 22, 103]], dtype=np.float32)
        np.testing.assert_allclose(Frame.of(xyz, "Indoor").apply(xyz), [[-1, -1, 0], [1, 1, 3]])

    def test_one_frame_for_all_parts(self):
        xyz = lattice(40, 0.5)
        frame = Frame.of(xyz, "Outdoor")
        part = xyz[:10]
        np.testing.assert_allclose(frame.apply(part), frame.apply(xyz)[:10])


class WindowTest(unittest.TestCase):
    def setUp(self):
        self.map = FeatureMap(lattice(40, 0.5), "Outdoor", 1000)

    def test_holds_the_clicks_within_the_budget(self):
        clicked = np.array([0, 5])
        _, index, side = self.map.window(clicked, 100.0)
        self.assertLessEqual(len(index), 1001)
        self.assertTrue(np.all(np.isin(clicked, index)))
        self.assertLess(side, 40)

    def test_takes_everything_that_fits(self):
        _, index, side = FeatureMap(lattice(10, 0.5), "Outdoor", 1000).window(np.array([0]), 100.0)
        self.assertEqual((len(index), side), (400, 100.0))

    def test_refuses_clicks_too_far_apart(self):
        xy = self.map.cells.xyz[:, :2]
        corners = np.array([np.argmin(xy.sum(axis=1)), np.argmax(xy.sum(axis=1))])
        with self.assertRaisesRegex(ValueError, "too far apart"):
            self.map.window(corners, 100.0)


class FakeSnap:
    """Stands in for the model: a cell's features are its position, and an object is everything
    within a metre of the first click."""

    device = "cpu"

    def __init__(self):
        self.tiles: list[int] = []
        self.fail = False
        self.go = threading.Event()
        self.go.set()
        #: Tiles that may run; None for all. Others wait until allow_all().
        self.allowed: set[int] | None = None
        self.changed = threading.Condition()

    def allow_all(self):
        with self.changed:
            self.allowed = None
            self.changed.notify_all()

    def run_tile(self, feature_map, number):
        self.go.wait(5)
        with self.changed:
            self.changed.wait_for(lambda: self.allowed is None or number in self.allowed, 5)
        if self.fail:
            raise torch.OutOfMemoryError("out of memory")
        index, core = feature_map.tile_cells(number)
        feat = torch.zeros((len(index), 128))
        feat[:, :3] = torch.from_numpy(feature_map.cells.xyz[index])
        feature_map.features[torch.from_numpy(index[core])] = feat[torch.from_numpy(core)]
        self.tiles.append(number)

    def decode(self, feat, coord, clicks):
        distance = torch.linalg.norm(feat[:, :2] - feat[clicks[0], :2], dim=1)
        return (distance < 1).float(), 0.9


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.snap = FakeSnap()
        self.service = Service(self.snap, max_cells=1000)
        self.xyz = lattice(40, 0.5)
        self.service.put_cloud("plot", self.xyz.tobytes())

    def wait(self, state: str) -> dict:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            status = self.service.map("plot", "Outdoor")
            if status["state"] == state:
                return status
            time.sleep(0.01)
        self.fail(f"never {state}: {status}")

    def test_prepares_the_whole_plot_in_the_background(self):
        status = self.wait("ready")
        self.assertEqual(status["done"], status["total"])
        self.assertGreater(status["total"], 4)
        self.assertEqual(sorted(self.snap.tiles), list(range(status["total"])))

    def test_segments_from_the_map(self):
        self.wait("ready")
        click = int(np.argmin(np.linalg.norm(self.xyz[:, :2] - [5, 5], axis=1)))
        points, info = self.service.segment("plot", [click], "Outdoor")
        expected = np.flatnonzero(np.linalg.norm(self.xyz[:, :2] - self.xyz[click, :2], axis=1) < 1)
        np.testing.assert_array_equal(points, expected)
        self.assertIsNotNone(info["waitSeconds"])
        # A second click on the object reuses the window.
        _, info = self.service.segment("plot", [click, click + 1], "Outdoor")
        self.assertIsNone(info["waitSeconds"])
        self.assertNotIn("model", info)

    def test_reports_the_checkpoint_with_each_mask(self):
        self.service.model = {"file": "SNAP_C.pth", "sha256": "ab" * 32}
        self.wait("ready")
        _, info = self.service.segment("plot", [0], "Outdoor")
        self.assertEqual(info["model"], self.service.model)

    def test_a_click_goes_first_and_waits_only_for_its_tiles(self):
        self.snap.go.clear()  # hold the background work
        self.service.map("plot", "Outdoor")
        corner = int(np.argmax(self.xyz[:, :2].sum(axis=1)))
        result = []
        thread = threading.Thread(target=lambda: result.append(self.service.segment("plot", [corner], "Outdoor")))
        thread.start()
        time.sleep(0.2)
        self.snap.go.set()
        thread.join(10)
        points, _ = result[0]
        self.assertIn(corner, points)
        feature_map = self.service.build.map
        # The corner's tile, late in the plan, ran first, or second when one was already running.
        tile = int(feature_map.tile_of[feature_map.cells.inverse[corner]])
        self.assertGreater(tile, 1)
        self.assertLessEqual(self.snap.tiles.index(tile), 1)

    def test_a_click_uses_what_is_ready_and_takes_the_rest_later(self):
        click = int(np.argmin(np.linalg.norm(self.xyz[:, :2] - [5, 5], axis=1)))
        plan = FeatureMap(self.xyz, "Outdoor", 1000)
        near = [int(plan.tile_of[plan.cells.inverse[click]])]
        # Only the first tile in the plan and the click's may run.
        self.snap.allowed = {0, *near}
        self.service.map("plot", "Outdoor")
        _, info = self.service.segment("plot", [click], "Outdoor")
        first = self.service.window
        self.assertTrue(first.missing)
        self.assertTrue(set(near).isdisjoint(first.missing))
        # Once the rest is done, the next click takes the whole window again.
        self.snap.allow_all()
        self.wait("ready")
        _, info = self.service.segment("plot", [click, click + 1], "Outdoor")
        self.assertIsNotNone(info["waitSeconds"])
        self.assertFalse(self.service.window.missing)
        self.assertGreater(len(self.service.window.index), len(first.index))

    def test_reports_a_failure_and_a_click_tries_again(self):
        self.snap.fail = True
        status = self.wait("failed")
        self.assertEqual(status["error"], GPU_FULL)
        # Asking for progress doesn't start it again; a click does.
        self.assertEqual(self.service.map("plot", "Outdoor")["state"], "failed")
        self.snap.fail = False
        points, _ = self.service.segment("plot", [0], "Outdoor")
        self.assertIn(0, points)

    def test_another_plot_takes_its_place(self):
        self.wait("ready")
        self.service.put_cloud("other", lattice(10, 0.5).tobytes())
        with self.assertRaises(KeyError):
            self.service.segment("plot", [0], "Outdoor")
        self.assertEqual(self.service.map("other", "Outdoor")["domain"], "Outdoor")

    def test_keeps_the_map_when_the_same_plot_is_sent_again(self):
        self.wait("ready")
        build = self.service.build
        self.service.put_cloud("plot", self.xyz.tobytes())
        self.assertIs(self.service.build, build)


if __name__ == "__main__":
    unittest.main()


class CheckpointIdentityTest(unittest.TestCase):
    def test_hashes_once_and_again_after_a_change(self):
        with tempfile.TemporaryDirectory() as directory:
            checkpoint = Path(directory) / "model.pth"
            checkpoint.write_bytes(b"weights")
            identity = checkpoint_identity(checkpoint)
            self.assertEqual(identity, {"file": "model.pth", "sha256": hashlib.sha256(b"weights").hexdigest()})
            self.assertTrue((Path(directory) / "model.pth.sha256.json").exists())
            self.assertEqual(checkpoint_identity(checkpoint), identity)
            checkpoint.write_bytes(b"other weights")
            self.assertEqual(checkpoint_identity(checkpoint)["sha256"], hashlib.sha256(b"other weights").hexdigest())
