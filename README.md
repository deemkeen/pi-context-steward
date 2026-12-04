# pi-context-steward

[![npm](https://img.shields.io/npm/v/pi-context-steward)](https://www.npmjs.com/package/pi-context-steward)
[![CI](https://github.com/deemkeen/pi-context-steward/actions/workflows/ci.yml/badge.svg)](https://github.com/deemkeen/pi-context-steward/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Context awareness and cache-aware context management for the [Pi coding agent](https://pi.dev).**

The extension shows the model how full its context is. When the context approaches the budget, it removes stale and bulky tool output in a few large batches. That way the work goes on without compaction, and the prompt cache survives between those batches.

![Results at a 128k budget](https://raw.githubusercontent.com/deemkeen/pi-context-steward/main/docs/results.png)

In 11 runs of the same task with Claude Opus 5.5 at a 128k budget, the recommended setting was the cheapest and fastest variant. It needed **no compaction**, while plain Pi needed three:

| Variant | Runs | Cost per run | Model time | Compactions | File reads |
|---|---|---|---|---|---|
| **`net`, soft 0.85 → target 0.35 (default)** | 1 | **$3.84** | **10.5 min** | **0** | **16** |
| `meter` | 2 | $4.08 | 11.3 min | 1 | 26.5 |
| `full`, soft 0.6 → 0.4 | 4 | $4.82 | 13.7 min | 0 | 16.8 |
| `net`, soft 0.6 → 0.4 | 2 | $5.08 | 12.6 min | 0 | 20 |
| `off` (Pi default) | 2 | $6.24 | 16.2 min | 3 | 33.5 |

Compared with plain Pi, the default setting cost **38% less**, finished **35% faster** and read **half as many files**. Every run reached the task goal. Run counts are small. The full study, including what it does *not* show, is in [docs/RESULTS.md](https://github.com/deemkeen/pi-context-steward/blob/main/docs/RESULTS.md).

## How it compares

Several Pi packages manage context. What sets this one apart:

- **The model sees the meter, not just you.** Display packages show *you* how full the context is. This extension shows the *model*, in every tool result. With Opus 5.5 that alone changed behavior: it started writing findings to disk before a compaction could lose them. None of the packages below gives the model this signal.
- **Consolidation without a model call.** Summarizing pruners send finished tool batches to a summarizer model, which costs extra requests and latency. Here, rule-based stubs replace stale and bulky results, and the originals go to disk. A consolidation took 0.02–0.4 s in the measured runs.
- **Priced against the prompt cache.** Anthropic looks for cached prefixes only about 20 content blocks back, so any edit to older history makes the next request re-write the whole conversation. The planner estimates that cost, consolidates late and deep (85% → 35% of the budget, thresholds taken from measured runs) and skips a consolidation that would free too little to pay for it.
- **More than tool output.** It also shortens large inputs of finished tool calls (file contents passed to `write`/`edit`, long scripts), keeps pinned facts verbatim through compaction, picks its mode per model, and handles model switches.

| Package | Approach | Model call to prune | When history is rewritten | Model sees context vs. budget |
|---|---|---|---|---|
| **pi-context-steward** | Rule-based stubs and input shortening; originals on disk | **No** | **Rarely:** near the budget, only when it pays off | **Yes** |
| [pi-context-prune](https://pi.dev/packages/pi-context-prune) | LLM summaries of finished tool batches; `context_tree_query` recovers originals | Yes (configurable summarizer) | Per batch; by default the model decides when | No |
| [pi-condense](https://pi.dev/packages/pi-condense) | Builds on pi-context-prune; adds zero-LLM shortcuts (dedup, spill to file, chain compression) | Mostly | Once per finished unit of work | No |
| [pi-context-pruning](https://pi.dev/packages/pi-context-pruning) | OpenCode-style: old tool outputs become markers | No | After every turn | No |
| [pi-context-usage](https://pi.dev/packages/pi-context-usage), [pi-context-view](https://pi.dev/packages/pi-context-view) | Visualize context usage for you | – | Never | No |
| [pi-cache-optimizer](https://pi.dev/packages/pi-cache-optimizer) | Raises the cache hit rate (stable prompt, cache keys) | – | Never | No |

Packages that change compaction itself solve a different problem: they make compaction better or cheaper, while this extension aims to make it rare. Examples are [pi-vcc](https://pi.dev/packages/pi-vcc) (algorithmic, no LLM call), [pi-jev-compaction](https://pi.dev/packages/pi-jev-compaction) (keep/drop/truncate decisions), [pi-observational-memory](https://pi.dev/packages/pi-observational-memory) (memory prepared in the background) and [pi-early-compact](https://pi.dev/packages/pi-early-compact) (compacts early on 1M-window models).

**When another package may suit you better:** pi-context-prune is more mature and widely used, and its LLM summaries usually keep more of a result than a rule-based stub. It also has a dedicated recovery tool; here the stub names a file that the model reads back with `read`.

---

## Contents

- [Install](#install)
- [Quick start: Opus via GitHub Copilot](#quick-start-opus-via-github-copilot)
- [How it works](#how-it-works)
- [Modes](#modes)
- [Configuration](#configuration)
- [Switching models](#switching-models)
- [Measuring your own runs](#measuring-your-own-runs)
- [Limitations](#limitations)
- [Development](#development)

## Install

```bash
# from npm (recommended)
pi install npm:pi-context-steward

# or straight from GitHub
pi install git:github.com/deemkeen/pi-context-steward

# or try it for one session without installing
pi -e npm:pi-context-steward
```

Developed and tested with `@earendil-works/pi-coding-agent` 1.8.0. The extension needs no runtime dependencies besides what Pi supplies.

On first start it creates `~/.pi/agent/context-steward.json` with the recommended defaults. Run `/steward` to see what it decided for the current model.

## Quick start: Opus via GitHub Copilot

1. In Pi, run `/login` and choose **GitHub Copilot**.
2. Make Opus the default model and set the compaction threshold, here 300k, in `~/.pi/agent/settings.json`:

   ```json
   {
     "defaultProvider": "github-copilot",
     "defaultModel": "claude-opus-5.5",
     "compaction": {
       "modelOverrides": {
         "github-copilot/claude-opus-5.5": { "reserveTokens": 700000, "keepRecentTokens": 40000 }
       }
     }
   }
   ```

   `reserveTokens` = context window − threshold = 1,000,000 − 300,000.
3. Start Pi. The extension's budget follows that threshold, and the mode is chosen automatically (`net`). `/steward` should show:

   ```
   mode net · auto (budget 300k: harness consolidation, no compactions in measured runs)
   context 4k / budget 300k · consolidation at 255k · Pi compaction at 300k
   ```

No extension configuration is needed. Everything else is optional.

## How it works

The extension has three layers.

### 1. Meter

Every tool result gets a short meter, written into the stored result itself:

```
⟦r12 · 3.1k · ctx 46k/128k 36%⟧
```

That is the result's handle (`r12`), its size, and the context against the budget. A short section in the system prompt explains it.

The meter is part of the result **when the result is created**, not added on each request. Pi places the cache breakpoint on the last block of a request. A meter that changed from one request to the next would make every cached prefix unreachable. A meter stored with the result is byte-identical in every later request.

The meter alone already changes behavior. With Opus 5.5 the model plans around it, for example:

> *"Compaction will likely happen, so I'll write my findings progressively into ARCHITECTURE.md"*

The model writes notes to disk early instead of losing them to a summary later.

### 2. Consolidation (the safety net)

When the context reaches `softRatio` × budget (default 85%), the harness replaces tool results with stubs until the context is down to `targetRatio` × budget (default 35%). It works in this order:

1. Results the model asked to prune (`full` mode only).
2. Stale results: a file read and later edited, written or read again; a command that ran again.
3. Large inputs of successful tool calls, such as file contents passed to `write`/`edit` or long heredoc scripts. They are cut to their first and last lines. Files on disk are unaffected. Thinking blocks and their signatures are never touched.
4. Old listings and searches (`ls`, `find`, `grep`, `rg`, `git status`, …).
5. Old command output. The stub keeps the last lines, which usually hold the verdict.
6. Old file reads.

A stub looks like this:

```
⟦r31 pruned · bash `mvn … test` · was 4.8k⟧
Old output. Ended with: [INFO] Tests run: 1360, Failures: 0 | [INFO] BUILD SUCCESS
Original: ~/.pi/agent/sessions/…/context-steward/<session>/r31.txt
```

The original is written to disk and can be read back. The session file keeps it as well, because Pi `context_edit` entries change the model's view, not the history.

**Never touched:** the newest 6 results, the newest 15% of the budget, your messages, the model's text and thinking, and error output unless it is stale.

**Why so late, and why so deep:** Anthropic looks for cached prefixes only about 20 content blocks back from the cache breakpoint. Editing anything older therefore makes the next request **re-write the entire conversation** to the cache. Every consolidation costs a full rewrite, however little it frees. So it should happen rarely and free a lot. Measured at 128k: consolidating late and deep (85% → 35%) cost **$3.84** per run with 2 consolidations, while consolidating early (60% → 40%) cost **$5.08** with 6. A consolidation that would free less than 12% of the budget is skipped.

A consolidation needs no model call. It took 0.02–0.4 s in the measured runs; a Pi compaction took 18–55 s.

### 3. Pin-preserving compaction

If compaction still happens, the extension writes the summary with Pi's own summarizer and adds three things:
- an instruction to keep the notes from stubs,
- your pinned facts, appended **verbatim**,
- the lists of read and modified files.

If anything fails, Pi's default compaction runs instead.

## Modes

| Mode | Meter | Consolidation + pin-preserving compaction | `context_prune` / `context_pin` tools |
|---|---|---|---|
| `off` | – | – | – |
| `meter` | ✓ | – | – |
| `net` | ✓ | ✓ | – |
| `full` | ✓ | ✓ | ✓ |

**Default: automatic.** Without an explicit `mode`, the extension chooses per model from the effective budget:
- **`net` from 32k up.** It was the best variant measured at 128k. At 300k a cost model calibrated on the runs estimates it as cheap as `meter`, about 10% faster, and without compactions.
- **`meter` below 32k.** The protected newest results then fill most of the room, and a consolidation rarely frees enough to pay for a cache rewrite.

`full` additionally gives the model two tools:
- `context_prune({ items: [{ id: "r12", note: "…" }], now? })`: the model removes results itself, and its note replaces the content.
- `context_pin({ add?, remove? })`: facts that survive every compaction word for word.

The model uses these sensibly, for example pruning once at a phase boundary. At 128k, though, the extra calls and cache rewrites cost more than they saved. That is why `full` is opt-in.

## Configuration

Everyday settings live in JSON. Later layers win:

| Layer | Location |
|---|---|
| defaults | built in |
| global | `~/.pi/agent/context-steward.json`, created on first start (`PI_STEWARD_CONFIG` points elsewhere) |
| project | `<project>/.pi/context-steward.json`, read only in trusted projects (`/steward init` creates it) |
| per model | `"models": { "provider/id": { … } }` inside either file |
| environment | `PI_STEWARD_*` |
| flags | `--steward-mode`, `--steward-budget`, `--steward-label`, `--steward-summary-model` |

Example:

```json
{
  "softRatio": 0.85,
  "targetRatio": 0.35,
  "models": {
    "github-copilot/claude-opus-5.5": { "budget": 300000 },
    "github-copilot/claude-sonnet-5.5": { "mode": "meter" }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `mode` | automatic | `auto`, `off`, `meter`, `net`, `full`. Leave it out for the automatic choice. |
| `budget` | follows Pi | Working budget in tokens. Without it, the budget follows Pi's compaction threshold when `reserveTokens` is set, else min(window, 128k). Capped at the model window. |
| `softRatio` | `0.85` | Consolidation starts at this share of the budget. |
| `targetRatio` | `0.35` | Consolidation goes down to this share. |
| `minFreeRatio` | `0.12` | A consolidation that frees less is skipped. |
| `elideInputs` | `true` | Shorten large inputs of successful tool calls. |
| `protectRecentResults` | `6` | Newest results the harness never prunes. |
| `protectTailRatio` | `0.15` | Newest share of the budget the harness never prunes. |
| `summaryModel` | current model | `provider/id` that writes compaction summaries. |
| `label` | – | Tags all metrics (top level only). |
| `metricsPath` | `~/.pi/agent/context-steward/metrics.jsonl` | Metrics file (top level only). |

Invalid values and unknown keys are reported at startup and in `/steward`. Valid keys still apply. The generated file references `context-steward.schema.json` for editor autocompletion. Run `/reload` after editing.

Environment variables: `PI_STEWARD_MODE`, `PI_STEWARD_BUDGET`, `PI_STEWARD_LABEL`, `PI_STEWARD_SUMMARY_MODEL`, `PI_STEWARD_SOFT`, `PI_STEWARD_TARGET`, `PI_STEWARD_MIN_FREE`, `PI_STEWARD_PROTECT_RESULTS`, `PI_STEWARD_PROTECT_TAIL`, `PI_STEWARD_ELIDE_INPUTS`, `PI_STEWARD_METRICS`, `PI_STEWARD_CONFIG`.

**Commands:**
- `/steward`: mode and why, context, budget, thresholds, counters, config files in use, and errors.
- `/steward init`: creates a project config.

## Switching models

On a model switch the extension reloads the configuration for the new model, recomputes budget, thresholds and the automatic mode, and turns the tools on or off to match.

If the context is larger than the new model's budget, it warns: Pi will compact before the next request. In `net`/`full` it also picks a summarizer the history fits into, in this order:
1. `summaryModel`, if set,
2. the new model, if the history fits into 80% of its window,
3. otherwise the previous, larger model.

To decide yourself what the summary keeps, run `/compact` before switching.

## Measuring your own runs

Every mode, `off` included, writes one JSON line per event to `~/.pi/agent/context-steward/metrics.jsonl`: requests with token usage and cost, consolidations, compactions, prunes and pins. To compare variants:

```bash
for mode in off meter net; do
  pi --steward-mode $mode --steward-label "$mode-r1" -p "$(cat task.md)"
done
node scripts/analyze.mjs --by group --group '^(\w+)-' --outcomes outcomes.csv
```

`outcomes.csv` holds `label,success` lines. The analysis prints cost, cache hit rate, cache writes, mean and peak prompt, consolidations, compactions and success rate per variant.

Use tasks that outgrow the budget; short tasks look the same in every mode. Expect large run-to-run variance from things like build environments: in our runs it was larger than some of the effects.

## Limitations

- **Small number of runs.** The measurements cover 12 runs on one task with one model (Opus 5.5 via Copilot), mostly at a 128k budget. The 300k figures are estimates from a model calibrated on those runs. See [docs/RESULTS.md](https://github.com/deemkeen/pi-context-steward/blob/main/docs/RESULTS.md).
- **The task type favors compaction.** Everything lost could simply be re-read. Tasks whose state cannot be re-read, like long debugging sessions, should benefit more from avoiding compaction, but this is not measured.
- **Token positions are estimates** (chars/4, scaled to Pi's own count). Stale detection relies on the standard tool names (`read`, `edit`, `write`, `bash`, `ls`, `find`, `grep`) and a `path` argument.
- **Input elision is verified against the Anthropic API** (Opus 5.5 via Copilot). For Gemini, whose tool calls carry their own signatures, it is untested; set `"elideInputs": false` there.
- **Offloaded originals are not cleaned up** automatically. They live next to the session files.

## Development

```bash
npm install
npm run typecheck
npm test   # unit tests + end-to-end tests on the real Pi runtime with a scripted model
```

The end-to-end tests check the cache invariants directly: across a whole run, the message list sent to the model changes only at consolidations, and only from the first edited message on.

| File | Purpose |
|---|---|
| `src/index.ts` | wiring (events, tools, command) |
| `src/config.ts` | JSON layers, automatic mode |
| `src/planner.ts` | consolidation policy (pure) |
| `src/context-index.ts` | view of the projected context |
| `src/meter.ts`, `src/stubs.ts`, `src/elide.ts` | meter, stubs, input elision |
| `src/compaction.ts` | pin-preserving compaction |
| `src/metrics.ts`, `scripts/analyze.mjs` | measurements |

## License

[MIT](LICENSE)
