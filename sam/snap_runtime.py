"""Runs SNAP (vendor/snap, unchanged) on this machine.

Two compiled packages SNAP imports are replaced at import time:

- `torch_scatter`: only `segment_csr` is used, for pooling; `torch.segment_reduce` does the same.
- `flash_attn`: SNAP's backbone attends within windows of 1024 points. flash-attn has no
  Windows build for Blackwell GPUs, and SNAP's own fallback materialises every 1024 x 1024
  attention matrix (gigabytes for a large cloud). PyTorch's `scaled_dot_product_attention`
  computes the same with memory-efficient kernels.

`spconv` is used as installed (`spconv-cu126` runs on sm_120; see sam/README.md).
"""

from __future__ import annotations

import sys
import time
import types
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

VENDOR = Path(__file__).resolve().parent / "vendor" / "snap"


def _segment_csr(src: torch.Tensor, indptr: torch.Tensor, reduce: str = "sum") -> torch.Tensor:
    lengths = indptr[1:] - indptr[:-1]
    return torch.segment_reduce(src, reduce, lengths=lengths, axis=0, unsafe=True)


def _flash_attn_varlen_qkvpacked_func(qkv, cu_seqlens, max_seqlen, dropout_p=0.0, softmax_scale=None, **_):
    """qkv: (total, 3, H, D) in windows given by cu_seqlens. Returns (total, H, D)."""
    lengths = (cu_seqlens[1:] - cu_seqlens[:-1]).tolist()
    out = torch.empty(qkv.shape[0], qkv.shape[2], qkv.shape[3], dtype=qkv.dtype, device=qkv.device)
    start = 0
    index = 0
    # Windows of equal length run as one batch; SNAP's windows are all equal except
    # in clouds smaller than one window.
    while index < len(lengths):
        length = lengths[index]
        count = 1
        while index + count < len(lengths) and lengths[index + count] == length:
            count += 1
        chunk = qkv[start : start + length * count].reshape(count, length, 3, qkv.shape[2], qkv.shape[3])
        q, k, v = chunk.permute(2, 0, 3, 1, 4).unbind(0)  # each (count, H, length, D)
        attended = F.scaled_dot_product_attention(q, k, v, dropout_p=dropout_p, scale=softmax_scale)
        out[start : start + length * count] = attended.permute(0, 2, 1, 3).reshape(-1, qkv.shape[2], qkv.shape[3])
        start += length * count
        index += count
    return out


def _install_shims() -> None:
    if "torch_scatter" not in sys.modules:
        module = types.ModuleType("torch_scatter")
        module.segment_csr = _segment_csr
        sys.modules["torch_scatter"] = module
    if "flash_attn" not in sys.modules:
        module = types.ModuleType("flash_attn")
        module.flash_attn_varlen_qkvpacked_func = _flash_attn_varlen_qkvpacked_func
        sys.modules["flash_attn"] = module
    if str(VENDOR) not in sys.path:
        sys.path.insert(0, str(VENDOR))
    # spconv-cu126 has no half-precision kernels for sm_120 ("can't find suitable algorithm"),
    # so sparse convolutions run in full precision even under autocast.
    from spconv.pytorch import conv

    if not getattr(conv.SparseConvolution.forward, "_full_precision", False):
        forward = conv.SparseConvolution.forward

        def full_precision_forward(self, input):
            with torch.autocast("cuda", enabled=False):
                if input.features.dtype != torch.float32:
                    input = input.replace_feature(input.features.float())
                return forward(self, input)

        full_precision_forward._full_precision = True
        conv.SparseConvolution.forward = full_precision_forward


_install_shims()

from datasets.demo import DemoDatset  # noqa: E402  (vendor/snap)
from src.snap import SNAP  # noqa: E402

GRID = {"Outdoor": 0.05, "Indoor": 0.02, "Aerial": 0.33}
#: Modules in SNAP_C.pth that the vendored code doesn't build.
EXTRA_MODULES = {"merge_text", "confidence_head", "bg_query_feat", "iou_token_queries"}


def load_model(checkpoint: Path, device: str = "cuda") -> SNAP:
    model = SNAP(num_points=1, num_merge_blocks=1, use_pdnorm=True, return_mid_points=True)
    state = torch.load(checkpoint, map_location="cpu", weights_only=False)["model"]
    result = model.load_state_dict(state, strict=False)
    # strict=False is what SNAP's demo uses; make sure it didn't silently skip weights.
    # The released SNAP-C checkpoint is a little newer than the released code: it also holds
    # modules the code doesn't build (text merge, confidence head, background and IoU queries).
    # Everything the code builds must be in it.
    extra = {key.split(".")[0] for key in result.unexpected_keys}
    if result.missing_keys or extra - EXTRA_MODULES:
        raise RuntimeError(f"Checkpoint mismatch: missing {result.missing_keys[:5]}, unexpected {sorted(extra - EXTRA_MODULES)}")
    return model.to(device).eval()


@dataclass
class Prepared:
    """A cloud run through the backbone, ready for prompts."""

    data: dict
    features: object
    #: For every input point, the index of its grid cell (the model's points).
    inverse: np.ndarray
    cells: int
    seconds: float
    #: The part spent thinning the points on the CPU.
    cpu_seconds: float = 0.0


class Snap:
    def __init__(self, checkpoint: Path, device: str = "cuda", half: bool = True):
        self.device = device
        self.model = load_model(checkpoint, device)
        #: Half precision, as SNAP's own evaluation (`--enable_amp`): about half the memory.
        self.half = half

    def _autocast(self):
        return torch.autocast("cuda", dtype=torch.float16, enabled=self.half)

    def prepare(self, coord: np.ndarray, domain: str = "Outdoor", grid: float | None = None,
                intensity: np.ndarray | None = None, color: np.ndarray | None = None) -> Prepared:
        """Thins `coord` (N, 3 metres, in the frame the domain expects) to the domain's grid and runs the backbone."""
        start = time.perf_counter()
        dataset = DemoDatset(domain=domain, grid_size=grid or GRID[domain])
        for transform in dataset.transform1.transforms:
            if type(transform).__name__ == "GridSample":
                transform.return_inverse = True
        # Keep every key the inverse is needed for; Collect would drop it.
        collect = dataset.transform1.transforms[-1]
        collect.keys = tuple(collect.keys) + ("inverse",)
        np.random.seed(0)  # GridSample picks a random point per cell
        data = dataset.process_data(coord.astype(np.float32), color, None, intensity)
        inverse = data.pop("inverse").numpy() if torch.is_tensor(data["inverse"]) else np.asarray(data.pop("inverse"))
        cpu_seconds = time.perf_counter() - start
        data = {key: value.to(self.device) if torch.is_tensor(value) else value for key, value in data.items()}
        with torch.no_grad(), self._autocast():
            data = self.model.run_input_encoder(data)
            features, _ = self.model.run_backbone(data)
        torch.cuda.synchronize()
        return Prepared(data, features, inverse, int(data["coord"].shape[0]), time.perf_counter() - start, cpu_seconds)

    def segment(self, prepared: Prepared, clicks: np.ndarray) -> tuple[np.ndarray, float, float]:
        """Clicks are input point indices, all on one object. Returns (probability per input point, score, seconds)."""
        start = time.perf_counter()
        cells = prepared.inverse[clicks]
        prompts = prepared.data["coord"][torch.as_tensor(cells, device=self.device)].unsqueeze(0)  # (1, P, 3)
        data = dict(prepared.data)
        data["point"] = prompts
        data["point_offset"] = [1]
        with torch.no_grad(), self._autocast():
            logits, _, iou, *_ = self.model.run_mask_decoder(prepared.features, data)
        probability = logits[0][0].sigmoid().float().cpu().numpy()
        torch.cuda.synchronize()
        return probability[prepared.inverse], float(iou[0][0]), time.perf_counter() - start

    def backbone(self, coord: np.ndarray, grid_coord: np.ndarray, domain: str) -> torch.Tensor:
        """Runs the backbone on points already thinned to the domain's grid, one per cell (`coord` in the
        model frame, `grid_coord` their cells). Returns their features, (C, 128) float32 on the GPU."""
        dataset = DemoDatset(domain=domain, grid_size=GRID[domain])
        data = {
            "coord": coord.astype(np.float32), "grid_coord": grid_coord - grid_coord.min(axis=0),
            "color": np.ones_like(coord, dtype=np.float32), "normal": np.zeros_like(coord, dtype=np.float32),
            "strength": np.zeros((len(coord), 1), dtype=np.float32),
        }
        # The thinning is done, and Frame did the centring.
        for transform in dataset.transform1.transforms:
            if type(transform).__name__ not in ("GridSample", "CenterShift"):
                data = transform(data)
        data = {key: value.to(self.device) if torch.is_tensor(value) else value for key, value in data.items()}
        with torch.no_grad(), self._autocast():
            data = self.model.run_input_encoder(data)
            point, _ = self.model.run_backbone(data)
        return point.feat.float()

    def run_tile(self, feature_map: FeatureMap, number: int) -> None:
        """Runs the backbone on one tile of a feature map and stores its core's features."""
        index, core = feature_map.tile_cells(number)
        cells = feature_map.cells
        feat = self.backbone(feature_map.frame.apply(cells.xyz[index]), cells.grid[index], feature_map.domain)
        kept = torch.from_numpy(np.flatnonzero(core)).to(feat.device)
        feature_map.features[torch.from_numpy(index[core])] = feat[kept].cpu()
        del feat, kept
        torch.cuda.empty_cache()

    def decode(self, feat: torch.Tensor, coord: torch.Tensor, clicks: torch.Tensor) -> tuple[torch.Tensor, float]:
        """Runs the decoder on a window of a feature map: features and model-frame positions of its cells
        (on the GPU), and the clicked cells' indices in it. Returns (probability per cell, score)."""
        offset = torch.tensor([len(coord)], device=coord.device)
        point = types.SimpleNamespace(feat=feat, coord=coord, offset=offset)
        data = {"coord": coord, "offset": offset, "point": coord[clicks].unsqueeze(0), "point_offset": [1]}
        with torch.no_grad(), self._autocast():
            logits, _, iou, *_ = self.model.run_mask_decoder(point, data)
        return logits[0][0].sigmoid().float(), float(iou[0][0])


#: Metres of context around each tile's core, so cells near its edge still see their surroundings.
MARGIN = {"Outdoor": 3.0, "Indoor": 1.5, "Aerial": 10.0}
#: Height of the KITTI lidar above the road: Outdoor clouds are shifted to look like SemanticKITTI.
KITTI_SENSOR_HEIGHT = 1.73
#: Features per cell, from SNAP's backbone.
CHANNELS = 128


@dataclass
class Cells:
    """A cloud thinned to a grid: one point per occupied cell, picked at random as SNAP's GridSample does."""

    #: (C, 3) float32: each cell's point, in the cloud's frame.
    xyz: np.ndarray
    #: (C, 3) int64: each cell's index on the grid.
    grid: np.ndarray
    #: (N,): the cell of every point of the cloud.
    inverse: np.ndarray


def grid_cells(xyz: np.ndarray, grid: float, seed: int = 0) -> Cells:
    index = np.floor(xyz / grid).astype(np.int64)
    index -= index.min(axis=0)
    if index.max() >= 1 << 21:
        raise ValueError(f"The plot is too large for SNAP's {grid} m grid.")
    keys = (index[:, 0] << 42) | (index[:, 1] << 21) | index[:, 2]
    order = np.argsort(keys, kind="stable")
    ordered = keys[order]
    first = np.r_[True, ordered[1:] != ordered[:-1]]
    start = np.flatnonzero(first)
    inverse = np.cumsum(first) - 1
    count = np.diff(np.r_[start, len(keys)])
    chosen = order[start + np.random.default_rng(seed).integers(0, count)]
    cell = np.empty(len(xyz), dtype=np.int64)
    cell[order] = inverse
    return Cells(xyz[chosen].astype(np.float32), index[chosen], cell)


def split_cores(xy: np.ndarray, max_cells: int, margin: float, step: float = 0.25
                ) -> tuple[list[tuple[np.ndarray, np.ndarray]], np.ndarray]:
    """Splits the cells' extent into boxes that, with `margin` around them, hold at most `max_cells`
    cells. A box too full is halved at the median of its cells along its longer side.

    Works on a count of cells per `step` metre column, so box edges lie on column edges. Returns the
    boxes (low, high; high exclusive) and the box of every cell."""
    origin = xy.min(axis=0)
    column = np.floor((xy - origin) / step).astype(np.int64)
    shape = column.max(axis=0) + 1
    counts = np.bincount(column[:, 0] * shape[1] + column[:, 1], minlength=int(shape.prod())).reshape(shape)
    # summed[i, j]: the cells in columns [0, i) x [0, j).
    summed = np.zeros(shape + 1, dtype=np.int64)
    summed[1:, 1:] = counts.cumsum(axis=0).cumsum(axis=1)
    reach = int(np.ceil(margin / step))

    def total(x0: int, x1: int, y0: int, y1: int) -> int:
        x0, x1 = max(x0, 0), min(x1, int(shape[0]))
        y0, y1 = max(y0, 0), min(y1, int(shape[1]))
        return int(summed[x1, y1] - summed[x0, y1] - summed[x1, y0] + summed[x0, y0])

    boxes = [(0, int(shape[0]), 0, int(shape[1]))]
    cores = []
    while boxes:
        x0, x1, y0, y1 = boxes.pop()
        if not total(x0, x1, y0, y1):
            continue
        if total(x0 - reach, x1 + reach, y0 - reach, y1 + reach) <= max_cells:
            cores.append((x0, x1, y0, y1))
            continue
        axis = 0 if x1 - x0 >= y1 - y0 else 1
        length = (x1 - x0, y1 - y0)[axis]
        if length * step < margin or length < 2:
            raise ValueError(f"The plot is too dense for SNAP: {margin} m around a small area already hold more than "
                             f"{max_cells:,} grid cells.")
        profile = counts[x0:x1, y0:y1].sum(axis=1 - axis).cumsum()
        cut = int(np.clip(np.searchsorted(profile, profile[-1] / 2) + 1, 1, length - 1))
        if axis == 0:
            boxes += [(x0, x0 + cut, y0, y1), (x0 + cut, x1, y0, y1)]
        else:
            boxes += [(x0, x1, y0, y0 + cut), (x0, x1, y0 + cut, y1)]
    owner = np.empty(shape, dtype=np.int32)
    for number, (x0, x1, y0, y1) in enumerate(cores):
        owner[x0:x1, y0:y1] = number
    corners = [(origin + np.array([x0, y0]) * step, origin + np.array([x1, y1]) * step) for x0, x1, y0, y1 in cores]
    return corners, owner[column[:, 0], column[:, 1]]


@dataclass
class Frame:
    """The coordinates SNAP sees, the same for a whole cloud: its tiles and click windows must agree,
    since the model takes positions as input (a frame per tile made later clicks much worse).

    Outdoor: like a car's lidar 1.73 m above the ground at the cloud's centre. Indoor and Aerial: centred
    in x and y with the floor at 0, as SNAP's CenterShift does."""

    centre: np.ndarray
    ground: float
    domain: str

    @classmethod
    def of(cls, xyz: np.ndarray, domain: str) -> Frame:
        centre = (xyz[:, :2].min(axis=0) + xyz[:, :2].max(axis=0)) / 2
        ground = float(np.percentile(xyz[:, 2], 2)) if domain == "Outdoor" else float(xyz[:, 2].min())
        return cls(centre, ground, domain)

    def apply(self, xyz: np.ndarray) -> np.ndarray:
        height = KITTI_SENSOR_HEIGHT if self.domain == "Outdoor" else 0.0
        return (xyz - np.r_[self.centre, self.ground + height]).astype(np.float32)


@dataclass
class MapTile:
    #: The core: the cells whose features this tile gives, by x, y (high exclusive).
    low: np.ndarray
    high: np.ndarray
    #: The height of the core's cells, for showing it.
    bottom: float
    top: float
    done: bool = False


class FeatureMap:
    """The backbone's features for every grid cell of a cloud, in RAM, filled tile by tile (Snap.run_tile).

    The cloud is split into square-ish cores, each run through the backbone with a margin around it, so
    cells near a core's edge still see their surroundings; each cell keeps the features of the tile whose
    core holds it. Tiles are ordered from the cloud's centre outwards. A click then needs only a window of
    the map on the GPU and the small decoder."""

    def __init__(self, xyz: np.ndarray, domain: str, max_cells: int):
        self.domain = domain
        self.max_cells = max_cells
        self.margin = MARGIN[domain]
        self.cells = grid_cells(xyz, GRID[domain])
        self.frame = Frame.of(self.cells.xyz, domain)
        xy = self.cells.xyz[:, :2]
        cores, owner = split_cores(xy, max_cells, self.margin)
        centre = self.frame.centre
        order = sorted(range(len(cores)), key=lambda number: float(np.linalg.norm((cores[number][0] + cores[number][1]) / 2 - centre)))
        rank = np.empty(len(cores), dtype=np.int32)
        rank[order] = np.arange(len(cores))
        #: The tile whose core holds each cell.
        self.tile_of = rank[owner]
        self.tiles = []
        for new, old in enumerate(order):
            z = self.cells.xyz[self.tile_of == new, 2]
            self.tiles.append(MapTile(cores[old][0], cores[old][1], float(z.min()), float(z.max())))
        needed = len(xy) * CHANNELS * 4
        free = available_memory()
        if free is not None and needed > free - 2**30:
            raise MemoryError(f"SNAP needs {needed / 2**30:.1f} GB of RAM for this plot, but only {free / 2**30:.1f} GB "
                              f"are free. Close other programs and try again.")
        #: (C, 128) float32, filled as tiles finish.
        self.features = torch.empty((len(xy), CHANNELS), dtype=torch.float32, pin_memory=torch.cuda.is_available())

    @property
    def done(self) -> int:
        return sum(tile.done for tile in self.tiles)

    @property
    def bytes(self) -> int:
        return self.features.numel() * 4 + self.cells.xyz.nbytes + self.cells.grid.nbytes + self.cells.inverse.nbytes

    def tile_cells(self, number: int) -> tuple[np.ndarray, np.ndarray]:
        """The cells a tile runs on (its core with the margin), and which of them are in its core."""
        tile = self.tiles[number]
        xy = self.cells.xyz[:, :2]
        index = np.flatnonzero(np.all((xy >= tile.low - self.margin) & (xy < tile.high + self.margin), axis=1))
        return index, self.tile_of[index] == number

    def window(self, clicked: np.ndarray, max_side: float) -> tuple[np.ndarray, np.ndarray, float]:
        """The cells around clicked cells that a click looks at: a square centred on them, as large as
        `max_cells` cells allow, at most `max_side` metres. Returns (centre, cells ascending, side)."""
        xy = self.cells.xyz[:, :2]
        centre = xy[clicked].mean(axis=0)
        reach = np.abs(xy - centre).max(axis=1)
        within = reach < max_side / 2
        if np.count_nonzero(within) <= self.max_cells:
            side = max_side
        else:
            side = float(2 * np.partition(reach, self.max_cells)[self.max_cells])
            within = reach < side / 2
        # A cell's point can lie just outside the square while the clicked point is inside.
        if np.any(reach[clicked] >= side / 2 + 2 * GRID[self.domain]):
            raise ValueError("The clicks are too far apart for one object.")
        within[clicked] = True
        return centre, np.flatnonzero(within), side

    def load(self, index: np.ndarray, device: str) -> tuple[torch.Tensor, torch.Tensor]:
        """Features and model-frame positions of the cells `index`, on `device`."""
        feat = self.features[torch.from_numpy(index)].to(device)
        coord = torch.from_numpy(self.frame.apply(self.cells.xyz[index])).to(device)
        return feat, coord


def available_memory() -> int | None:
    """Free RAM in bytes, or None when unknown."""
    if sys.platform == "win32":
        import ctypes

        class Status(ctypes.Structure):
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), ("total", ctypes.c_ulonglong),
                        ("available", ctypes.c_ulonglong), ("total_page", ctypes.c_ulonglong),
                        ("available_page", ctypes.c_ulonglong), ("total_virtual", ctypes.c_ulonglong),
                        ("available_virtual", ctypes.c_ulonglong), ("available_extended", ctypes.c_ulonglong)]

        status = Status()
        status.length = ctypes.sizeof(Status)
        return int(status.available) if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)) else None
    try:
        with open("/proc/meminfo") as info:
            for line in info:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        pass
    return None
