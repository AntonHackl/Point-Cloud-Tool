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
  history.log    append-only edit log
  history.before-compact.log   the edit log before it was last compacted
  edits.v1.log   the edit log of earlier versions, kept after moving it into history.log
```

The plot ID is the first 16 hex characters of the SHA-256 fingerprint of the LAZ, so importing the same file again resumes its workspace (`resumed: true`). Importing a `.pctproject` uses its embedded `cloud.laz` and starts the session from its `project.json`. The server keeps one plot in memory and loads another one on its first request.

| Method and path | Response |
|---|---|
| `GET /api/plots` | [`PlotList`](../web/src/api-types/PlotList.ts), most recently changed first |
| `POST /api/plots` | Upload one `file` part (`.las`, `.laz`, or `.pctproject`). [`PlotDetails`](../web/src/api-types/PlotDetails.ts) |
| `GET /api/plots/{id}` | [`PlotDetails`](../web/src/api-types/PlotDetails.ts), including the edit history |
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

Each field has its own history: its commits and its open transaction. A **commit** is a set of changes of one field made together; undo and redo move over whole commits of that field, whatever happened in other fields since. Every commit keeps the points it changed with their labels before and after, so undoing it doesn't depend on the tool that made it. `PlotDetails.history` holds a [`HistoryInfo`](../web/src/api-types/HistoryInfo.ts) for each field with commits or an open transaction. It lists the field's commits, oldest first: the first `head` are applied, the rest can be redone. A commit's ID is the `seq` of the edit that made it. All fields share one edit log and one `seq`.

Commits are usually made through a **transaction**: `step`s change labels right away and are kept as the transaction's steps, `back` and `forward` move over them, and `commit` turns the applied steps into one commit with their net change: the points whose labels differ from before the first step, one change per field and label after. A point changed and changed back drops out, and a transaction that changes nothing adds no commit. `discard` takes back the applied steps instead. `HistoryInfo.transaction` lists the open transaction's steps (as [`CommitInfo`](../web/src/api-types/CommitInfo.ts), the ID being the step's `seq`) and its `cursor`, the number applied; it is `null` without one. Each field can have an open transaction at the same time. While a field's transaction is open, `undo` and `redo` of that field are refused.

`POST /api/plots/{id}/edits` takes a multipart form:

- `op`: an [`EditOperation`](../web/src/api-types/EditOperation.ts) as JSON.
- Every edit belongs to one field. An edit with `changes` changes one field; the others name it in `field`. Logs from before histories were kept per field leave `field` out; the server then finds it from the commit or step the edit names, or the only open transaction.
- `points`: for an edit with `changes` only, the points of its assignments one after another, as `u32`. Each assignment takes the next `count` points, which must be strictly increasing.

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
- `seq ≤ last`: already applied. The server answers the same way, so resending after a lost response is harmless.
- `seq > last + 1`: `409` with `expectedSeq`.
- An invalid edit: `400`. The viewer then reloads the plot.

`DELETE /api/plots/{id}/edits` empties the log and returns the plot to the original file. The `seq` starts at 1 again.

`POST /api/plots/{id}/compact` rewrites the log with only what the current state needs: per field, its commits (with the undone ones undone again), their checkpoint names, and the open transaction's steps (with the ones moved back moved back again). Discarded transactions, commits dropped by a later commit, and moves back and forth leave no trace. Before it replaces the log, the server replays the new one and checks that it gives the same labels and histories, compared by label text; otherwise the log stays as it was and the response is `500`. The old log is kept as `history.before-compact.log`, replacing an earlier one. Response: [`CompactResult`](../web/src/api-types/CompactResult.ts), the log's size before and after in bytes. Commits, steps, and `seq` are numbered anew, and labels that only edits without a trace had created are gone, so group numbers can change too: viewers must reload the plot. Reverting a commit needs no operation of its own: the viewer sends the labels before it as a new commit.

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
P    points as u32
```

Opening a plot replays the log from the original file, including undo and redo, so the history and an open transaction survive a server restart. A record cut short by a crash is dropped when the plot opens. A complete record the server can't read stops the plot from opening instead, so a log is never cut at a record another version wrote.

Earlier versions wrote `edits.log`, with one assignment per record and undo and redo per field. When a plot without `history.log` opens, the server replays that log and turns each assignment still in effect into one commit, in log order. It checks that this gives the same labels, writes `history.log`, and renames `edits.log` to `edits.v1.log`. Edits that were undone, and could only have been redone, are not carried over. A server of an earlier version finds no `edits.log` afterwards and shows the original labels; an `edits.log` it writes is set aside as `edits.v1-2.log` the next time the plot opens here.
