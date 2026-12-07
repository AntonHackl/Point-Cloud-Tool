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
