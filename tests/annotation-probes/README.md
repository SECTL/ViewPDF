# Annotation Flow Probes (no source modification)

Purpose: measure annotation pipeline speed per flow with repeatable stats (`min/avg/median/p95/p99/max/std`).
All probes run outside app source modification and use mock canvas where needed.

## Run
```bash
node tests/annotation-probes/run-all.mjs
```

Or run one probe:
```bash
node tests/annotation-probes/probe-1000x200-full-vs-incremental.mjs
```

## Probes
- `probe-pen-feel.mjs` - pen-feel math (segment width, easing, pressure/speed/tip, tail apply_exit).
- `probe-input-save-point.mjs` - per-point input record cost (current batch_draw path vs legacy reference).
- `probe-batch-draw.mjs` - realtime batch-draw logic costs (quantize, per-segment bookkeeping, tail, 200-segment build).
- `probe-submit-commit.mjs` - submit/commit logic costs (maxRenderWidth precompute, storedWidths handoff).
- `probe-stroke-render.mjs` - stroke renderer cost by point count / width-run length / cache warmness.
- `probe-tile-renderer.mjs` - TileRenderer `add_stroke` and tile rebuild costs (real class, mocked canvas).
- `probe-1000x200-full-vs-incremental.mjs` - **key case**: 1000 strokes x 200 points, full render vs incremental render.

## Output
Each probe prints stats to stdout and writes `results-*.json` in this folder.

## Notes
- Mock canvas measures JS/path/logic overhead; real browser Canvas2D raster/composite cost is higher.
- Use relative deltas and per-flow ranking to pick optimization targets; validate final wins in real app.
- `probe-1000x200-full-vs-incremental.mjs` answers the requested case directly.
