# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "scipy", "pandas", "py7zr", "laspy[lazrs]"]
# ///
"""Builds the tutorial plot: a strip where a street meets a wood, assembled from real scans, with
mistakes planted on purpose for the tutorial's checklist (see docs/tutorial-plan.md).

    uv run tutorial/build_scene.py --wytham wytham_vox0.1.laz --semantic3d DIR --out samples

writes samples/manifest.json, samples/tutorial/tutorial.laz and samples/tutorial/tutorial.tutorial.json,
which the server sends with the plot.
tutorial/README.md says where to download the sources.

Every part of the scene, such as a tree or the half of a car labelled wrong, is one continuous
range of point indices, and the .tutorial.json lists the ranges with the checks for each mistake.
"""
from __future__ import annotations

import argparse
import json
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path

import laspy
import numpy as np
import pandas as pd
import py7zr
from scipy import ndimage
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

GRID = 0.1  # The common grid, in m: Wytham Woods comes voxelized at 10 cm, Bildstein is thinned to it.
STREET_Z = 0.0
CURB = 0.12  # The wood's ground lies this much above the street.
SCENE_X = (-18.0, 18.0)
STREET_Y = (-5.0, 0.0)
WOOD_Y = (0.0, 24.0)

CLASSES = {1: "ground", 2: "low vegetation", 3: "tree", 4: "car", 5: "pole", 6: "noise"}
GROUND, LOW_VEGETATION, TREE, CAR, POLE, NOISE = 1, 2, 3, 4, 5, 6

# Wytham Woods tree IDs. The touching pair keeps its place relative to the ground around it; the
# other trees are moved in from elsewhere in the plot. Positions are of the stem base, in scene m.
PAIR = (694, 766)
PAIR_BASE = (-9.0, 10.0)  # Where tree 694's base goes; 766 stands 8.4 m east of it.
TREE_C = (116, (9.0, 6.5), 0.0)  # Its stem is labelled ground.
TREE_D = (430, (9.5, 16.0), 0.0)  # Part of its crown is given to tree C.
TREE_E = (194, (16.0, 1.5), 0.0)  # The small tree that gets bush 2's points.
LOW_VEGETATION_TOP = 2.5  # Higher points of the forest floor, such as hanging branches, are left out.

# Semantic3D Bildstein station 1, in its own coordinates (the scanner at the origin).
STREET_TURN = 20.0  # Degrees that turn the village street to run along x.
STREET_BAND = ((-28.0, 8.0), (2.5, 7.5))  # The asphalt to use, in the turned frame.
POLE_BOX = ((9.85, 10.85), (-6.6, -5.95))
BUSHES = [(-9.1, 12.5), (-5.4, 10.4)]
GHOST = (4.2, 1.9)  # A person who walked through the scan: the noise floating above the scene.
# Another one, labelled noise already: the class has to exist in the plot for its key to work.
GHOST_LABELLED = (2.5, 2.6)

# Where the Bildstein objects go, in scene m, with their turn in degrees.
CAR_A = (-8.0, -3.6)  # Half of it is labelled low vegetation: the Segment step.
CAR_B = (6.5, -3.6)  # Split into two instances: the Merge step.
POLE_AT = (1.5, 0.5)
BUSH_AT = [(-15.5, 1.4), (13.5, 1.3)]
NOISE_AT = (-1.0, -2.0, 6.0)
LABELLED_NOISE_AT = (-14.0, 20.0, 7.0)


@dataclass
class Part:
    name: str
    xyz: np.ndarray
    cls: int  # The right class.
    inst: str | None  # The right instance, by key; None for unassigned.
    shown_cls: int | None = None  # The planted mistake, if any.
    shown_inst: str | None = "same"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--wytham", type=Path, required=True, help="wytham_vox0.1.laz")
    parser.add_argument("--semantic3d", type=Path, required=True,
                        help="folder with bildstein_station1_xyz_intensity_rgb.7z and sem8_labels_training.7z")
    parser.add_argument("--out", type=Path, required=True, help="the samples folder to write")
    parser.add_argument("--cache", type=Path, help="keeps the unpacked Bildstein scan here between runs")
    args = parser.parse_args()

    rng = np.random.default_rng(7)
    wood = Wytham(args.wytham)
    street = Bildstein(args.semantic3d, args.cache)

    parts = street.ground() + wood.ground()
    trees = wood.trees(parts)
    parts += trees
    parts += street.objects(parts)
    report(parts)
    write(parts, args.out, rng)


class Wytham:
    def __init__(self, path: Path):
        las = laspy.read(path)
        self.xyz = np.c_[las.x, las.y, las.z]
        names = set(las.point_format.dimension_names)
        self.tree = np.asarray(las.treeID if "treeID" in names else las.instance_id)
        self.cls = np.asarray(las.classification)
        base = self.base(PAIR[0])
        self.shift = np.array(PAIR_BASE) - base[:2]

    def base(self, tree: int) -> np.ndarray:
        p = self.xyz[self.tree == tree]
        low = p[p[:, 2] < p[:, 2].min() + 0.5]
        return np.r_[low[:, :2].mean(0), p[:, 2].min()]

    def ground(self) -> list[Part]:
        """The forest floor around the touching pair, levelled to the street, split into ground
        and low vegetation by height."""
        xy = self.xyz[:, :2] + self.shift
        inside = (xy[:, 0] >= SCENE_X[0]) & (xy[:, 0] < SCENE_X[1]) & (xy[:, 1] >= WOOD_Y[0]) & (xy[:, 1] < WOOD_Y[1])
        floor = inside & (self.cls == 2)
        p = np.c_[xy[floor], self.xyz[floor, 2]]
        height = height_above_ground(p)
        low = height < 0.25
        keep = height < LOW_VEGETATION_TOP
        p, low = p[keep], low[keep]
        p[:, 2] -= fit_plane(p[low])(p[:, :2])
        p[:, 2] += STREET_Z + CURB
        self.floor = Surface(p[low])
        return [Part("wood ground", p[low], GROUND, None), Part("low vegetation", p[~low], LOW_VEGETATION, None)]

    def tree_points(self, tree: int, at: tuple[float, float] | None, turn: float) -> np.ndarray:
        p = self.xyz[self.tree == tree].copy()
        base = self.base(tree)
        if at is None:  # The pair stays where the ground came from.
            p[:, :2] += self.shift
            target = base[:2] + self.shift
        else:
            p[:, :2] = rotate(p[:, :2] - base[:2], turn) + at
            target = np.array(at)
        p[:, 2] += self.floor.height(target[None])[0] - base[2] - 0.05
        return p

    def trees(self, parts: list[Part]) -> list[Part]:
        a = self.tree_points(PAIR[0], None, 0)
        b = self.tree_points(PAIR[1], None, 0)
        c = self.tree_points(TREE_C[0], TREE_C[1], TREE_C[2])
        d = self.tree_points(TREE_D[0], TREE_D[1], TREE_D[2])
        e = self.tree_points(TREE_E[0], TREE_E[1], TREE_E[2])

        # Tree C's stem, up to 2.5 m, is labelled ground.
        base_c = c[:, 2].min()
        stem = (c[:, 2] < base_c + 2.5) & (np.hypot(*(c[:, :2] - TREE_C[1]).T) < 0.8)
        # The branches of tree D that come closest to tree C are given to tree C.
        gap = cKDTree(c).query(d)[0]
        part = gap < gap.min() + 1.5
        return [
            Part("tree A", a, TREE, "A"),
            Part("tree B", b, TREE, "B", shown_inst="A"),
            Part("tree C stem", c[stem], TREE, "C", shown_cls=GROUND, shown_inst=None),
            Part("tree C", c[~stem], TREE, "C"),
            Part("tree D crown part", d[part], TREE, "D", shown_inst="C"),
            Part("tree D", d[~part], TREE, "D"),
            Part("tree E", e, TREE, "E"),
        ]


class Bildstein:
    def __init__(self, folder: Path, cache: Path | None):
        cached = cache / "bildstein1.npz" if cache else None
        if cached and cached.exists():
            data = np.load(cached)
            self.xyz, self.labels = data["xyz"], data["labels"]
        else:
            self.xyz, self.labels = read_semantic3d(folder, "bildstein_station1")
            if cached:
                cached.parent.mkdir(parents=True, exist_ok=True)
                np.savez(cached, xyz=self.xyz, labels=self.labels)

    def ground(self) -> list[Part]:
        """The village street, turned to run along x and levelled; gaps in the asphalt, such as
        the shadows of cars, are filled with asphalt from further along the street."""
        xy = rotate(self.xyz[:, :2], STREET_TURN)
        (x0, x1), (y0, y1) = STREET_BAND
        band = (xy[:, 0] >= x0) & (xy[:, 0] < x1) & (xy[:, 1] >= y0) & (xy[:, 1] < y1) & (self.labels == 1)
        p = np.c_[xy[band], self.xyz[band, 2]]
        p[:, 2] -= fit_plane(p)(p[:, :2])
        p = p[np.abs(p[:, 2]) < 0.1]
        p = fill_gaps(thin(p))
        p[:, 0] += SCENE_X[0] - x0
        p[:, 1] += STREET_Y[0] - y0
        p[:, 2] += STREET_Z
        self.road = Surface(p)
        return [Part("street", p, GROUND, None)]

    def components(self, label: int, radius: float) -> list[np.ndarray]:
        """Indices of the connected clusters of a class, largest first."""
        index = np.flatnonzero(self.labels == label)
        index = index[thin_index(self.xyz[index], 0.05)]
        p = self.xyz[index]
        pairs = cKDTree(p).query_pairs(radius, output_type="ndarray")
        _, comp = connected_components(coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), shape=(len(p),) * 2))
        sizes = np.bincount(comp)
        return [index[comp == c] for c in np.argsort(-sizes)]

    def local_ground(self, centre: np.ndarray, radius: float, labels: tuple[int, ...]):
        near = (np.hypot(*(self.xyz[:, :2] - centre).T) < radius) & np.isin(self.labels, labels)
        return fit_plane(self.xyz[near])

    def car(self, cluster: np.ndarray) -> np.ndarray:
        """All points of a car, in its own frame: x along it, y towards the scanner (the side the
        scan saw), z above the ground."""
        q = self.xyz[cluster]
        centre = q[:, :2].mean(0)
        _, _, axes = np.linalg.svd(q[:, :2] - centre, full_matrices=False)
        if axes[1] @ -centre < 0:  # Turn the seen side towards +y, keeping the frame right-handed.
            axes = -axes
        local = (self.xyz[:, :2] - centre) @ axes.T
        own = (q[:, :2] - centre) @ axes.T
        lo, hi = own.min(0) - 0.15, own.max(0) + 0.15
        box = np.all((local > lo) & (local < hi), axis=1) & np.isin(self.labels, (0, 8))
        plane = self.local_ground(centre, 4.0, (1,))
        height = self.xyz[box, 2] - plane(self.xyz[box, :2])
        keep = (height > 0.06) & (height < 2.2)
        local = local[box][keep]
        return np.c_[local - (lo + hi) / 2, height[keep]]

    def pole(self) -> np.ndarray:
        (x0, x1), (y0, y1) = POLE_BOX
        p, labels = self.xyz, self.labels
        box = (p[:, 0] > x0) & (p[:, 0] < x1) & (p[:, 1] > y0) & (p[:, 1] < y1) & np.isin(labels, (0, 6))
        centre = np.array([(x0 + x1) / 2, (y0 + y1) / 2])
        height = p[box, 2] - self.local_ground(centre, 2.0, (2,))(p[box, :2])
        q = np.c_[p[box, :2] - centre, height]
        railing = (p[box, 0] > 10.5) & (height < 1.2)
        return q[(height > 0.05) & ~railing]

    def near_cluster(self, label: int, radius: float, at: tuple[float, float]) -> np.ndarray:
        for cluster in self.components(label, radius)[:10]:
            if np.hypot(*(self.xyz[cluster, :2].mean(0) - at)) < 1.0:
                p = self.xyz[self.labels == label]
                q = self.xyz[cluster]
                near = cKDTree(q).query(p, distance_upper_bound=0.1)[0] < 0.1
                p = p[near]
                return np.c_[p[:, :2] - p[:, :2].mean(0), p[:, 2] - p[:, 2].min()]
        raise SystemExit(f"No class {label} cluster at {at}")

    def objects(self, parts: list[Part]) -> list[Part]:
        cars = [self.car(c) for c in self.components(8, 0.3)[:2]]
        place = lambda p, at, turn=0.0: np.c_[rotate(p[:, :2], turn) + at[:2], p[:, 2] + self.road.height(np.array([at[:2]]))[0]]
        car_a = thin(place(cars[1], CAR_A))
        car_b = thin(place(cars[0], CAR_B))
        half_a = car_a[:, 0] < CAR_A[0]
        half_b = car_b[:, 0] < CAR_B[0]

        wood = next(p for p in parts if p.name == "wood ground")
        on_wood = lambda p, at: np.c_[p[:, :2] + at, p[:, 2] + Surface(wood.xyz).height(np.array([at]))[0] - 0.05]
        pole = on_wood(self.pole(), POLE_AT)
        bushes = [on_wood(self.near_cluster(4, 0.2, at), to) for at, to in zip(BUSHES, BUSH_AT)]
        ghost = self.near_cluster(7, 0.3, GHOST)
        ghost = np.c_[ghost[:, :2] + NOISE_AT[:2], ghost[:, 2] + STREET_Z + NOISE_AT[2]]
        other = self.near_cluster(7, 0.3, GHOST_LABELLED)
        other = np.c_[other[:, :2] + LABELLED_NOISE_AT[:2], other[:, 2] + STREET_Z + LABELLED_NOISE_AT[2]]
        pole, ghost, other = thin(pole), thin(ghost), thin(other)
        bushes = [thin(b) for b in bushes]
        return [
            Part("bush 1", bushes[0], LOW_VEGETATION, "H1"),
            Part("bush 2", bushes[1], LOW_VEGETATION, "H2", shown_inst="E"),
            Part("car A half", car_a[half_a], CAR, "CA", shown_cls=LOW_VEGETATION),
            Part("car A", car_a[~half_a], CAR, "CA"),
            Part("car B front", car_b[~half_b], CAR, "CB"),
            Part("car B back", car_b[half_b], CAR, "CB", shown_inst="CB2"),
            Part("pole", pole, POLE, "P"),
            Part("noise", ghost, NOISE, None, shown_cls=TREE),
            Part("labelled noise", other, NOISE, None),
        ]


def read_semantic3d(folder: Path, station: str) -> tuple[np.ndarray, np.ndarray]:
    """Reads a Semantic3D scan and its sem8 labels, thinned to 2 cm."""
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        with py7zr.SevenZipFile(folder / f"{station}_xyz_intensity_rgb.7z") as z:
            z.extract(path=work, targets=[n for n in z.getnames() if n.endswith(".txt")])
        with py7zr.SevenZipFile(folder / "sem8_labels_training.7z") as z:
            z.extract(path=work, targets=[n for n in z.getnames() if station in n])
        txt = next(work.rglob("*.txt"))
        cols = pd.read_csv(txt, sep=" ", header=None, usecols=[0, 1, 2], dtype=np.float64, engine="c").to_numpy()
        labels = pd.read_csv(next(work.rglob(f"{station}*.labels")), header=None, dtype=np.uint8).to_numpy()[:, 0]
    keep = thin_index(cols, 0.02)
    return cols[keep], labels[keep]


def rotate(xy: np.ndarray, degrees: float) -> np.ndarray:
    t = np.radians(degrees)
    c, s = np.cos(t), np.sin(t)
    return xy @ np.array([[c, s], [-s, c]])


def thin_index(xyz: np.ndarray, grid: float) -> np.ndarray:
    """One point per grid cell, in the original order."""
    _, first = np.unique(np.floor(xyz / grid).astype(np.int64), axis=0, return_index=True)
    return np.sort(first)


def thin(xyz: np.ndarray, grid: float = GRID) -> np.ndarray:
    return xyz[thin_index(xyz, grid)]


def fit_plane(p: np.ndarray):
    """z = a x + b y + c, least squares; returns the function of xy."""
    a = np.c_[p[:, :2], np.ones(len(p))]
    coef, *_ = np.linalg.lstsq(a, p[:, 2], rcond=None)
    return lambda xy: xy @ coef[:2] + coef[2]


class Surface:
    """The ground's height from its points: the median in 1 m cells, filled from the nearest."""

    def __init__(self, p: np.ndarray, cell: float = 1.0):
        self.lo, self.cell = p[:, :2].min(0), cell
        ij = np.floor((p[:, :2] - self.lo) / cell).astype(int)
        shape = ij.max(0) + 1
        frame = pd.DataFrame({"i": ij[:, 0], "j": ij[:, 1], "z": p[:, 2]}).groupby(["i", "j"])["z"].median()
        grid = np.full(shape, np.nan)
        grid[frame.index.get_level_values(0), frame.index.get_level_values(1)] = frame.to_numpy()
        _, nearest = ndimage.distance_transform_edt(np.isnan(grid), return_indices=True)
        self.grid = grid[tuple(nearest)]

    def height(self, xy: np.ndarray) -> np.ndarray:
        ij = np.floor((xy - self.lo) / self.cell).astype(int)
        ij = np.clip(ij, 0, np.array(self.grid.shape) - 1)
        return self.grid[ij[:, 0], ij[:, 1]]


def height_above_ground(p: np.ndarray, cell: float = 0.5) -> np.ndarray:
    """Height over the lowest points nearby: the minimum per cell, smoothed by a 3 × 3 median."""
    lo = p[:, :2].min(0)
    ij = np.floor((p[:, :2] - lo) / cell).astype(int)
    grid = np.full(ij.max(0) + 1, np.inf)
    np.minimum.at(grid, (ij[:, 0], ij[:, 1]), p[:, 2])
    empty = np.isinf(grid)
    _, nearest = ndimage.distance_transform_edt(empty, return_indices=True)
    grid = ndimage.median_filter(grid[tuple(nearest)], size=3)
    return p[:, 2] - grid[ij[:, 0], ij[:, 1]]


def fill_gaps(p: np.ndarray) -> np.ndarray:
    """Fills empty grid cells of a strip of ground with the points of cells further along x."""
    ij = np.floor(p[:, :2] / GRID).astype(int)
    lo = ij.min(0)
    ij -= lo
    shape = ij.max(0) + 1
    which = np.full(shape, -1)
    which[ij[:, 0], ij[:, 1]] = np.arange(len(p))
    filled = [p]
    empty = which < 0
    along = [sign * 13 * k for k in range(1, shape[0] // 13 + 1) for sign in (1, -1)]
    for dy in (0, 1, -1, 2, -2, 3, -3, 5, -5, 8, -8):
        for dx in along:
            source = np.full(shape, -1)
            src = (slice(max(dx, 0), shape[0] + min(dx, 0)), slice(max(dy, 0), shape[1] + min(dy, 0)))
            dst = (slice(max(-dx, 0), shape[0] + min(-dx, 0)), slice(max(-dy, 0), shape[1] + min(-dy, 0)))
            source[dst] = which[src]
            use = empty & (source >= 0)
            if not use.any():
                continue
            i, j = np.nonzero(use)
            q = p[source[i, j]].copy()
            q[:, :2] -= np.array([dx, dy]) * GRID
            filled.append(q)
            empty &= ~use
    print(f"street: {len(p):,} points, {sum(map(len, filled[1:])):,} filled in, {empty.sum():,} cells left empty")
    return np.concatenate(filled)


def report(parts: list[Part]) -> None:
    for p in parts:
        print(f"  {p.name:20s} {len(p.xyz):8,d} points")
    trees = [p for p in parts if p.cls == TREE]
    keys = sorted({p.inst for p in trees})
    pts = {k: np.concatenate([p.xyz for p in trees if p.inst == k]) for k in keys}
    print("closest points between trees (m):")
    for i, a in enumerate(keys):
        for b in keys[i + 1:]:
            d = cKDTree(pts[b]).query(pts[a][::3])[0].min()
            print(f"  {a}-{b}: {d:.2f}")


def tutorial_checks(parts: list[Part]) -> dict:
    # A small absolute budget allows imprecise edges without hiding damage in a large ground range.
    def confine_class(label):
        return {"confine": {"class": label},
                "to": [p.name for p in parts if label in (p.cls, p.shown_cls)], "atMost": 20}

    def confine_instance(anchor, *allowed):
        return {"confine": {"instanceOf": anchor}, "to": [anchor, *allowed], "atMost": 20}

    return {
        "segment-car": [{"part": "car A half", "class": CAR, "atLeast": 0.9}, confine_class(CAR)],
        # A careful lasso can miss the base of the stem where it meets the forest floor.
        "stem": [{"part": "tree C stem", "class": TREE, "atLeast": 0.7}, confine_class(TREE)],
        "split-trees": [
            {"part": "tree A", "oneInstance": 0.85}, {"part": "tree B", "oneInstance": 0.85},
            {"differentInstances": ["tree A", "tree B"]},
            confine_instance("tree A", "tree B"), confine_instance("tree B", "tree A"),
        ],
        "crown-part": [{"sameInstance": ["tree D crown part", "tree D"], "atLeast": 0.9},
                       confine_instance("tree D", "tree D crown part")],
        "merge": [{"sameInstance": ["car B back", "car B front"], "atLeast": 0.9},
                  confine_instance("car B front", "car B back")],
        "noise": [{"part": "noise", "class": NOISE, "atLeast": 0.9}, confine_class(NOISE)],
        "review": [{"part": "bush 2", "oneInstance": 0.9}, {"differentInstances": ["bush 2", "tree E"]},
                   confine_instance("bush 2")],
    }


def write(parts: list[Part], out: Path, rng: np.random.Generator) -> None:
    keys = []
    for p in parts:
        for k in (p.inst, p.shown_inst):
            if k not in (None, "same") and k not in keys:
                keys.append(k)
    # Instance IDs are shuffled, so neighbouring trees don't get neighbouring colors by accident.
    ids = dict(zip(keys, rng.permutation(len(keys)) + 1))
    xyz = np.concatenate([p.xyz for p in parts])
    cls = np.concatenate([np.full(len(p.xyz), p.shown_cls or p.cls) for p in parts]).astype(np.uint8)
    inst = np.concatenate([
        np.full(len(p.xyz), ids.get(p.inst if p.shown_inst == "same" else p.shown_inst, 0)) for p in parts
    ]).astype(np.uint32)

    folder = out / "tutorial"
    folder.mkdir(parents=True, exist_ok=True)
    header = laspy.LasHeader(version="1.4", point_format=6)
    header.offsets = np.floor(xyz.min(axis=0))
    header.scales = np.array([0.001, 0.001, 0.001])
    header.add_extra_dim(laspy.ExtraBytesParams(
        name="instance_id", type=np.uint32, description="object ID, 0 = none", no_data=[0]))
    las = laspy.LasData(header)
    las.x, las.y, las.z = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    las.classification = cls
    las.return_number = np.ones(len(xyz), np.uint8)
    las.number_of_returns = np.ones(len(xyz), np.uint8)
    las.instance_id = inst
    las.write(folder / "tutorial.laz")

    ranges, start = {}, 0
    for p in parts:
        ranges[p.name] = [start, start + len(p.xyz)]
        start += len(p.xyz)
    tutorial = {"version": 1, "points": int(len(xyz)), "fields": {"class": "classification", "instance": "instance_id"},
                "parts": ranges, "checks": tutorial_checks(parts)}
    text = re.sub(r"\[\s+(\d+),\s+(\d+)\s+\]", r"[\1, \2]", json.dumps(tutorial, indent=2))
    (folder / "tutorial.tutorial.json").write_text(text + "\n")
    manifest = {"tutorial": {
        "name": "Tutorial",
        "domain": "a street meets a wood: TLS scans of Wytham Woods and Bildstein, 10 cm grid",
        "licence": "CC BY-NC-SA 3.0",
        "credits": "Wytham Woods: Calders, Origo, Burt et al., doi:10.25625/QUTUWU, CC BY 4.0. "
                   "Semantic3D: Hackel, Savinov, Ladicky et al., semantic3d.net, CC BY-NC-SA 3.0. "
                   "Assembled and relabelled for the tutorial.",
        "classification": {str(k): v for k, v in CLASSES.items()},
        "unassigned": {"instance_id": 0},
    }}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"wrote {folder / 'tutorial.laz'}: {len(xyz):,} points, {len(keys)} instances")


if __name__ == "__main__":
    main()
