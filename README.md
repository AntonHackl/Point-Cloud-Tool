# Point Cloud Tool

Local browser viewer for inspecting LAS and LAZ point clouds. Colors and instance selection are independent, so you can select an instance while looking at RGB or any other scalar field.

## Download for Windows

Download the zip from the latest [release](https://github.com/AntonHackl/Point-Cloud-Tool/releases), unzip it and double-click `point-cloud-tool.exe`. The viewer opens in the browser; `README.txt` in the zip explains the rest. Nothing else needs to be installed. The Segment tool isn't included, because SNAP needs an NVIDIA GPU and a Python setup (see [sam/README.md](sam/README.md)).

## Build and run on Windows

Install the stable MSVC Rust toolchain with [rustup](https://rustup.rs/), Visual Studio C++ Build Tools with a Windows SDK, Node.js 22.12 or newer, and pnpm 11.25.0 (`npm install --global pnpm@11.25.0`). From the repository root run:

```powershell
pnpm --dir web install --frozen-lockfile
pnpm --dir web build
cargo run --release
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) in a browser with WebGL 2. Click the plot name at the top left or press **Ctrl+O** to choose a plot (see [Plots](#plots)), or drop a LAS/LAZ or `.pctproject` file on the window. Drag or middle-drag to orbit, right-drag to pan, and scroll to zoom. The middle button orbits in every tool. The line at the bottom of the view shows what the mouse and keys do at the moment.

After building, you can also double-click target/release/point-cloud-tool.exe in Explorer. Keep its terminal open while using the viewer.

### Graphics card

The viewer draws in the browser, so the browser's GPU sets the speed, not the server's. Add `?debug` to the URL, such as `http://127.0.0.1:3000/?debug`, to show the GPU in use and the frame rate while the view moves. The viewer asks for the faster GPU, but on laptops with two GPUs browsers often keep using the integrated one. To use the dedicated GPU on Windows, open **Settings → System → Display → Graphics**, add the browser, choose **Options**, select **High performance**, and restart the browser. In Chrome and Edge, `chrome://gpu` and `edge://gpu` show the GPU as well. When the browser draws without hardware acceleration, the viewer shows a warning: turn on **Use graphics acceleration when available** in the browser's system settings.

The server keeps each plot in a workspace on the server, in `%LOCALAPPDATA%\point-cloud-tool\plots` (set `POINT_CLOUD_DATA_DIR` to use another folder). A workspace holds the original file, the editing session, and the history of every edit. Edits are stored on the server as you make them, so a refresh, a closed tab, or a server restart loses nothing. Importing the same file again opens its workspace with your earlier work; use **⋯ → Discard all edits…** to return to the original labels. The edit log keeps everything you ever did, including discarded and undone work; **⋯ → Compact edit log…** rewrites it with only the commits, checkpoints, and open edits that matter now, so the plot opens faster. It checks that nothing changes before it replaces the log, and keeps the old log as `history.before-compact.log` in the workspace. The top bar shows whether all changes are saved, and the browser asks before leaving the page while one is still on its way. See [docs/api.md](docs/api.md) for the API.

The viewer opens the plot you used last in this browser. Set `POINT_CLOUD_DEFAULT_FILE` to a LAS/LAZ or project file to open that one when the browser has none yet. Otherwise the first start shows **Start the tutorial** when the library has a tutorial plot.

### Tutorial

The tutorial is a small scene of a street and a wood that a model labelled, with mistakes to fix (see [tutorial/README.md](tutorial/README.md) for how it is built). **Start the tutorial** on the start screen, in the **?** overlay, or *Help: start the tutorial* in **Ctrl+K** opens it. A checklist at the top of the left panel shows one step at a time, with its keys; it ticks a step off by itself once the labels are right or once you did what it asks, such as rotating the view. **Skip this step** moves on, **Hide** folds the list, and **Restart** discards all edits to the plot and starts again. The browser keeps the progress, so a reload resumes where you were. The last step asks a few questions about the tool; please send your answers to whoever gave it to you.

**?** shows every key and what the mouse does. The list comes from the same registry as the keys themselves, so it always matches.

### Plots

**Ctrl+O** (or the plot name at the top left) opens the plot list. It shows every LAS/LAZ file in the *library folders* as a tree of collections and their subfolders (for example **for-instance** → **NIBIO**), plus files you uploaded. **Recent** at the top lists the plots you worked on last. Groups start folded: click one, or choose it with the arrow keys and press **→** or **Enter**, to open it; **←** folds it again. The list remembers which groups you opened. Typing searches all plots by name or collection; **Enter** opens the chosen plot.

- A dot shows each plot's state: empty for not opened yet, grey for opened, orange for edited. The right column says when it last changed.
- A library file is copied into its workspace the first time you open it, so the file itself is never changed. Files with the same content share one workspace; the list says "same file as …".
- **✕** on a row removes your work on that plot (edits, review progress, class lists). A library file stays in the list and opens fresh; an uploaded file disappears. The plot that is open can't be removed; use **⋯ → Discard all edits…** for it.
- **Folders…** in the list, or **⋯ → Library folders…**, sets the library folders, one full path per line. They are stored in `library.json` next to the plots folder and shared by every checkout. `POINT_CLOUD_LIBRARY` adds folders (separated by `;`) that the viewer can't remove.
- **Add files…**, **⋯ → Open file…**, or dropping a file on the window uploads it. Uploads that aren't in a library folder appear under **Uploaded**.

A library folder can hold a `manifest.json` that names its subfolders and their classes. The list then shows the collection's name and description, and the class names replace the standard LAS names for `classification` until you save your own class list:

```json
{ "lautx": { "name": "LAUTx", "domain": "forest, handheld scanner", "licence": "CC BY 4.0",
             "classification": { "2": "non-tree", "3": "unlabelled", "4": "tree" },
             "unassigned": { "instance_id": 0 } } }
```

`unassigned` names, per integer field, the label of points that belong to no instance, such as ground points with instance 0. Those points show as unassigned, can't be selected as an instance, and stay out of review and the neighbour list. A file that declares a no-data value for the field in its Extra Bytes keeps its own, and an exported LAZ declares the value, so it reads the same without the manifest.

### Editing

The tabs at the top switch between **Semantic** mode (class fields such as `classification`) and **Instances** mode (instance fields such as `instance_id`); the list next to them picks the field. Points are colored by the labels of that field, so every edit shows right away. **Colors** at the top right of the view picks another coloring, such as intensity or RGB, and **C** switches between it and the labels.

Press **X** or choose **Lasso** and left-click the corners of a polygon. It selects the points inside, through the depth of the view. To finish, double-click, press **Enter**, choose **Finish**, or click the first corner again; the cursor snaps to it when close. **Backspace** removes the last corner, and a right-click without dragging or **Esc** cancels the polygon and keeps the selection as it was. While a polygon is half drawn the view stays still, because its corners are fixed on screen. Between polygons the Lasso tool stays on: scroll zooms, right-drag pans, and middle-drag rotates. Hold **Shift** at the first corner to add to the selection, or **Ctrl** to remove from it; the outline turns green or orange. Shift+click or Ctrl+click also starts such a polygon from the normal view.

Selected points keep their own colors, tinted pink, and the rest of the plot is dimmed while anything is selected, so the labels and the shape inside the selection stay readable. Hold **V** to see the plain colors without the selection marked.

Press **B** or choose **Brush** to paint the selection instead. Left-drag selects the points under the circle, through the depth of the view, and every stroke adds to the selection; **Ctrl**+drag erases. To change the size, use **Shift+scroll**, the **Size** slider next to the Brush button, or **[** and **]** (also **-** and **+**). The size is in screen pixels, shows next to the cursor while it changes, and is remembered. The view stays still during a stroke; between strokes, navigation works as in the Lasso tool. **Esc** clears the selection first, then leaves the tool. Like the lasso, the brush only takes visible points, so hide what is in front first.

Press **S** or choose **Segment** to select whole objects with a click. The [SNAP](https://github.com/neu-3dvi/SNAP) model finds the object under the click, and the selection shows it; it works best on compact objects such as cars, poles, signs, bins and furniture, and poorly on trees (see [sam/README.md](sam/README.md)). If parts are missing, click them: each click adds to the same object and the whole object is computed again. **Enter** finishes the object, so the next click starts a new one; **Backspace** takes back the last click, and **Esc** takes the object back out of the selection. As with the lasso, the first click replaces the selection, **Shift**+click adds an object, and **Ctrl**+click removes one. SNAP can't remove points, so fix extra points with the Lasso or Brush. Dragging rotates as in the normal view. **Scan** next to the button tells SNAP what kind of scan it sees: **Outdoor** for street, terrain and forest scans from the ground or a drone, **Indoor** for rooms, **Aerial** for airborne scans of large areas. When a plot opens, SNAP prepares it in the background, from the centre outwards: a few seconds for a street section or a room, 10–50 s for a dense forest plot. The tool's hint shows the progress ("preparing 6 / 12"), and you can keep working meanwhile. Once the plot is prepared, a click takes a fraction of a second. A click before then waits for its part of the plot, a few seconds, and the next click on the object adds what was prepared since. SNAP looks at a window of about 10–40 m around an object's clicks, so a very large object can be cut off at its edge. With `?debug` in the URL, while the Segment tool is on, blue boxes show the prepared parts and a yellow box the window. If the plot doesn't fit in memory, a message says so. The Segment tool needs the SNAP service, a separate program that runs the model on the graphics card. Set it up once as described in [sam/README.md](sam/README.md); from then on the server starts it and stops it again (set `POINT_CLOUD_SAM=off` to run the server without it). It takes about 10 seconds to load after the server starts.

To keep the lasso and brush from reaching through to the back of the plot, pull in **Depth** next to the Lasso and Brush buttons, or use **Alt+scroll** in either tool (up brings the limit closer). Points farther from the camera than the limit are not drawn and not selected while the tool is on. The slider starts at the camera's far plane, which limits nothing; its range runs to the far side of the plot from where the camera stands. Leaving the tool shows everything again and keeps the limit for next time; opening another plot resets it. **Depth limit: off** in the command search removes it.

The crosshair marks where the view looks for the orbit pivot. When both mouse buttons are held, the most recently pressed button controls navigation. **Esc** steps back: it cancels a polygon, then a move, takes back a Segment object, leaves the Lasso, Brush or Segment tool, clears the selection, stops extending or cutting the area, ends the focus, shows hidden points again, and then deselects the class or instance. It never ends the isolation, so the area stays until you end it yourself.

**Ctrl+K** (or **Commands** in the top bar) searches every action that can run at the moment, with its key; **?** lists all keys at once: edits, view and file actions, classes to assign or show, neighbours to move to, instances to go to, colorings, fields, and plots. Type a few letters, pick with the arrow keys, and press **Enter**.

### Seeing what you edit

The eye in front of each class hides or shows it. **Only**, which appears when you point at a class, shows just that class; click it again to show all. **Show all** and **Hide all** sit above the list. In Instances mode, the same controls appear under **Classes** in the left panel, for the class field last used in Semantic mode. Hidden points can't be clicked or selected, and the lasso drops them from the selection.

**H** hides the selected points, for example a crown that covers a stem. Press **H** again once nothing is selected to bring them back, selected again. While points are hidden this way, a chip at the top of the view shows how many, with **Show all** to bring them back; **Esc** does the same once nothing is selected. To hide everything except the selection, search for *Hide everything except the selection* with **Ctrl+K**.

**Shift+H** (**Isolate** in the bar at the bottom) works on the selection alone: everything else disappears, so nothing blocks the view. The rest of the cloud comes back as context, faded to dark, faint colors, whenever you need to see where you are: hold **G** to show it while the key is down, or tap **G** (or **Context** in the chip at the top) to keep it on until you tap again. With the context on, the chip offers a slider for how faded it is. For example, lasso one tree from above, press **Shift+H**, edit it from any angle, and hold **G** to check it against its neighbours. Context points can't be selected, clicked, or edited, and the view doesn't orbit around them. The isolated points are the area you work in. Shift+H with another selection narrows the area to it. To take points out, select them and press **R** (**Cut** in the bar at the bottom), or press **R** with nothing selected to cut with every lasso or brush stroke until you press **R** or **Esc** again; the cut points fade into the context. **R** works without an isolated area too: it cuts the selection away and makes the rest of the cloud the area, which is handy to remove what is in the way, such as a crown above a stem. To add points, press **E** (**Extend**): the context shows, easier to see, until you stop extending, and every lasso or brush stroke adds what it picks up to the area; press **E** or **Esc** to stop. **F** frames the area when nothing is selected. Refining the area with lassos from several sides gives a 3D cutout to work in, such as a stretch of street without the trees above it: isolate a rough lasso from above, then turn the view and cut away what doesn't belong. To come back to an area later, save it: **Areas → Save area…** (in the bar at the top right, or *Save the area under a name* in **Ctrl+K**) keeps the area and the camera under a name, such as "NE corner". **Areas** and **Ctrl+K** list the saved areas; choosing one isolates it again with its view, and **Ctrl+Z** returns to where you were. The chip at the top shows the saved area's name, with *(changed)* once you narrow, extend, or cut it; **Areas → Update** then saves the changes into it. **A** switches between the area and the whole plot, and back to the same area and view. Saved areas can be renamed and deleted in the **Areas** menu, and they go into saved projects. To work through a plot chunk by chunk, mark areas done: the ✓ in front of an area in the **Areas** menu marks it done for the field you edit, so classes and instances are tracked apart. **Shift+A** marks the current saved area done and goes to the next one that isn't. The top of the menu shows how much of the plot the done areas cover; **Isolate what’s left** makes every point outside them the area, to cut the next chunk from, and **Show what’s left** highlights those points. A later change of labels in a done area doesn't unmark it: the menu and the chip say *changed* until you click ✓ to confirm it is still done. The area belongs to the plot, not to an edit: it stays through commits and discards and when you switch mode or field, and the server keeps it with the camera position, so a reload or reopening the plot brings both back. Changes of the area have their own history and open no edit; **Ctrl+Z** and **Ctrl+Y** move through them and the edits together, taking back whichever came last. **Shift+H** with nothing selected or **End** in the chip at the top shows the whole cloud again; **Ctrl+Z** right after brings the area back.

In Instances mode, **I** or **Focus** cycles the focus on the selected instance: **Neighbours** shows it together with every instance that has a point within 1 m of one of its points, shown whole, as in Segfix. Unassigned points within 1 m show too; **Isolated** shows only the instance; a third press shows everything again. The focus follows the instance you click, and review starts every instance in Neighbours. Hidden classes, hidden points, and the focus combine.

**F** frames the selection, else the instance in focus or the selected class or instance. **Top** looks straight down and **Side** looks horizontally from the current side. **Point size** sets the size of the points, from 1 to 10 pixels; the browser remembers it. The command search also has **Points: smaller** and **Points: larger**. **EDL** turns on eye-dome lighting, which darkens points where the depth jumps, so trunks, branches and the outline of the plot stand out. **SSAO** turns on ambient occlusion, which darkens hollows such as where stems meet the ground or the inside of a crown; EDL and SSAO can be combined. The arrow next to each opens its options: **Strength** sets how dark edges or hollows get, and for SSAO, **Radius** sets how far, in metres, it looks for hollows. All of these settings are remembered.

A click selects the class or instance of the point under it. Clicks find their point as the orbit pivot does, so a click between the points of a tree, or just beside it, still takes the tree; in Instances mode, unassigned points such as the ground count only when no instance is within 16 pixels of the click.

A bar with the fixes for the selection appears at the bottom of the view:

| Mode | With a lasso selection | Keys |
|---|---|---|
| Semantic | Assign one of the classes | the class's number key, or click the class in the bar or in the list |
| Instances | **Move to…**, then click the destination instance | **M** |
| Instances | **New instance** for the selected points | **N** |
| Instances | **Unassign** the selected points | **Delete** or **Backspace** |

In Instances mode, the left panel lists the **Neighbours** of the selected instance, nearest first: instances with a point within 1 m of its points, as in Segfix. With a lasso selection, the number keys **1**–**5** move the points to the five nearest neighbours, and the bar at the bottom offers the same; clicking a neighbour in the list does too. Without a selection, a click on a neighbour selects it. Misassigned points usually belong to a tree right next to them, so this is the quickest fix.

In Instances mode, click an instance without a lasso and choose **Merge into…** (**M**) to move all its points to the instance you click next. New instance and Unassign need an integer LAS Extra Bytes field.

### Edits and commits

Editing works like Git. The first lasso, brush stroke, or edit opens an **edit**, and a bar at the top of the view shows its steps and how many point labels it changes. Each lasso, brush stroke, and edit is a step. While the edit is open, **Ctrl+Z** and **Ctrl+Y** (or **Ctrl+Shift+Z**, and the arrows in the top bar) go back and forward over its steps, with the selection each step had, so you can try something, step back, and try again. Taking a new step after going back drops the steps you went back over. At the first step, Ctrl+Z does nothing.

**Commit** (**Ctrl+Enter**, or **Enter** in the message field) turns the edit into one change of the plot, with the message you typed or one made from its steps, clears the selection, and turns the Lasso, Brush or Segment tool off. **Discard** takes every step back. **Esc**, once nothing else is left to close, closes an edit that changed no labels. Hold **Shift** with an edit's key or button to commit at once: **Shift+1**–**0** for classes, **Shift+1**–**5** for neighbours, **Shift+N**, **Shift+Delete**, and **Shift+M**. **D** (**Show** in the edit bar) highlights the points the edit changes, larger and brighter, and turns the rest dark grey, like `git diff`; a point changed and changed back isn't highlighted.

Without an open edit, Ctrl+Z and Ctrl+Y undo and redo whole commits. Each field has its own history, so undo in Instances mode never takes back a class change, and the reverse: it takes back the latest commit of the field you edit, even one made before the page was reloaded, and pointing at the undo or redo button shows which it is. To undo a commit while an edit is open, commit or discard the edit first. Each field also has its own open edit: switching mode or field leaves it open, and switching back brings it back with its selection. The **History** button (clock) opens a drawer on the right with the steps of the field's open edit and its commits, newest first; click a row to go there, or point at a commit or an edit step to highlight the points it changed. Pointing at a commit also offers **Name**, to mark it as a checkpoint such as "after tree review" (it shows as a badge, and **Ctrl+K** lists checkpoints to go back to), and **Revert**, which takes back that one commit with a new commit while later commits stay: points a later commit changed again keep their newer labels, and the viewer says how many. A commit made after undoing drops the commits that could have been redone, so the viewer asks first if one of them is a checkpoint. The open edit's label changes are stored on the server, so they survive a reload; its selection steps don't, but the isolated area does (see [Seeing what you edit](#seeing-what-you-edit)). Use **Command** in place of **Ctrl** on macOS.

Choose **Edit classes…** in Semantic mode to name the classes of the current field, pick their colors, and give them number keys. Without a selection, a class key or a click on a class shows that class in the view. The viewer suggests standard LAS names for `classification` and keys 1–9 and 0 in label order until you save a list. Class lists belong to the field name, are stored in the project file, and can be exported as JSON and imported into other projects or plots.

### Files

Choose **⋯ → Save project** to download a `.pctproject` containing the edited point cloud, editing mode, selected edit field, instance review progress, class lists, and saved areas. The project is a ZIP with a complete `cloud.laz` stored without additional compression, a versioned `project.json`, and the saved areas, if any (see [docs/api.md](docs/api.md)). Earlier versions of this tool can't open a project with saved areas. Use it to move work to another server or share it. The project holds the edited labels, not the history, so undo starts fresh in a plot imported from it.

Choose **⋯ → Export LAZ** to download a regular `*_edited.laz` with the current assignments. The viewer writes each download to a new file. Waveform and COPC point edits are currently outside the export format support.

### Review

In Instances mode, the left panel shows the review queue of the instance field right away, with the whole cloud in view and nothing selected. **Start** (**Space**) goes to where the review stopped, or the first instance not reviewed yet; click a row to frame that instance instead. Each instance of the review shows in **Neighbours** focus. **Back** and **Skip** (**←** and **→**) browse the queue, and **Done → next** (**Space**) marks the instance reviewed and moves to the next unfinished one. Space works unless a text field or a button you reached with Tab has focus. The top bar shows how many instances are reviewed. Edits and history actions return affected instances to the unfinished queue. Review progress is saved on the server and stored in projects. Earlier LAZ exports with embedded review progress can still be opened.

The server binds to loopback and keeps one plot in memory; opening another plot replaces it. Points retain their original LAS record index. The viewer centers coordinates for rendering. Instance labels remain exact, including 64-bit integers, and points with a declared missing label cannot be selected as an instance.

## Development

Run `cargo run --release` at the repository root and `pnpm --dir web dev` in a second terminal for Vite hot reload. Use the localhost URL printed by Vite. The server and Vite read `POINT_CLOUD_PORT` (default 3000) and `POINT_CLOUD_WEB_PORT` (default 5173); `scripts/t3-worktree-setup.ps1` gives each git worktree its own pair, see [AGENTS.md](AGENTS.md). Run `cargo test` for server checks (it also regenerates the shared API types in `web/src/api-types`), `pnpm --dir web test` for viewer unit tests, and `pnpm --dir web build` for TypeScript and the production build.

### Releases

[`.github/workflows/release.yml`](.github/workflows/release.yml) builds the Windows zip: the server built with `POINT_CLOUD_RELEASE` set (it then opens the browser on start and keeps its window open after an error), `web/dist`, and [`packaging/windows/README.txt`](packaging/windows/README.txt). It runs on GitHub, not locally. Every push to main (a merged pull request) builds the zip and keeps it for a week as a build artifact, without a release. A tag such as `v0.1.0` on a commit of main makes a draft release with the zip; a tag on any other commit fails. To release: merge into main, then `git tag v0.1.0 origin/main` and `git push origin v0.1.0`, check the draft on GitHub and publish it. Example plots come from `samples.zip` in a release named `sample-data`, if it exists, and go into a `samples` folder next to the program, which the library lists. Only include data whose licence allows sharing it, and give its licence and source in the folder's `manifest.json`.

Without `POINT_CLOUD_PORT`, the server takes port 3000, or the next free one when another program has it. When the tool itself already runs at 3000, a second start opens the browser there and exits, so two servers never edit the same plots. `POINT_CLOUD_BROWSER=off` keeps a release build from opening the browser.

## Milestone 1 benchmark

Tested the 2,580,086-point sample in Chrome on Windows with Intel UHD Graphics at a 1150 × 750 browser viewport. In one run, the first view took 3.34 s, a short orbit averaged 48 animation frames per second, and two instance clicks took 113 ms and 54 ms to update the highlight. The Rust server peaked at 193 MiB of working set, and the largest individual Chrome process peaked at 290 MiB. These are process working-set measurements, not GPU memory measurements.

Keep the full plot in memory for this dataset. Recheck performance on larger plots and the lowest-spec annotator machine before adding spatial chunking.

