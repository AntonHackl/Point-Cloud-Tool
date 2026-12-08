# Tutorial plan

A plan for teaching the tool to a first-time user, such as a thesis supervisor, in about 15 minutes. It is meant to come after the fixes listed under [Before this](#before-this). Nothing here is built yet.

## Goal

The user learns the tool by fixing real mistakes in a small scene, with a checklist in the viewer that ticks itself off. Reading comes last: a cheat sheet for keys, and the README for reference.

## The pieces

1. **A tutorial plot** assembled from real scanned objects, with mistakes planted on purpose (below).
2. **A checklist panel in the viewer** with about eight steps. Each step checks the viewer's own state, for example "these points now have the stem class", and ticks itself off. The command registry (`web/src/commands.ts`) and the hint bar already know every action and its key, so the panel mainly has to notice when each step is done.
3. **A "?" overlay** listing the keys, generated from the command registry so it never goes out of date. Today "?" does nothing and searching "help" in Ctrl+K finds nothing.
4. **A 2-minute narrated screen recording** of the core loop, watched once before starting.
5. **A last step on a real plot** from the thesis domain, with one prompt: "find and fix one mistake you can see".
6. **4–5 feedback questions** at the end, such as: what confused you, what would you use instead today, what's missing, would you trust labels made with this.

## Why not a forest plot, and why not invented shapes

- In a dense forest plot almost every tree touches several others. A newcomer can't tell where one crown ends, so he can't tell whether he fixed a mistake or made a new one. Tutorial mistakes have to be obvious at a glance.
- SNAP works poorly on trees, so a forest-only plot can't show the Segment tool.
- A plot of 3 million points is slower to load and orbit than a tutorial needs.
- Invented geometry, such as cylinder trunks with blob crowns, looks like a toy, and SNAP was trained on real scans, so Segment could behave oddly on it.

## The scene

A strip of about 30 × 20 m where a street meets a wood, assembled from real objects:

| Part | Source | Licence |
|---|---|---|
| Ground patch | Wytham Woods or LAUTx crop | CC BY 4.0 |
| 5–6 trees, two with touching crowns | Wytham Woods (leaf-off, clear stems) or LAUTx | CC BY 4.0 |
| 2 cars, a pole, a bench | Semantic3D (Bildstein) | CC BY-NC-SA 3.0 |

- Paris-Lille-3D is out: its licence (CC BY-NC-ND) forbids changed copies. S3DIS and H3D need registration, so they're out too.
- Thin everything to one common grid, so the densities match. The result is about 300–500k points, which loads instantly.
- Write one LAZ with `classification` (own class list: ground, stem, crown, low vegetation, car, pole, bench, …) and an integer `instance_id` Extra Bytes field that **declares its no-data value**, so unassigned points show as unassigned and stay out of review.
- Add a `manifest.json` with the class names, the licences and the attributions the sources require.
- Keep the correct labels in a sidecar file, so the checklist can verify the user's fixes.

## Planted mistakes

Each mistake teaches one tool:

| Mistake | What the user learns |
|---|---|
| A tree's stem is labelled as ground | Lasso, class key, commit |
| Two trees share one instance | Isolate (Shift+H), lasso half, **N** for a new instance |
| A tree's top belongs to its neighbour | The Neighbours list and keys **1**–**5** |
| Half a car is labelled as vegetation | Segment: one click on the car, then the class key |
| A stray cluster floats above the scene | Brush or Cut (R) |

Undo and redo, the History drawer, Context (G) and Review (Space through three trees) fit in between these.

## Checklist steps

1. Look around: rotate, pan, zoom, **F** to frame.
2. Click a tree and see its instance and neighbours.
3. Fix the stem: lasso, class key, commit.
4. Undo the commit, redo it, open History.
5. Split the merged trees: isolate, hold **G** for context, lasso, **N**.
6. Give the tree top back to its owner with a neighbour key.
7. Fix the car with Segment (only when SNAP is running; otherwise skip with a note).
8. Remove the stray cluster.
9. Review three trees with **Space**.
10. Save the project or export LAZ.

## Checking a fix

The checklist compares labels with the correct labels from the sidecar file. For example, a fix counts as done when at least 90 % of the stem's points are labelled stem and fewer than a few percent of the points around it changed. When a fix falls short, the checklist can highlight what's missed, for example with the diff view (**D**).

## Build script

A Python script with laspy, kept with the tutorial data:

1. Load the source plots and cut out the objects by their instance labels.
2. Move them into place, thin them to the common grid, and merge them.
3. Set the correct labels, write the sidecar file, then apply the planted mistakes.
4. Write `tutorial.laz` and `manifest.json`.

Then check by hand that SNAP selects the cars cleanly in the assembled scene, and that the touching crowns really appear as neighbours.

## Before this

From the review of December 2026. These should be fixed before the tutorial is built:

1. *Done: a GitHub release zip, see "Releases" in the README. Still open: which sample plots it ships.* **A way to run it without building it.** A zip with the exe, `web/dist`, sample plots and a `start.bat` that sets `POINT_CLOUD_LIBRARY` and opens the browser. The server already finds `web/dist` next to the exe. SNAP stays NVIDIA-only for now: either hosted on a GPU machine and reached through `POINT_CLOUD_SAM_URL`, or left out of the zip, with the Segment button hidden or explained.
2. *Done: a manifest in the FOR-instance folder (not in the repository).* **Class names for the FOR-instance plots.** That folder has no `manifest.json`, so crowns show as "Low vegetation" and the ground as "Never classified". The codes look like 0 ground, 1 low vegetation, 2 stem, 3 live branches, 4 woody branches; check against the dataset's documentation.
3. *Done: the manifest's `unassigned` key. FOR-instance uses -1; Wytham, LAUTx and FOR-instanceV2 use 0.* **An "unassigned" instance value.** Instance -1 is treated as a tree: it comes first in review, appears as a neighbour of every tree, and gets a number key. Let the manifest declare the value (see `src/cloud.rs`, where the unassigned value is chosen), show it as "Unassigned", and leave it out of review. Check whether instance 0 is one too.
4. *Done.* **The toolbar overlap.** Below about 1150 px of window width the view toolbar covers Lasso, Brush and Segment (`.tools` max-width in `web/src/style.css`). At 1280 px the review counter squeezes the undo, redo and history icons.
5. Field menus show only likely label fields by default; the Colors menu isn't cut off.
6. The edit bar appears only once a label changes, not after a plain lasso.
7. The left panel and the bottom bar show the same selection.
8. A short quick start at the top of the README; dev notes, the benchmark and `Tool ideas.txt` out of the way.
9. The version shown in the viewer, and a feedback link.

## Open questions

- What OS and GPU does the supervisor have?
- Does the last step use a forest plot, or whatever the thesis focuses on?
- Do the source licences need attribution shown in the viewer, or is the manifest enough?
