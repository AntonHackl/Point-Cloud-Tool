"""Tests for the parts of the SNAP service that don't need the model: `uv run python -m unittest` in sam/."""

import unittest

import numpy as np

from service import tile_side, to_model_frame


class TileSideTest(unittest.TestCase):
    def setUp(self):
        # One point per 1 m cell on a 20 x 20 m grid, centred on the origin.
        x, y = np.meshgrid(np.arange(-10, 10) + 0.5, np.arange(-10, 10) + 0.5)
        self.xyz = np.c_[x.ravel(), y.ravel(), np.zeros(x.size)].astype(np.float32)

    def test_whole_cloud_when_it_fits(self):
        self.assertEqual(tile_side(self.xyz, np.zeros(2), 1.0, 1000, 50.0), 50.0)

    def test_shrinks_to_the_cell_budget(self):
        side = tile_side(self.xyz, np.zeros(2), 1.0, 36, 50.0)
        inside = np.all(np.abs(self.xyz[:, :2]) < side / 2, axis=1)
        self.assertEqual(inside.sum(), 36)  # the 6 x 6 cells around the centre

    def test_counts_cells_not_points(self):
        # A second point in each cell, a little farther out.
        doubled = np.r_[self.xyz, self.xyz + np.sign(self.xyz) * np.float32([0.01, 0.01, 0])]
        self.assertEqual(tile_side(doubled, np.zeros(2), 1.0, 36, 50.0), tile_side(self.xyz, np.zeros(2), 1.0, 36, 50.0))


class FrameTest(unittest.TestCase):
    def test_outdoor_puts_the_ground_below_a_virtual_sensor(self):
        xyz = np.array([[10, 20, 100], [12, 22, 105]], dtype=np.float32)
        out = to_model_frame(xyz, np.array([11.0, 21.0]), "Outdoor")
        np.testing.assert_allclose(out[:, :2], [[-1, -1], [1, 1]])
        self.assertAlmostEqual(float(out[:, 2].min()), -1.73 - 0.1, delta=0.01)  # 2nd percentile, slightly above the lowest point

    def test_other_domains_only_move_to_the_centre(self):
        xyz = np.array([[10, 20, 100]], dtype=np.float32)
        np.testing.assert_allclose(to_model_frame(xyz, np.array([10.0, 20.0]), "Indoor"), [[0, 0, 100]])


if __name__ == "__main__":
    unittest.main()
