# Point Cloud Tool

Local browser viewer for inspecting LAS and LAZ point clouds. Colors and instance selection are independent, so you can select an instance while looking at RGB or any other scalar field.

## Build and run on Windows

Install the stable MSVC Rust toolchain with [rustup](https://rustup.rs/), Visual Studio C++ Build Tools with a Windows SDK, and Node.js 22.12 or newer. From the repository root run:

```powershell
npm.cmd ci --prefix web
npm.cmd run build --prefix web
cargo run --release
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) in a browser with WebGL 2. Use **Open file** to import LAS/LAZ or a `.pctproject`, or pick an earlier plot from the list next to it. Use **Color by** to inspect a scalar field and **Instance field** to select groups by label. Drag to orbit, right-drag to pan, and scroll to zoom.

After building, you can also double-click target/release/point-cloud-tool.exe in Explorer. Keep its terminal open while using the viewer.

### Graphics card

The viewer draws in the browser, so the browser's GPU sets the speed, not the server's. Add `?debug` to the URL, such as `http://127.0.0.1:3000/?debug`, to show the GPU in use and the frame rate while the view moves. The viewer asks for the faster GPU, but on laptops with two GPUs browsers often keep using the integrated one. To use the dedicated GPU on Windows, open **Settings → System → Display → Graphics**, add the browser, choose **Options**, select **High performance**, and restart the browser. In Chrome and Edge, `chrome://gpu` and `edge://gpu` show the GPU as well. When the browser draws without hardware acceleration, the viewer shows a warning: turn on **Use graphics acceleration when available** in the browser's system settings.

The server keeps each plot in a workspace on the server, in `%LOCALAPPDATA%\point-cloud-tool\plots` (set `POINT_CLOUD_DATA_DIR` to use another folder). A workspace holds the original file, the editing session, and a log of every edit. Edits are stored on the server as you make them, so a refresh, a closed tab, or a server restart loses nothing. Importing the same file again opens its workspace with your earlier work; use **Discard all edits…** to return to the original labels. The top bar shows whether all changes are saved, and the browser asks before leaving the page while one is still on its way. See [docs/api.md](docs/api.md) for the API.

On startup, the server imports `Documents/Uni/Spatial_Data_Analysis/for-instance/NIBIO/dev_plot.laz` from your Windows user profile as the default plot if the file exists. This is the working copy of `plot_22_annotated.laz`. Set `POINT_CLOUD_DEFAULT_FILE` before starting the server to use a different LAS/LAZ or project file. The viewer opens the plot you used last in this browser, or the default plot, and starts with **Color by** set to intensity and **Color scale** set to **Gradient**.

Turn on **Lasso** and left-click to place at least three vertices. The shaded area follows the cursor as you draw. Right-click or use **Finish** to select the points through the depth of the view. To limit the selection, click a point and enable **Active class only** or **Active instance only** in the corresponding mode. Turn off Lasso after finishing to orbit with the selection still visible, or use **Clear** to remove it.

Press **X** to toggle Lasso, **C** to clear the selection, or **A** to restrict the selection to the active class or instance. The crosshair in navigation mode marks where the viewer looks for the orbit pivot. When both mouse buttons are held, the most recently pressed button controls navigation.

The viewer opens recognized class fields in **Semantic** mode, using `classification` first when present. Choose a destination class from the list, finish a lasso, and click **Assign class**. Switch to **Instances** to edit an instance field such as `instance_id`. With a finished lasso selection, choose **Move to instance**, then click an existing destination instance in the view. **Undo** and **Redo** apply to the current edit field. You can also press **Ctrl+Z** and **Ctrl+Y** or **Ctrl+Shift+Z** (use **Command** in place of **Ctrl** on macOS).

Choose **Edit classes…** in Semantic mode to name the classes of the current field, pick their colors, and give them number keys. Press a class key to choose that class as the destination. The viewer suggests standard LAS names for `classification` and keys 1–9 and 0 in label order until you save a list. Class lists belong to the field name, are stored in the project file, and can be exported as JSON and imported into other projects or plots. When **Color by** shows the edited class field with **Categories**, the view uses the class colors and updates right after each edit.

If one instance contains two objects, select it, enable **Active instance only**, and lasso the points of the second object. Choose **Split into new instance** to give those points their own ID. Use **Unassign** for points that belong to no instance. Both actions support undo, redo, and LAZ export for integer LAS Extra Bytes instance fields.

Choose **Save Project** to download a `.pctproject` containing the edited point cloud, editing mode, selected edit field, instance review progress, and class lists. The project is a ZIP with a complete `cloud.laz` stored without additional compression and a versioned `project.json`. Use it to move work to another server or share it. Undo and redo in the viewer cover the edits since the plot was opened.

Choose **Export LAZ** to download a regular `*_edited.laz` with the current assignments. The viewer writes each download to a new file. Waveform and COPC point edits are currently outside the export format support.

In Instances mode, choose **Start review** to open the queue for the selected instance field. Click a row to frame the instance. **Previous** and **Next** browse the queue, and **Mark reviewed → Next** advances to the next unfinished instance. Press **Space** to do the same, unless a text field or a button you reached with Tab has focus. Edits and history actions return affected instances to the unfinished queue. Review progress is saved on the server and stored in projects. Earlier LAZ exports with embedded review progress can still be opened.

The server binds to loopback and keeps one plot in memory; opening another plot replaces it. Points retain their original LAS record index. The viewer centers coordinates for rendering. Instance labels remain exact, including 64-bit integers, and points with a declared missing label cannot be selected as an instance.

## Development

Run `cargo run --release` at the repository root and `npm.cmd run dev --prefix web` in a second terminal for Vite hot reload. Use the localhost URL printed by Vite. Run `cargo test` for server checks (it also regenerates the shared API types in `web/src/api-types`), `npm.cmd test --prefix web` for viewer unit tests, and `npm.cmd run build --prefix web` for TypeScript and the production build.

## Milestone 1 benchmark

Tested the 2,580,086-point sample in Chrome on Windows with Intel UHD Graphics at a 1150 × 750 browser viewport. In one run, the first view took 3.34 s, a short orbit averaged 48 animation frames per second, and two instance clicks took 113 ms and 54 ms to update the highlight. The Rust server peaked at 193 MiB of working set, and the largest individual Chrome process peaked at 290 MiB. These are process working-set measurements, not GPU memory measurements.

Keep the full plot in memory for this dataset. Recheck performance on larger plots and the lowest-spec annotator machine before adding spatial chunking.

