# Changelog

## [1.0.1] - 2026-12-04

- README: comparison with related Pi packages ("How it compares").

## [1.0.0] - 2026-12-04

First public release.

- Persistent context meter on every tool result (handle, size, context vs. budget), cache-stable by design.
- Batched consolidation through Pi `context_edit` entries: stale results, large tool-call inputs, old listings, outputs and reads are replaced by stubs; originals are saved to disk.
- Pin-preserving compaction: pinned facts are appended verbatim; stub notes are kept by the summarizer.
- Modes `off`, `meter`, `net`, `full`, and an automatic default (`net` from a 32k budget, `meter` below).
- Budget follows Pi's compaction threshold when `reserveTokens` is configured.
- Cost model that accounts for Anthropic's ~20-block cache lookback.
- JSON configuration with global, project and per-model layers; a default file is created on first start.
- Model-switch handling: warning when the context exceeds the new budget, larger previous model writes the summary.
- JSONL metrics and `scripts/analyze.mjs` for A/B comparisons.
