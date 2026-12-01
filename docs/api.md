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
  edits.log      append-only edit log
```

The plot ID is the first 16 hex characters of the SHA-256 fingerprint of the LAZ, so importing the same file again resumes its workspace (`resumed: true`). Importing a `.pctproject` uses its embedded `cloud.laz` and starts the session from its `project.json`. The server keeps one plot in memory and loads another one on its first request.

| Method and path | Response |
|---|---|
| `GET /api/plots` | [`PlotList`](../web/src/api-types/PlotList.ts), most recently changed first |
| `POST /api/plots` | Upload one `file` part (`.las`, `.laz`, or `.pctproject`). [`PlotDetails`](../web/src/api-types/PlotDetails.ts) |
| `GET /api/plots/{id}` | [`PlotDetails`](../web/src/api-types/PlotDetails.ts) |
| `DELETE /api/plots/{id}` | 204. Deletes the workspace |
| `PUT /api/plots/{id}/session` | Body: [`ProjectManifest`](../web/src/api-types/ProjectManifest.ts) JSON. 204. Last write wins |
| `GET /api/plots/{id}/export.laz` | The original LAZ with all edits applied |
| `GET /api/plots/{id}/project.pctproject` | A project: the edited LAZ and the session |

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

`POST /api/plots/{id}/edits` takes a multipart form:

- `op`: an [`EditOperation`](../web/src/api-types/EditOperation.ts) as JSON.
- `points`: for `assign` only, the point indices as `u32`, strictly increasing.

Operations name labels as strings, never as group numbers, so 64-bit labels stay exact and the viewer's group numbering doesn't matter.

| `kind` | `to` | Effect |
|---|---|---|
| `assign` | `{ "label": "21" }` | Gives the points this label. A label the field doesn't have yet is created if the field is an integer LAS Extra Bytes field and the value is in range (as for Split) |
| `assign` | `"unassigned"` | Marks the points as belonging to no instance. Only for integer LAS Extra Bytes fields |
| `undo`, `redo` | — | Undoes or redoes the last change of this field |

Points that already have the destination label are left out. An assignment that changes nothing adds no undo step. These rules match the viewer, so both keep the same undo history.

**Order:** `seq` counts edits per plot, starting at 1. [`PlotDetails`](../web/src/api-types/PlotDetails.ts) `editSeq` is the last stored one.

- `seq = last + 1`: the edit is written to the log, then applied. Response: [`EditAccepted`](../web/src/api-types/EditAccepted.ts).
- `seq ≤ last`: already applied. The server answers the same way, so resending after a lost response is harmless.
- `seq > last + 1`: `409` with `expectedSeq`.
- An invalid edit: `400`. The viewer then reloads the plot.

`DELETE /api/plots/{id}/edits` empties the log and returns the plot to the original file. The `seq` starts at 1 again.

### Log format

`edits.log` is a sequence of records:

```text
u32  header length H
H    EditOperation as JSON
u32  points length P (bytes)
P    points as u32
```

Opening a plot replays the log from the original file, including undo and redo, so the history survives a server restart. A record cut short by a crash is dropped when the plot opens.
