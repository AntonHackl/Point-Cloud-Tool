# Tutorial plan

A plan for teaching the tool to a first-time user, such as a thesis supervisor, in about 15 minutes. He gets the Windows release zip (see "Releases" in the README) and gives feedback on Mattermost. Built so far: Segment's off and starting states, and the scene (`tutorial/`, see its README).

## Goal

The user learns the tool by fixing real mistakes in a small scene, with a checklist in the viewer that ticks itself off. Reading comes last: the **?** overlay for keys, and the README for reference.

The framing is the tool's real use: "A model labelled this plot. Fix its mistakes."

## The pieces

1. **A tutorial plot** assembled from real scanned objects, with mistakes planted on purpose (below). It ships in the zip's `samples` folder.
2. **A "Start the tutorial" button** on the empty start screen, which the release shows on its first start. It opens the tutorial plot with the checklist. A Ctrl+K command does the same later.
3. **A checklist at the top of the left panel**, about ten steps. The current step is expanded with its instruction and keys; finished steps fold away. Fix steps tick themselves off when the labels are right; simple steps, such as "rotate the view", tick on the matching event. Every step can be skipped. Restarting uses Discard all edits.
4. **A "?" overlay** listing the keys, generated from the command registry (`web/src/commands.ts`) so it never goes out of date. Today "?" does nothing and searching "help" in Ctrl+K finds nothing.
5. **Feedback questions at the end**, for the user to answer on Mattermost: what confused you, what would you use instead today, what's missing, would you trust labels made with this. No form in the viewer.
6. **A last step on a real plot** from the thesis domain, with one prompt: "find and fix one mistake you can see".
7. Optional: **a 2-minute screen recording** of the core loop, mainly to show Segment to someone without SNAP.

## Why a mixed scene

- **Not a forest plot alone.** In a dense forest almost every tree touches several others. A newcomer can't tell where one crown ends, so he can't tell whether he fixed a mistake or made a new one. Tutorial mistakes have to be obvious at a glance.
- **SNAP is poor at trees** and fair at general vegetation. The Segment step needs objects it handles well, such as cars.
- **Not invented shapes.** Cylinder trunks with blob crowns look like a toy, and SNAP was trained on real scans, so Segment could behave oddly on them.
- **Not a full plot.** A plot of 3 million points is slower to load and orbit than a tutorial needs.

## The scene

A strip of about 36 × 29 m where a street meets a wood, assembled from real objects by `tutorial/build_scene.py`:

| Part | Source | Licence |
|---|---|---|
| Forest floor | Wytham Woods | CC BY 4.0 |
| 5 trees, only one pair with touching crowns | Wytham Woods (leaf-off, clear stems) | CC BY 4.0 |
| Street, 2 cars, a sign pole, 2 bushes, 2 people as noise | Semantic3D (Bildstein) | CC BY-NC-SA 3.0 |

- Because of Semantic3D, the scene as a whole is **CC BY-NC-SA**. That's fine for non-commercial use; the manifest and the zip's README.txt say so and credit every source. The tool's code isn't affected.
- Paris-Lille-3D is out: its licence (CC BY-NC-ND) forbids changed copies. S3DIS and H3D need registration, so they're out too.
- Everything is on one 10 cm grid, so the densities match: about 425k points, which loads instantly.
- The LAZ holds only xyz, `classification` and `instance_id`, so the field menus show nothing else.
- Own class list: ground, low vegetation, tree, car, pole, noise. A leaf-off Wytham tree can't be split into stem and crown reliably, so there is one tree class. One noise cluster is labelled right, so the noise class exists in the plot and has a key.
- `instance_id` is an Extra Bytes field that declares 0 as its no-data value, so unassigned points show as unassigned and stay out of review and the neighbour lists.
- The cars are one-sided shells, as a single TLS station sees them. Segment still selects each whole with one click (98–99 % of the car, nothing else).

## Planted mistakes

Each mistake teaches one tool:

| Mistake | What the user learns |
|---|---|
| Half a car labelled as vegetation | **Segment**: one click on the car, then the class key |
| A tree's stem labelled as ground | Lasso, class key, commit; then undo, redo and History |
| The two touching trees share one instance | Wand (W), Isolate (Shift+H), Context (G), lasso half, **N** for a new instance |
| Part of a crown belongs to the neighbouring tree | The Neighbours list and keys **1**–**5** |
| The second car is split into two instances | Merge into… (**M**) |
| A noise cluster floats above the scene | Brush, noise class |
| A bush shares the small tree's instance; not in the checklist | Only Review (**Space** through all instances) finds it, which shows why review matters |

## Checklist steps

Semantic mode first, then Instances mode, each from easy to hard, so the hardest step (splitting) comes near the end.

1. Look around: rotate, pan, zoom, **F** to frame.
2. Fix the car with Segment.
3. Fix the stem: lasso, class key, commit.
4. Undo the commit, redo it, open History.
5. Label the noise cluster with the brush, and commit.
6. Switch to Instances, click a tree and see its instance and neighbours.
7. Merge the two halves of the second car.
8. Give the crown part back to its tree with a neighbour key.
9. Split the touching trees: isolate, hold **G** for context, lasso, **N**.
10. Review every instance with **Space**, and find the last mistake.
11. Export LAZ, then send the answers to the feedback questions.

## Segment without SNAP

SNAP needs an NVIDIA GPU, and the supervisor may or may not have one.

- The viewer asks the server once whether SNAP is there. The server knows whether it started the service, so it can say "off", "starting" (about 10 s after the server starts) or "ready".
- **Off:** the Segment button looks disabled but still reacts. A click or **S** says "Segment doesn't work on this computer: it needs the SNAP service, which needs an NVIDIA GPU. README.txt says how to add it." The tool stays off, and the viewer stops asking SNAP to prepare the plot, which today fills the console with failed requests for 30 seconds.
- **Starting:** the button says so and turns on when SNAP is ready.
- The checks compare labels, not tools. Without SNAP, step 2 says "Segment isn't available on this computer: use Lasso" and ticks off all the same.

### Adding SNAP to the release

The server already looks for a `sam/` folder next to the exe and starts SNAP from its `.venv`. So the zip ships:

- The `sam/` code, which is small.
- A **"Set up Segment.bat"** that checks for an NVIDIA GPU first and says plainly if there is none, installs uv if it's missing, runs `uv sync` (about 3 GB with CUDA PyTorch), and downloads the SNAP-C checkpoint (199 MB).

After that, the next start runs Segment. SNAP has only been tested on an RTX 5070 Laptop GPU; older NVIDIA cards should work with spconv's CUDA 12.6 build, but try it on a second machine before relying on it.

## Checking a fix

The build script orders the points so that each planted mistake's points form one continuous range of point indices; the viewer keeps the original point order. A small `tutorial.tutorial.json` next to the LAZ, which the server sends with the plot, then needs only the ranges and a rule per mistake, for example:

- The stem: at least 90 % of its range is labelled tree, and less than 3 % of the forest floor's ground changed.
- The touching trees: each tree's range is at least 90 % one instance, and the two instances differ.
- The crown part: its range mostly has the same instance as the rest of its tree.
- The second car: at least 90 % of both halves share one instance.

When a fix falls short, the checklist can point at what's missed, for example with the diff view (**D**).

## Build script

`tutorial/build_scene.py` (its README lists the sources and the planted mistakes) cuts the objects out of the source scans, moves them into place, sets the right labels, plants the mistakes with each part in its own range of point indices, and writes `tutorial.laz`, `tutorial.tutorial.json` and `manifest.json`. Checked by hand: one Segment click selects each car whole, and the touching crowns come within 5 cm of each other, so they are neighbours. The scene goes into `samples.zip` on the `sample-data` release, which the release workflow puts into the zip.

## Order of work

1. *Done:* Segment's off and starting states.
2. *Done:* the scene build script and the check by hand.
3. *Done:* the checklist, its checks, the start-screen button and the **?** overlay.
4. "Set up Segment.bat" and `sam/` in the zip, tried on a second NVIDIA machine.
5. Field menus and the version (items 5 and 9 below).
6. A timed dry run with someone who has never seen the tool; fix what confuses them, then tag v0.1.0.

## Before this

From the review of December 2026:

1. *Done:* a way to run it without building it: the GitHub release zip.
2. *Done:* class names for the FOR-instance plots, in a manifest in that data folder (not in the repository).
3. *Done:* an "unassigned" instance value, through the manifest's `unassigned` key. FOR-instance uses -1; Wytham, LAUTx and FOR-instanceV2 use 0.
4. *Done:* the toolbar overlap at narrow windows.
5. Field menus show only likely label fields by default; the Colors menu isn't cut off. Needed for the last step on a real plot.
6. The edit bar appears only once a label changes, not after a plain lasso.
7. The left panel and the bottom bar show the same selection.
8. A short quick start at the top of the README; dev notes, the benchmark and `Tool ideas.txt` out of the way.
9. The version shown in the viewer, so feedback can name the build it's about.

## Open questions

- Does the supervisor's computer have an NVIDIA GPU?
- Does the last step use a forest plot, or whatever the thesis focuses on?
