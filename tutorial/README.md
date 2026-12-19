# Tutorial scene

`build_scene.py` builds the tutorial plot: a strip of about 36 × 29 m where a street meets a wood, assembled from real scans, with mistakes planted for the tutorial's checklist. The plan is in [docs/tutorial-plan.md](../docs/tutorial-plan.md).

## Sources

Download these into a folder outside the repository:

| File | From | Licence |
|---|---|---|
| `wytham_vox0.1.laz` (328 MB) | Wytham Woods, `wytham/voxelized/` in [doi:10.25625/QUTUWU](https://doi.org/10.25625/QUTUWU) | CC BY 4.0 |
| `bildstein_station1_xyz_intensity_rgb.7z` (219 MB) | Semantic3D, `https://share.phys.ethz.ch/~pf/semantic3d/data/point-clouds/training1/` | CC BY-NC-SA 3.0 |
| `sem8_labels_training.7z` (7.5 MB) | Semantic3D, `https://share.phys.ethz.ch/~pf/semantic3d/data/sem8_labels_training.7z` | CC BY-NC-SA 3.0 |

semantic3d.net is archived; its old download links give 404. Because of Semantic3D, the scene as a whole is CC BY-NC-SA 3.0.

## Build

```
uv run tutorial/build_scene.py --wytham DIR/wytham_vox0.1.laz --semantic3d DIR --out samples --cache DIR/cache
```

It takes about 20 s once the Bildstein scan is unpacked; `--cache` keeps the unpacked scan for the next run. It writes:

- `samples/manifest.json`: the class names, the unassigned instance value, the licence and the credits.
- `samples/tutorial/tutorial.laz`: about 425k points with `classification` and an `instance_id` Extra Bytes field that declares 0 as no data.
- `samples/tutorial/tutorial.tutorial.json` contains each part's point index range and the checks for each planted mistake. The server sends a `<name>.tutorial.json` next to a library file with the plot, and the viewer shows the tutorial's checklist for it (`web/src/tutorial.ts`).

Each fix has a target check and a spillover check. The optional `confine` check specifies a destination class or the dominant instance of a named part, the parts allowed to carry it, and an `atMost` budget for points outside those parts. This scene allows up to 20 stray points across all protected parts per check. Older sidecars without `confine` still load and use their existing label checks.

The stem check accepts a careful lasso that covers at least 70% of the planted stem because its base blends into the forest floor. The checklist reports collateral changes and waits for the stem and noise edits to be committed. When the stem is classed as tree, the checklist reports any of those points that still need an instance.

The `samples` folder goes into `samples.zip` on the `sample-data` release, which the release workflow puts next to the exe.

## The scene

- The street: asphalt from Bildstein, turned to run along x and levelled; the gaps in it, such as shadows of cars, are filled from further along the street.
- The wood: the forest floor of Wytham Woods around two trees whose crowns touch (694 and 766), levelled to the street and split into ground and low vegetation by height. Three more trees (116, 430, 194) are moved in from elsewhere in the plot.
- From Bildstein: two parked cars (scanned from one side, as a single TLS station sees them), a sign pole, two bushes, and two people who walked through the scan, which float above the scene as noise.
- Everything is on a 10 cm grid; Wytham Woods comes voxelized at 10 cm.

Classes: 1 ground, 2 low vegetation, 3 tree, 4 car, 5 pole, 6 noise.

## Planted mistakes

| Part | Labelled as | Fixed with |
|---|---|---|
| Half of car A | low vegetation | Segment or Side view and Lasso with **Only** low vegetation, then **4** |
| Tree C's stem, up to 2.5 m | ground, unassigned | Lasso, **3**, then **Ctrl+Enter** |
| Tree B | tree A's instance | Isolate, Context, Lasso, **N** |
| Tree D's branches closest to tree C | tree C's instance | the neighbour keys |
| Car B's back half | an instance of its own | Merge into… (**M**) |
| The noise above the street | tree | Brush, **6**, then **Ctrl+Enter** |
| Bush 2 | tree E's instance | Find it during Review, select it and press **N**, then finish reviewing every instance |

Segment selects each car whole with one click (checked with SNAP's Outdoor domain: 98–99 % of the car, nothing else).
