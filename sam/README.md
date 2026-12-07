# SNAP: interactive segmentation

This folder runs [SNAP](https://github.com/neu-3dvi/SNAP) (3DV 2026, MIT licence), a model that segments one object in a point cloud from a few clicks on it. The plan is a **Segment** tool in the viewer: click an object, get a selection, refine it with Lasso and Brush.

The viewer's **Segment** tool (S) uses it through the SNAP service below. Milestone 1 tested whether SNAP runs here, what it costs and how good it is on our data; the results are further down.

## Setup

You need [uv](https://docs.astral.sh/uv/) and an NVIDIA GPU with a current driver.

```powershell
cd sam
uv sync      # Python 3.12, PyTorch for CUDA 12.8, spconv; about 3 GB, into sam/.venv
uv run gdown 1xGzyOxUPhXLRO8rdOWX9NOetAdBg9q0w -O "$env:LOCALAPPDATA\point-cloud-tool\models\snap\SNAP_C.pth"
```

The checkpoint is SNAP-C (199 MB), the model trained on all domains together.

## The SNAP service

The Segment tool needs this service running next to the Point Cloud Tool's server:

```powershell
powershell -File scripts/t3-dev.ps1 sam      # from the repository root; or: cd sam; uv run service.py
```

It loads the model (about a second), then listens on `127.0.0.1` at `POINT_CLOUD_SAM_PORT`, else the server's `POINT_CLOUD_PORT` + 100 (3100 for the default 3000, 3102 in a worktree with 3002), so each checkout's server finds its own. Only the server talks to it; see [docs/api.md](../docs/api.md#segment). Stop it with Ctrl+C when you don't need it, since it holds about 1 GB of GPU memory, more while a tile is prepared.

How a click is answered:

1. The server sends the plot's positions once (40 MB for 3.4 million points, a fraction of a second). The service keeps the last two plots in memory.
2. The first click of an object chooses a square tile around it, as large as fits in **700k grid cells** (at most 100 m), and runs the backbone on it: 1–5 s. On dense drone data that is a tile of about 11–15 m, on Paris-Lille-3D a whole 40 m section.
3. Every click runs the decoder with all of the object's clicks: about 0.1 s. Clicks inside the tile reuse it; a click outside it, or another scan type, prepares a new tile.

`--max-cells` changes the budget, for a smaller or larger GPU. If the GPU runs out of memory anyway, the service retries with a smaller tile. `uv run python -m unittest` runs its tests.

## Files

| File | What it is |
|---|---|
| `vendor/snap/` | SNAP's model and data code, unchanged from commit `59fa79b`, with its licence |
| `snap_runtime.py` | Loads the model and runs it: `Snap.prepare` runs a region through the backbone once, then `Snap.segment` turns clicks into a mask |
| `spike.py` | Simulates clicks on the labelled objects of a plot and reports IoU per click, timings and GPU memory |
| `timing.py` | Prepares crops repeatedly in one process, to see where the time goes |
| `service.py` | The SNAP service for the viewer's Segment tool |
| `evaluate.py` | Milestone 4: simulates a user of the Segment tool through the service's code, tiles included |

```powershell
.venv\Scripts\python.exe spike.py PLOT.laz --domain Outdoor --tile 11 --objects 10 --clicks 5
.venv\Scripts\python.exe spike.py PLOT.laz --sweep 10,15,20      # only memory and time per crop size
```

Run the scripts from `sam/`, without `-I`, so that they find `snap_runtime`.

## Making it run on this machine

Tested on an RTX 5070 Laptop GPU (Blackwell, sm_120, 8 GB) with Windows 11. SNAP's own setup is Linux with compiled packages. Its vendored code is unchanged; `snap_runtime.py` fills the gaps at import time:

- **spconv**: `spconv-cu126` 2.3.8 runs on sm_120 in full precision; its results agreed with a dense convolution to within 3e-4. It has no half-precision kernels for this GPU ("can't find suitable algorithm"), so sparse convolutions run in full precision even when the rest of the model runs in half precision. Half precision elsewhere saves about a third of the memory and gives the same accuracy.
- **flash-attn** has no Windows build for Blackwell. SNAP's fallback builds every 1024 × 1024 attention matrix, gigabytes for a large cloud. A replacement function uses PyTorch's `scaled_dot_product_attention`, which computes the same in little memory.
- **torch-scatter**: SNAP only uses `segment_csr`, which `torch.segment_reduce` replaces.
- **The checkpoint** is slightly newer than the released code: it also holds four modules the code doesn't build (text merge, confidence head, background and IoU queries). Loading checks that every weight the code needs is there and that nothing else is extra.

## How SNAP sees a cloud

SNAP thins a cloud to one point per grid cell and normalises it by domain, as in training:

| Domain | Grid | Coordinates | Trained on, among others |
|---|---|---|---|
| Outdoor | 5 cm | as given (expects a car-mounted sensor at the origin) | SemanticKITTI, nuScenes |
| Indoor | 2 cm | centred | ScanNet, S3DIS |
| Aerial | 33 cm | centred | STPLS3D, DALES |

For Outdoor, `spike.py` moves the region's centre to the origin and the ground to 1.73 m below it, the height of the KITTI sensor. Putting the ground at 0 instead made little difference.

Clicks can only add: SNAP has no negative clicks. All clicks on an object are used together. The backbone runs once per region; each click after that only runs the small mask decoder.

## Cost

Preparing a crop of NIBIO `plot_17` (drone, 3.4 million points) in Outdoor at 5 cm, half precision, with nothing else on the GPU:

| Crop | Cells | Preparing | GPU memory, peak |
|---|---|---|---|
| 10 m | 796k | 1.2 s (3.2 s the first time) | 3.9 GB |
| 11 m | 928k | 1.9 s | 4.5 GB |
| 12 m | 1.07M | 3.5–4 s | |
| 13 m | 1.23M | 7.9 s | |
| 15 m | 1.58M | 13.8 s | 7.5 GB |

- Thinning on the CPU takes 0.3–0.6 s of that; the rest is the backbone.
- Above about 1 million cells, Windows starts moving GPU memory into system RAM instead of failing ("sysmem fallback"), and preparing gets 2–7 times slower. The NVIDIA Control Panel setting "CUDA – Sysmem Fallback Policy: Prefer No Sysmem Fallback" turns the slowdown into an out-of-memory error, which the service answers with a smaller tile.
- Clicks need memory on top of the prepared tile. With the service, a browser and Windows sharing the GPU, a click on a 900k-cell tile took 0.6–2.3 s, on a 700k-cell tile 0.1 s. The service's budget is therefore **700k cells**: about an 11 m tile at 5 cm on dense drone data.
- Other programs using the GPU slow it down a lot: with another GPU job running, a 10 m crop took 103 s instead of 1.2 s.
- A click takes 35–70 ms on up to 260k cells, and 200–400 ms on 700k cells.

## Accuracy

Simulated clicks, as in SNAP's and AGILE3D's evaluations: the first click on the object's point nearest its centroid, every further click in the middle of the largest missing part. Without negative clicks, extra points can't be removed, so after a click that misses nothing the next click goes on the object again. IoU is over the whole object, in %, averaged over the objects, half precision.

### Indoor (S3DIS Area 5): matches the paper

| Room | Objects | Click 1 | 3 | 5 |
|---|---|---|---|---|
| office_1 | 30 | 52.9 | 69.6 | 76.8 |
| conferenceRoom_1 | 29 | 51.4 | 70.4 | 79.5 |
| SNAP paper, S3DIS | | 53.6 | 71.1 | 77.6 |

Each room took about 2 s to prepare (210k–260k cells, 1.2–1.5 GB).

### Trees: weak

10 trees per plot with at least 2,000 points; 11 m tiles around the first click held every tree completely.

| Plot | Setup | Click 1 | 2 | 3 | 4 | 5 | Preparing |
|---|---|---|---|---|---|---|---|
| NIBIO plot_17 (drone) | Outdoor, 5 cm, 11 m tile | 5.8 | 11.9 | 11.4 | 26.3 | 32.1 | 5.5 s |
| | same, ground at 0 | 4.7 | 16.4 | 17.5 | 19.8 | 32.7 | 5.6 s |
| | Aerial, 33 cm, whole plot | 7.6 | 13.0 | 32.6 | 41.8 | 46.3 | 1.7 s |
| | Outdoor, 10 cm, 20 m tile | 11.1 | 16.9 | 22.4 | 33.6 | 42.8 | 4.7 s |
| CULS plot_2 (drone) | Outdoor, 5 cm, 11 m tile | 33.6 | 30.7 | 25.7 | 46.8 | 62.8 | 0.5 s |
| | same, ground at 0 | 30.9 | 34.4 | 34.5 | 40.2 | 56.5 | 0.5 s |

- The first click rarely gets the tree: it gets a crown part, a stem or a neighbouring crown. After 5 clicks, about half the tree.
- Coarser grids work better on dense data, and are faster.
- Not run: LAUTx, Wytham Woods and the handheld NIBIO plot, and the other setups on CULS.

### Street objects (Paris-Lille-3D): good

Every object of classes 3–9 with at least 100 points in sections 1, 2 and 4 of Lille 2 (84 objects), Outdoor at 5 cm, 11 m tiles. The tiles held every object completely and had only 57k–99k cells, because this mobile scanner is much sparser than the drone data: preparing took 0.2–0.3 s and a click 10–20 ms, with at most 1.3 GB of GPU memory.

| Class | Objects | Median points | Click 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|---|
| Car | 15 | 11,703 | 96.5 | 98.5 | 97.7 | 99.1 | 99.0 |
| Trash can | 3 | 2,983 | 95.6 | 97.4 | 97.5 | 97.8 | 97.3 |
| Pedestrian | 1 | 2,984 | 93.3 | 92.3 | 93.1 | 93.7 | 94.6 |
| Pole, sign, traffic light | 20 | 1,126 | 76.4 | 82.2 | 93.6 | 95.1 | 97.4 |
| Bollard, small pole | 26 | 157 | 45.2 | 66.1 | 78.5 | 82.4 | 84.5 |
| Barrier | 3 | 411 | 55.6 | 60.2 | 65.1 | 69.5 | 70.7 |
| Vegetation (street trees, bushes) | 16 | 6,268 | 62.8 | 64.4 | 69.5 | 73.0 | 77.8 |
| **All** | 84 | | 67.9 | 76.6 | 84.2 | 86.8 | 89.0 |

- One click is enough for cars, bins and people; poles need two or three.
- Small objects of 100–300 points (bollards) are harder; vegetation is weak again, as in the forests.
- Intensity as an extra input made no difference (67.2 / 75.1 / 82.1 / 86.6 / 87.4 overall), so the tool can leave it out.
- SNAP's own quality estimate per mask follows the IoU roughly: 0.90 on average for cars, 0.69 for vegetation. It could tell the user when a result is doubtful.

## The Segment tool as a whole (milestone 4)

`evaluate.py` simulates a user through the service's own code: the tile around the first click with the 700k-cell budget, its reuse, and the clicks as in milestone 1. It ran on 36 plots, 10 objects each (S3DIS: every object; Paris-Lille-3D: classes 3–9 with at least 100 points; forests: trees with at least 500 points), 5 clicks per object. A run is resumable; the batch is `point-cloud-test-data/scripts/evaluate_m4.sh` and the results `point-cloud-test-data/results/m4.jsonl`.

| Data | Plots | Objects | Click 1 | 2 | 3 | 4 | 5 | Cut off by the tile | Tiles per plot | Click |
|---|---|---|---|---|---|---|---|---|---|---|
| S3DIS Area 5 (Indoor) | 5 | 50 | 58.2 | 68.5 | 73.5 | 78.2 | 79.3 | 1 | 1.4 | 0.04 s |
| Paris-Lille-3D (Outdoor) | 5 | 50 | 72.8 | 74.9 | 81.0 | 80.9 | 84.7 | 2 | 1.4 | 0.07 s |
| Forests (Outdoor) | 26 | 260 | 19.1 | 28.6 | 32.4 | 40.5 | 45.5 | 21 | 5.5 | 0.1 s |

The forests in detail, IoU after 1 and 5 clicks: NIBIO 6 plots 14.5 → 43.7; CULS 22.1 → 58.6; SCION 2 plots 10.9 → 34.4; RMIT 43.1 → 61.5; TUWIEN 14.4 → 45.4; FOR-instanceV2 5 plots 25.1 → 48.1; LAUTx 5 plots 18.9 → 46.7; Wytham Woods 5 plots 17.6 → 42.6. Of the Paris-Lille-3D objects here, 29 of 50 are vegetation (77.8 → 79.9); cars got 92 %, poles and bollards 89 %, the one bin 98 % after 5 clicks.

- **The tiles are not a problem.** 24 of 360 objects reached past their tile, 21 of them trees; those kept on average 83 % of their points in it. The cut-off trees did about as well as the others (43.5 % against 45.5 % after 5 clicks). On a plot with fixed objects, the service prepared 1–2 tiles for S3DIS and Paris-Lille-3D and about 5 for 10 trees, each 1–5 s.
- **Smaller tiles are worse.** With 300k cells instead of 700k, 7 of 40 trees on dense forest plots were cut off (none at 700k) and IoU after 5 clicks dropped from 43.1 to 38.0. Clicks got faster (0.05 s against 0.13 s), but they are fast enough already.
- **The Aerial scan type doesn't help on forests** (46.3 % against 47.3 % after 5 clicks on 7 plots), though it covers whole plots in one tile with 0.03 s clicks.
- **The negative-click trick doesn't work.** It emulated a Ctrl+click on extra points: segment what is under the click as an object of its own and remove it. Removed as a whole, that object usually contained the target too (IoU dropped to 0). Removing only the points nearer to the negative click than to the positive ones was still worse than clicking only positive: S3DIS 76.2 against 79.3, Paris-Lille-3D 80.9 against 85.8, forests 28.5 against 47.2 after 5 clicks. So the tool keeps positive clicks only, and Lasso and Brush remove points.

## What this means for the tool

- **SNAP is worth building the tool around** for compact objects: cars, bins, poles, signs, people, furniture. One to three clicks get 85–99 % of such an object.
- **Trees** should come from a dedicated tree segmentation (such as SegmentAnyTree), not from SNAP clicks. SNAP can still help fix parts of them.
- **Tiles**: prepare a tile around the first click and keep it for further clicks. The tile size should follow the point density so that it stays under the cell budget: 11 m at 5 cm on dense drone data, but far more on sparse mobile scans (an 11 m tile of Paris-Lille-3D has under 100k cells). The service does this.
- **Removing points** has to be done with Lasso and Brush (Ctrl), since SNAP has no negative clicks and emulating them made results worse (milestone 4).

## Not tried yet

- SNAP's variable-grid checkpoint, which may suit dense clouds better than the fixed domain grids.
- Intensity as an input on forest plots.
