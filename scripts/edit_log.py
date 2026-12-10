# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy>=1.24"]
# ///
"""Reads a plot's edit log for evaluating annotation errors.

  uv run scripts/edit_log.py PLOT [--out PREFIX]

PLOT is a plot folder (`<data>/plots/<id>`) or its `history.log`. The script only reads
it and writes two files, by default `<id>.jsonl` and `<id>.npz` in the current folder:

- `PREFIX.jsonl`, one JSON object per line:
  - `{"row": "log", ...}` first: the reader's `format`, the plot ID, `plot.json`, the plot's
    `labels.json` (where its labels came from, or null), how many records the log holds, and
    how many bytes at its end a crash cut short (the server drops them too).
  - `{"row": "op", ...}` per operation, in log order: the operation as stored, with
    `source.steps` replaced by the number of steps; `assigned`, the number of points its
    assignments changed; and for an edit with steps, `checks`: whether replaying the steps
    gives `source.selected` points, and whether every changed point was selected.
  - `{"row": "step", "seq": ..., "index": ..., ...}` per selection step of an edit, as stored.
- `PREFIX.npz`, the points (`uint32`, sorted within each run):
  - `op{seq}_assigned`: the points of the operation's assignments, one after another;
    `changes[i].count` says how many belong to each.
  - `op{seq}_step{index}_added` and `op{seq}_step{index}_removed`: what each step added to
    and took from the selection.
  - `op{seq}_selected`: the selection the edit was made with, from replaying its steps.

The log format is in docs/api.md ("Log format", "Edit sources"). Import the module to use
`read_log`, `split_points` and `replay` directly.
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np

FORMAT = 1
"""Version of this script's output. Raise it when rows or keys change meaning."""
LOG_MAGIC = b"PCTLOG02"
SOURCE_VERSION = 1


@dataclass
class Log:
    records: list[tuple[dict, np.ndarray]]
    """Each operation as stored, with its points part."""
    truncated: int
    """Bytes at the end that a crash cut short; the server drops them when the plot opens."""


@dataclass
class Step:
    step: dict
    added: np.ndarray
    removed: np.ndarray


def read_log(path: Path) -> Log:
    """Reads `history.log` as the server does."""
    data = path.read_bytes()
    if not data.startswith(LOG_MAGIC):
        raise ValueError(f"{path} is not an edit log of this format (it should start with {LOG_MAGIC!r}).")
    records = []
    offset = len(LOG_MAGIC)
    while True:
        start = offset
        try:
            (header_length,) = struct.unpack_from("<I", data, offset)
            offset += 4
            if offset + header_length > len(data):
                raise struct.error
            header = data[offset : offset + header_length]
            offset += header_length
            (points_length,) = struct.unpack_from("<I", data, offset)
            offset += 4
            if offset + points_length > len(data):
                raise struct.error
            points = np.frombuffer(data, dtype="<u4", count=points_length // 4, offset=offset).astype(np.uint32)
            offset += points_length
        except struct.error:
            return Log(records, len(data) - start)
        records.append((json.loads(header), points))


def assigned_count(op: dict) -> int:
    return sum(change["count"] for change in op.get("changes") or [])


def split_points(op: dict, points: np.ndarray) -> tuple[np.ndarray, list[Step]]:
    """The points of the operation's assignments, and its selection steps with theirs."""
    own = assigned_count(op)
    steps = (op.get("source") or {}).get("steps") or []
    result = []
    offset = own
    for step in steps:
        added = points[offset : offset + step["added"]]
        offset += step["added"]
        removed = points[offset : offset + step["removed"]]
        offset += step["removed"]
        result.append(Step(step, added, removed))
    if offset != len(points):
        raise ValueError(f"Operation {op.get('seq')}: its points part holds {len(points)} points, its assignments and steps {offset}.")
    return points[:own], result


def replay(steps: list[Step]) -> np.ndarray:
    """The selection the steps give: from nothing, (selection - removed) | added for each."""
    selection = np.empty(0, dtype=np.uint32)
    for step in steps:
        selection = np.union1d(np.setdiff1d(selection, step.removed, assume_unique=True), step.added).astype(np.uint32)
    return selection


def plot_folder(path: Path) -> tuple[Path, Path]:
    """The plot folder and its log, from either."""
    if path.is_dir():
        return path, path / "history.log"
    return path.parent, path


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("plot", type=Path, help="a plot folder or its history.log")
    parser.add_argument("--out", type=Path, help="output path without extension (default: the plot ID in the current folder)")
    args = parser.parse_args()

    folder, log_path = plot_folder(args.plot)
    log = read_log(log_path)
    out = args.out or Path(folder.name)
    arrays: dict[str, np.ndarray] = {}
    rows = [{
        "row": "log",
        "format": FORMAT,
        "plot": folder.name,
        "plotInfo": read_json(folder / "plot.json"),
        "labels": read_json(folder / "labels.json"),
        "records": len(log.records),
        "truncatedBytes": log.truncated,
    }]
    problems = 0
    for op, points in log.records:
        seq = op["seq"]
        source = op.get("source")
        if source is not None and source.get("v") != SOURCE_VERSION:
            print(f"Operation {seq}: source version {source.get('v')}, this script reads {SOURCE_VERSION}; read as far as it goes.", file=sys.stderr)
        assigned, steps = split_points(op, points)
        row = {"row": "op", **op, "assigned": len(assigned)}
        if source is not None and "steps" in source:
            row["source"] = {**source, "steps": len(steps)}
        if len(assigned):
            arrays[f"op{seq}_assigned"] = assigned
        if steps:
            selected = replay(steps)
            arrays[f"op{seq}_selected"] = selected
            checks = {
                "selectedMatches": len(selected) == source.get("selected"),
                "assignedInSelection": bool(np.isin(assigned, selected).all()),
            }
            row["checks"] = checks
            if not all(checks.values()):
                problems += 1
                print(f"Operation {seq}: {checks}", file=sys.stderr)
        rows.append(row)
        for index, step in enumerate(steps):
            rows.append({"row": "step", "seq": seq, "index": index, **step.step})
            arrays[f"op{seq}_step{index}_added"] = step.added
            arrays[f"op{seq}_step{index}_removed"] = step.removed

    out.parent.mkdir(parents=True, exist_ok=True)
    jsonl = out.with_name(out.name + ".jsonl")
    npz = out.with_name(out.name + ".npz")
    with jsonl.open("w", encoding="utf-8", newline="\n") as file:
        for row in rows:
            file.write(json.dumps(row, ensure_ascii=False) + "\n")
    np.savez_compressed(npz, **arrays)
    edits = sum(1 for row in rows if row["row"] == "op" and "checks" in row)
    print(f"{len(log.records)} operations, {edits} with selection steps, {problems} failing checks -> {jsonl}, {npz}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
