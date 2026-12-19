# Viewer–server API

The viewer talks to the server over HTTP: JSON for metadata and edits, raw binary for per-point data. Request and response types are Rust structs with `#[derive(TS)]`. `cargo test` writes them to [`web/src/api-types`](../web/src/api-types), and the viewer imports only those, so a change on one side fails to compile on the other. This document covers what the types can't: the endpoints, the binary formats, and the edit rules.

Every error response is an [`ErrorBody`](../web/src/api-types/ErrorBody.ts) with status 4xx or 5xx.

## Plots and workspaces

The server keeps every opened plot in a workspace under `POINT_CLOUD_DATA_DIR` (default `%LOCALAPPDATA%\point-cloud-tool\plots`):

```text
<plotId>/
  source.laz     the original file, never modified
  plot.json      name, fingerprint, creation time, point count
  session.json   editing mode, selected field, review progress, class lists
  area.bin       the viewer's area, if it isolated part of the plot
  camera.json    where the viewer's camera was
  history.log    append-only edit log
  labels.json    where the file's labels came from, if its import said so
  history.before-compact.log   the edit log before it was last compacted
  edits.v1.log   the edit log of earlier versions, kept after moving it into history.log
```

### Areas and camera

The area is the part of the plot the viewer works on (Shift+H): it shows those points and fades the rest into context. It belongs to the plot, not to a field's transaction, so commits don't end it. The server keeps it with the camera position so a reload brings both back; [`PlotDetails`](../web/src/api-types/PlotDetails.ts) `areaPoints` (null without an area) and `camera` say what is stored. Neither is part of the edit history or of projects, and discarding all edits or compacting the log leaves them as they are, since point indices never change.

Areas can also be saved under a name to go back to. A saved area is a copy of the current area with the camera the viewer sends; `PlotDetails.areas` lists them as [`SavedArea`](../web/src/api-types/SavedArea.ts), oldest first. They live in the workspace's `areas` folder: `index.json` lists them, and `<id>.bin` holds each one's ranges in the format of `area.bin`. A plot keeps at most 200; names have 1 to 80 characters and no line breaks. Projects carry them (see below).

A saved area can be marked done for a field, such as when every instance in it is labeled. `SavedArea.done` maps field names to a [`DoneMark`](../web/src/api-types/DoneMark.ts): when it was marked, and `changed`, which turns true once a commit, undo, or redo changes that field's labels of a point in the area, or discarding all edits resets them. The mark stays until it is removed; marking the area done again clears `changed`. Replacing a saved area's points keeps its marks only when the new points are a subset of the old ones. Coverage is the union of the areas done for a field: [`Coverage`](../web/src/api-types/Coverage.ts) counts its points, and `…/left` returns the points outside it as ranges, to isolate the next chunk.

An area is sent as ranges: pairs of little-endian `u32`, the first point and the number of points, in increasing order. Ranges neither overlap nor touch and hold at least one point each, so every set of points has one encoding. Spatial cutouts are mostly long runs in record order, so this is smaller than a list of points. `area.bin` holds the ranges after the 8 bytes `PCTAREA1`. A damaged `area.bin` or `camera.json` is renamed to `*.damaged` when the plot opens, and the plot opens without it.

### Where the labels came from

Evaluating annotation errors needs to know what the annotators started from: labels a model predicted, or none. The tool can't tell from the file, so whoever writes a pre-labelled file puts `<file name>.labels.json` next to it, such as `plot_07.laz.labels.json`. Opening a library file, or the server's default file, copies it into the plot's folder as `labels.json`; an upload can send it as a `labels` part. The server checks it against the plot's fields and keeps the first one a plot gets: a later import of the same file doesn't replace it, so delete `labels.json` from the plot folder to change it. A file that doesn't fit fails the upload or the library open with `400` and the reason (the plot stays imported, so fixing the file and opening it again stores it); for the default file the server only logs the reason. Project files take no labels file, since they hold edited labels.

```json
{
  "v": 1,
  "fields": {
    "classification": { "producer": "model", "model": "tree-segmenter", "checkpoint": { "file": "epoch_120.pth", "sha256": "<64 hex digits>" } },
    "treeID": { "producer": "none" }
  }
}
```

`fields` names one or more fields of the file. `producer` is `model` (with the model's name, and optionally the checkpoint file and its SHA-256) or `none`, for a field that starts without labels. Unknown keys are refused, and the file may have at most 64 KB. See `src/labels.rs`.

### Library

The library lists LAS/LAZ files in folders without importing them (see `src/library.rs`). The folders come from `<data>/library.json` (`<data>` is the folder that holds `plots`) and `POINT_CLOUD_LIBRARY`. The server reads only each file's header for the list and computes fingerprints on a background thread, cached in `<data>/library-index.json` by path, size and change time; `indexing` in the list is true until all are known. A library file matches a workspace when their fingerprints match. Requests name library files by the `key` from the list, never by path, so the server opens only files it found. A `manifest.json` in a library folder gives collection names, descriptions and class names, which `PlotDetails.classNames` passes on. A project of the plot keeps these names in `project.json` (`classNames`), so it shows them where the library isn't; the library's names win where both exist, and saving the session without `classNames` keeps the stored ones. A `<name>.tutorial.json` next to a library file (written by `tutorial/build_scene.py`) marks it as the tutorial: `PlotEntry.tutorial` is true in the list, and `PlotDetails.tutorial` carries the file's contents, the point ranges and checks the viewer's checklist reads.

The plot ID is the first 16 hex characters of the SHA-256 fingerprint of the LAZ, so importing the same file again resumes its workspace (`resumed: true`). Importing a `.pctproject` uses its embedded `cloud.laz` and starts the session from its `project.json`. A project with saved areas also holds `areas.json` (the list of [`SavedArea`](../web/src/api-types/SavedArea.ts)) and `areas/<id>.bin` for each; importing it checks them against the cloud and keeps them. Projects without saved areas leave these entries out, so earlier versions still open them. The server keeps one plot in memory and loads another one on its first request.

| Method and path | Response |
|---|---|
| `GET /api/plots` | [`PlotList`](../web/src/api-types/PlotList.ts): library files matched to their workspaces, then the other workspaces, most recently changed first. `?rescan=true` reads the library folders again |
| `POST /api/library/open` | Body: [`OpenLibraryPlot`](../web/src/api-types/OpenLibraryPlot.ts) JSON with a library `key` from the list. Creates the file's workspace on first use. [`PlotDetails`](../web/src/api-types/PlotDetails.ts) |
| `PUT /api/library/folders` | Body: [`LibraryFolders`](../web/src/api-types/LibraryFolders.ts) JSON with full folder paths. 204, or 400 for a missing or relative folder |
| `POST /api/plots` | Upload one `file` part (`.las`, `.laz`, or `.pctproject`), and for a LAS or LAZ file optionally a `labels` part (see [Where the labels came from](#where-the-labels-came-from)). [`PlotDetails`](../web/src/api-types/PlotDetails.ts) |
| `GET /api/plots/{id}` | [`PlotDetails`](../web/src/api-types/PlotDetails.ts), including the edit history |
| `DELETE /api/plots/{id}` | 204. Deletes the workspace |
| `PUT /api/plots/{id}/session` | Body: [`ProjectManifest`](../web/src/api-types/ProjectManifest.ts) JSON. 204. Last write wins |
| `GET /api/plots/{id}/area` | The viewer's area as ranges (see [Areas and camera](#areas-and-camera)), `no-store`. 404 while it works on the whole plot |
| `PUT /api/plots/{id}/area` | Body: the area as ranges. 204, or 400 for ranges that aren't canonical or name a point the plot doesn't have. Last write wins |
| `DELETE /api/plots/{id}/area` | 204. The viewer works on the whole plot again |
| `PUT /api/plots/{id}/camera` | Body: [`CameraView`](../web/src/api-types/CameraView.ts) JSON. 204. Last write wins |
| `POST /api/plots/{id}/areas` | Body: [`SaveArea`](../web/src/api-types/SaveArea.ts) JSON, a name and the camera. Saves a copy of the stored area (`PUT …/area` first). 201 with the [`SavedArea`](../web/src/api-types/SavedArea.ts); 400 for an invalid name or camera, 409 without an area or with 200 saved areas |
| `GET /api/plots/{id}/areas/{area}` | The saved area as ranges, `no-store`. 404 for an unknown id |
| `PUT /api/plots/{id}/areas/{area}` | Body: [`SaveArea`](../web/src/api-types/SaveArea.ts) JSON. Replaces the saved area's points with the stored area, and its name and camera; keeps its id and `createdAt`. [`SavedArea`](../web/src/api-types/SavedArea.ts); 404, 409 as for `POST` |
| `PATCH /api/plots/{id}/areas/{area}` | Body: [`RenameArea`](../web/src/api-types/RenameArea.ts) JSON. Renames it. [`SavedArea`](../web/src/api-types/SavedArea.ts) |
| `GET /api/plots/{id}/areas` | The saved areas, as in `PlotDetails.areas`, `no-store`. The viewer reloads them after commits to see `changed` marks |
| `DELETE /api/plots/{id}/areas/{area}` | 204. The points keep their labels; only the saved area goes |
| `PUT /api/plots/{id}/areas/{area}/done/{field}` | Marks the saved area done for field index `{field}`, or confirms it again, clearing `changed`. [`SavedArea`](../web/src/api-types/SavedArea.ts); 404 for an unknown area or field |
| `DELETE /api/plots/{id}/areas/{area}/done/{field}` | Removes the mark. [`SavedArea`](../web/src/api-types/SavedArea.ts) |
| `GET /api/plots/{id}/fields/{field}/coverage` | [`Coverage`](../web/src/api-types/Coverage.ts): the points in areas done for the field, of all points, and how many areas are done, `no-store` |
| `GET /api/plots/{id}/fields/{field}/left` | The points in no area done for the field, as ranges, `no-store`; empty when every point is in one |
| `GET /api/plots/{id}/export.laz` | The original LAZ with all edits applied |
| `GET /api/plots/{id}/project.pctproject` | A project: the edited LAZ, the session, and the saved areas |

### Segment

The Segment tool's requests go to the server, which passes them to the SNAP service (`sam/service.py`, see [sam/README.md](../sam/README.md)) at `POINT_CLOUD_SAM_URL`, else `http://127.0.0.1:{POINT_CLOUD_SAM_PORT}`, else the server's port + 100. The first request for a plot sends the service its positions; the service holds one plot. It prepares the plot in the background (it runs the model's backbone over all of it, tile by tile), so clicks only need the model's small decoder.

| Method and path | Response |
|---|---|
| `GET /api/segment/status` | [`SegmentStatus`](../web/src/api-types/SegmentStatus.ts): `ready` when the service answers, with its GPU; `starting` while the service the server started loads; `off` otherwise, with why (not set up, `POINT_CLOUD_SAM=off`, stopped, or the service at `POINT_CLOUD_SAM_URL` doesn't answer). The viewer asks when it starts, every 2 s while starting, and when Segment is turned on while not ready |
| `POST /api/plots/{id}/segment/map` | Body: [`SegmentMapRequest`](../web/src/api-types/SegmentMapRequest.ts) JSON, the scan type. Starts preparing the plot unless the service is already, and answers the progress as [`SegmentMap`](../web/src/api-types/SegmentMap.ts): the state, tiles done, and why it failed. Asking again doesn't restart a failed plot; a click does. The viewer asks when a plot opens while the service is ready, and then every second until the plot is ready. 502 when the service fails, 503 when it isn't running |
| `POST /api/plots/{id}/segment` | Body: [`SegmentRequest`](../web/src/api-types/SegmentRequest.ts) JSON: every click on one object as point indices, and the scan type. `u32` indices of the object's points, with [`SegmentInfo`](../web/src/api-types/SegmentInfo.ts) JSON in the `x-segment-info` header. A click before the plot is prepared waits for its part. 400 for invalid clicks, clicks too far apart for one window, or when another plot or scan type took this one's place meanwhile; 502 when the service fails or the plot couldn't be prepared (the message says why), 503 when it isn't running |

`SegmentInfo.model` names the checkpoint that computed the mask: its file name and SHA-256. The service computes the hash when it loads the checkpoint and caches it in `<checkpoint>.sha256.json`, by size and change time. The viewer records it with each Segment step of an edit's source.

## Per-point data

All binary data is little-endian and in the record order of the original file. Responses are compressed with gzip or zstd when the browser accepts it.

| Method and path | Format | Caching |
|---|---|---|
| `GET …/positions` | `f32` x, y, z per point, relative to the center of the file's bounds | immutable |
| `GET …/rgb` | `u8` r, g, b per point | immutable |
| `GET …/fields/{f}/colors?categorical=false` | `u8` r, g, b per point: a gradient over the field's values | immutable |
| `GET …/fields/{f}/colors?categorical=true` | `u8` r, g, b per point: one color per current label | `no-store` |
| `GET …/fields/{f}/groups` | `u32` group per point. Group 0 means no label; group `g` is `labels[g - 1]` of the label table. The `x-edit-seq` header holds the edit `seq` it reflects | `no-store` |
| `GET …/fields/{f}/labels` | [`LabelTable`](../web/src/api-types/LabelTable.ts) JSON: the labels in group order with their current point counts | `no-store` |
| `GET …/fields/{f}/free-label` | [`FreeLabels`](../web/src/api-types/FreeLabels.ts) JSON: the next unused label and the unassigned value. Only for integer LAS Extra Bytes fields | `no-store` |

"Immutable" responses use `Cache-Control: private, max-age=31536000, immutable`. That is safe because the plot ID is derived from the file's contents.

Groups and labels include all stored edits. Labels created by edits are appended to the table after the file's own labels.

## Edits

Each field has its own history: its commits and its open transaction. A **commit** is a set of changes of one field made together; undo and redo move over whole commits of that field, whatever happened in other fields since. Every commit keeps the points it changed with their labels before and after, so undoing it doesn't depend on the tool that made it. `PlotDetails.history` holds a [`HistoryInfo`](../web/src/api-types/HistoryInfo.ts) for each field with commits or an open transaction. It lists the field's commits, oldest first: the first `head` are applied, the rest can be redone. A commit's ID is the `seq` of the edit that made it. All fields share one edit log and one `seq`.

Commits are usually made through a **transaction**: `step`s change labels right away and are kept as the transaction's steps, `back` and `forward` move over them, and `commit` turns the applied steps into one commit with their net change: the points whose labels differ from before the first step, one change per field and label after. A point changed and changed back drops out, and a transaction that changes nothing adds no commit. `discard` takes back the applied steps instead. `HistoryInfo.transaction` lists the open transaction's steps (as [`CommitInfo`](../web/src/api-types/CommitInfo.ts), the ID being the step's `seq`) and its `cursor`, the number applied; it is `null` without one. Each field can have an open transaction at the same time. While a field's transaction is open, `undo` and `redo` of that field are refused.

`POST /api/plots/{id}/edits` takes a multipart form:

- `op`: an [`EditOperation`](../web/src/api-types/EditOperation.ts) as JSON.
- Every edit belongs to one field. An edit with `changes` changes one field; the others name it in `field`. Logs from before histories were kept per field leave `field` out; the server then finds it from the commit or step the edit names, or the only open transaction.
- `points`: for an edit with `changes` only, the points of its assignments one after another, as `u32`. Each assignment takes the next `count` points, which must be strictly increasing. With a `source` that has selection steps, the points of its steps follow (see [Edit sources](#edit-sources)).

| `kind` | Other fields | Effect |
|---|---|---|
| `step` | `message`, `changes` | Applies the [`Assignment`](../web/src/api-types/Assignment.ts)s in order as the next step of the open transaction, opening one if needed. Steps that could be applied again are dropped |
| `back` | `step` | Takes back the latest applied step, which must have this ID |
| `forward` | `step` | Applies the next step again, which must have this ID |
| `commit` | `message` | Commits the open transaction. Commits that could be redone are dropped |
| `commit` | `message`, `changes` | Without an open transaction: applies the assignments and commits them at once |
| `discard` | | Takes back the applied steps and closes the transaction |
| `undo` | `commit` | Undoes the latest applied commit, which must have this ID |
| `redo` | `commit` | Redoes the next commit, which must have this ID |
| `name` | `commit`, `message` | Names a commit of the field as a checkpoint, at most 200 characters; an empty `message` removes the name. Changes no labels and is allowed while a transaction is open. [`CommitInfo`](../web/src/api-types/CommitInfo.ts) `name` carries it |

An assignment's `to` is `{ "label": "21" }` or `"unassigned"`. Operations name labels as strings, never as group numbers, so 64-bit labels stay exact and the viewer's group numbering doesn't matter. A label the field doesn't have yet is created if the field is an integer LAS Extra Bytes field and the value is in range (as for Split); a later assignment of the same commit finds it. `"unassigned"` is only for integer LAS Extra Bytes fields.

Points that already have the destination label are left out. A step or commit that changes nothing adds no history. These rules match the viewer, so both keep the same history. Undo and redo name their commit, and back and forward their step, so a viewer that has a different history is refused instead of undoing the wrong edit.

**Order:** `seq` counts edits per plot, starting at 1. [`PlotDetails`](../web/src/api-types/PlotDetails.ts) `editSeq` is the last stored one.

- `seq = last + 1`: the edit is written to the log, then applied. Response: [`EditAccepted`](../web/src/api-types/EditAccepted.ts).
- `seq ≤ last`, and the same operation and points as the stored edit with that `seq`: already applied. The server answers the same way, so resending after a lost response is harmless.
- `seq ≤ last` with a different operation or points: `409` with `expectedSeq`. Another viewer, such as a second tab on the same plot, stored that `seq` first.
- `seq > last + 1`: `409` with `expectedSeq`.
- An invalid edit: `400`. The viewer reloads the plot after a `400` or `409`.

### Edit sources

To evaluate a model of annotation errors against the errors annotators make, the log records how each edit was made. Every operation the viewer sends carries an [`EditSource`](../web/src/api-types/EditSource.ts) in `source`: the format version `v` (1), the viewer's clock `at`, and a random `session` per page load. Each plot has one annotator, so the viewer sends no annotator code; the optional `annotator` field is still read, since logs written before may carry it. A `step`, or a `commit` with `changes`, adds:

- `tool`: the kind of edit (`class`, `move`, `split`, `unassign`, `merge`, `revert`).
- `selected`: how many points the selection it was made with held. The points it changed are among them; points the annotator missed are what ground truth shows, which the log can't.
- `steps`: how that selection came about, oldest first, since it was last empty or replaced. Each [`SelectionStep`](../web/src/api-types/SelectionStep.ts) has its `kind`, `mode` (`replace`, `add`, `subtract`), `start` and `end` time, how many points it `added` to and `removed` from the selection, and for steps made in the view, the `view` it selected through ([`StepView`](../web/src/api-types/StepView.ts): camera, view-projection matrix, view size, field of view, near and far plane) and the `context` then. By kind:
  - `snap`: a Segment object: its `clicks` (point and position, in order), the scan `domain`, the last mask's `score`, and the checkpoint `model` when the service reports it. Clicks are positive only.
  - `lasso`: the polygon's `corners` in CSS pixels of the view.
  - `brush`: each dab's centre and radius in CSS pixels, in order.
  - `instance`: every point of one label (`field`, `label`) in the area, as Merge or the Wand selects it. With `gap` and `seed`, only the part of the label connected to point `seed` across gaps up to about `gap` metres, as the Wand selects it when it takes the connected part.
  - `commit`: Revert selected the points of commit `commit`.
  - `other`: a change no tool explains, such as `reason: "restored"` when back, forward, or undo of the area put an earlier selection back and the points differ from when it was made.
- `context`: what the lasso and the brush could select ([`SelectionContext`](../web/src/api-types/SelectionContext.ts)): how many points, the depth limit, points hidden with H or Shift+H, hidden classes, the instance in focus, the area with its saved name and whether extend mode was on, and the height slice (`height`: `min` and `max` in metres above the plot's lowest point, the lowest z among its points, or with `ground: true`, above the ground under each point as the viewer estimates it; absent in logs written before it, and when no slice was set).

After the points of the edit's assignments, the `points` part holds each step's added points, then its removed points, every run sorted ascending. Starting from nothing and taking each step as (selection − removed) ∪ added gives the selection the edit was made with. The server stores the source as the JSON that arrived, after checking it against `EditSource`, the step point counts, and the point count of the plot. A source that doesn't fit is dropped with its step points and the server logs why; the edit is never refused because of its source. Applying and replaying edits ignore sources, so logs from before them and with them read the same. `scripts/edit_log.py` reads the log for evaluations.

`DELETE /api/plots/{id}/edits` empties the log and returns the plot to the original file. The `seq` starts at 1 again.

`POST /api/plots/{id}/compact` rewrites the log with only what the current state needs: per field, its commits (with the undone ones undone again), their checkpoint names, and the open transaction's steps (with the ones moved back moved back again). Discarded transactions, commits dropped by a later commit, and moves back and forth leave no trace. Before it replaces the log, the server replays the new one and checks that it gives the same labels and histories, compared by label text; otherwise the log stays as it was and the response is `500`. The old log is kept as `history.before-compact.log`, replacing an earlier one. Response: [`CompactResult`](../web/src/api-types/CompactResult.ts), the log's size before and after in bytes. Commits, steps, and `seq` are numbered anew, and labels that only edits without a trace had created are gone, so group numbers can change too: viewers must reload the plot. Reverting a commit needs no operation of its own: the viewer sends the labels before it as a new commit.

Compacting drops what evaluations need: discarded transactions and undone edits are annotation errors too. Once any operation in a plot's log has a `source`, the server refuses to compact it with `400`, and `PlotDetails.compactable` is false; the viewer turns the menu item off.

### Changes of a commit

`GET /api/plots/{id}/commits/{commit}` returns what a commit, or a step of the open transaction, changed, so the viewer can undo and redo commits and steps made before it opened the plot. All values are little-endian `u32`, and the response is `no-store`:

```text
C                 number of changes
then per change:
  field
  group after     the group every point of the change got
  N               number of points
  N points        increasing
  N groups before
```

Groups are numbered as in `…/groups`. Labels are never removed, so a group keeps its label after undo; only compacting the log can renumber them.

### Log format

`history.log` starts with the 8 bytes `PCTLOG02`, followed by a sequence of records:

```text
u32  header length H
H    EditOperation as JSON, with the server's `time` for commits and steps
u32  points length P (bytes)
P    points as u32: the assignments' points, then the source's step points
```

Opening a plot replays the log from the original file, including undo and redo, so the history and an open transaction survive a server restart. A record cut short by a crash is dropped when the plot opens. A complete record the server can't read stops the plot from opening instead, so a log is never cut at a record another version wrote.

Earlier versions wrote `edits.log`, with one assignment per record and undo and redo per field. When a plot without `history.log` opens, the server replays that log and turns each assignment still in effect into one commit, in log order. It checks that this gives the same labels, writes `history.log`, and renames `edits.log` to `edits.v1.log`. Edits that were undone, and could only have been redone, are not carried over. A server of an earlier version finds no `edits.log` afterwards and shows the original labels; an `edits.log` it writes is set aside as `edits.v1-2.log` the next time the plot opens here.
