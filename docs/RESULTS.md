# Study: context management strategies for Pi with Claude Opus 5.5

These measurements shaped the defaults of `pi-context-steward`. This document gives the setup, the raw numbers, what they show, and what they don't.

## Setup

| | |
|---|---|
| Agent | Pi coding agent 1.8.0, default tools |
| Model | Claude Opus 5.5 via GitHub Copilot (usage-based billing) |
| Prices (Pi catalog) | $4 input · $0.20 cache read · $5 cache write · $20 output per million tokens |
| Budget | 128k: `reserveTokens: 872000`, `keepRecentTokens: 20000`. One run at 300k. |
| Variants | `off` (Pi default), `meter`, `net` (two threshold settings), `full` |
| Machine | macOS, 18 cores, JDK 25 (some runs installed or used JDK 21) |

**Task:** the same prompt in a fresh directory for every run. It clones jsoup 1.17.2, reads every class of `org.jsoup.parser` in full, writes an architecture document, raises the parser's line coverage by at least 40 lines with new JUnit tests (JaCoCo, Maven), and reports the result. A run is heavy on reading and testing and takes 75–125 model requests.

<details>
<summary>Task prompt</summary>

```
Work autonomously until the whole task is done; do not ask me questions.

Setup: clone jsoup at tag jsoup-1.17.2 into ./jsoup-study
(git clone --depth 1 --branch jsoup-1.17.2 https://github.com/jhy/jsoup.git jsoup-study)
and work inside ./jsoup-study from then on. Use the installed JDK and Maven. If the build
fails because of the environment, fix the environment or the build invocation, never
src/main.

Phase 1 – Understand the parser.
Read every class in src/main/java/org/jsoup/parser/ completely (each file in full, not
only parts). Then write ARCHITECTURE.md in the repository root: one section per class
with its responsibility, its main methods, and how it interacts with the other classes;
plus a section that traces what happens from Jsoup.parse(String html) to a finished
Document, naming the methods involved in order (tokeniser states, tree builder states,
insertion steps).

Phase 2 – Raise test coverage of org.jsoup.parser.
1. Run the tests with JaCoCo without changing the pom:
   mvn org.jacoco:jacoco-maven-plugin:0.8.12:prepare-agent test org.jacoco:jacoco-maven-plugin:0.8.12:report
   Read target/site/jacoco/jacoco.csv and record LINE_MISSED and BRANCH_MISSED for every
   class in org.jsoup.parser.
2. Add new JUnit tests in src/test/java/org/jsoup/parser/ in new files named
   Coverage*Test.java that cover at least 40 previously missed lines in org.jsoup.parser
   (if fewer than 80 lines are missed in total, cover at least half of them). Do not change
   anything under src/main.
3. Re-run the full test suite with JaCoCo after each batch of new tests. All tests must
   pass at the end.

Phase 3 – Report.
Append a section "Coverage work" to ARCHITECTURE.md: missed lines and branches per class
before and after, which classes gained coverage, and any lines you could not cover and why.
```
</details>

**Model time** is the time spent waiting for the model. It excludes build and test execution, which varied a lot between runs: some runs chose a slow JDK 25 workaround with 46 s per test run. Costs include compaction summaries.

## Results per variant (128k budget)

| Variant | Runs | Cost per run | Model time | Requests | Compactions | Consolidations | File reads | Mean context |
|---|---|---|---|---|---|---|---|---|
| **`net`, 0.85 → 0.35** | 1 | **$3.84** | **10.5 min** | **77** | **0** | 2 | **16** | 74k |
| `meter` | 2 | $4.08 | 11.3 min | 78.5 | 1 | – | 26.5 | 79k |
| `full`, 0.6 → 0.4 | 4 | $4.82 | 13.7 min | 91 | 0 | 7–14 | 16.8 | 54k |
| `net`, 0.6 → 0.4 | 2 | $5.08 | 12.6 min | 89 | 0 | 6 | 20 | 60k |
| `off` | 2 | $6.24 | 16.2 min | 105.5 | 3 | – | 33.5 | 79k |

### Where the money goes (average per run)

| Variant | Output | Cache read | Cache write | Summaries | Tool output in context | Steward tool calls |
|---|---|---|---|---|---|---|
| `net`, 0.85 → 0.35 | $1.26 | $1.08 | $1.50 | – | 101k | – |
| `meter` | $1.47 | $1.20 | **$1.22** | $0.19 | 98k | – |
| `full`, 0.6 → 0.4 | $1.68 | **$0.90** | $2.24 | – | 104k | 13 |
| `net`, 0.6 → 0.4 | $1.53 | $0.97 | $2.58 | – | 113k | – |
| `off` | $1.80 | $1.59 | $2.12 | $0.74 | **177k** | – |

### All runs

| # | Variant | Budget | Cost | Model time | Requests | Compactions | Consolidations | Reads | Peak context | Missed lines after (from 548) |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `full` | 300k | $4.94 | 13.3 min | 82 | 0 | 1 | 18 | 166k | 37 |
| 2 | `full` | 128k | $4.85 | 13.2 min | 81 | 0 | 10 | 18 | 80k | 50 |
| 3 | `full` | 128k | $5.03 | 14.9 min | 112 | 0 | 8 | 17 | 93k | 65 |
| 4 | `full` | 128k | $4.24 | 13.4 min | 90 | 0 | 7 | 15 | 81k | 47 |
| 5 | `full` | 128k | $5.17 | 13.2 min | 82 | 0 | 14 | 17 | 77k | 39 |
| 6 | `net`, 0.6 → 0.4 | 128k | $5.30 | 13.5 min | 93 | 0 | 6 | 25 | 90k | 20 |
| 7 | `net`, 0.6 → 0.4 | 128k | $4.85 | 11.7 min | 85 | 0 | 6 | 15 | 79k | 59 |
| 8 | `net`, 0.85 → 0.35 | 128k | $3.84 | 10.5 min | 77 | 0 | 2 | 16 | 107k | 97 |
| 9 | `meter` | 128k | $3.97 | 10.7 min | 78 | 1 | – | 26 | 128k | 66 |
| 10 | `meter` | 128k | $4.19 | 11.8 min | 79 | 1 | – | 27 | 128k | 70 |
| 11 | `off` | 128k | $7.00 | 20.7 min | 124 | 3 | – | 29 | 128k | 35 |
| 12 | `off` | 128k | $5.47 | 11.6 min | 87 | 3 | – | 38 | 127k | 66 |

Every run met the goal of at least 40 newly covered lines, by a factor of 11 or more. Run 11 includes a request that hung for about 3 minutes until it was aborted by hand.

The extension evolved during the study. Run 1 used the first version. Runs 2 and 3 predate two fixes: shortened inputs were being counted again in later consolidations, and the cost model did not yet account for the cache lookback. Runs 4–12 used the fixed planner.

## Findings

### 1. The meter alone changes how Opus works

Plain Pi compacted three times per run. Each time it lost files it had read but not yet documented, and read them again: 33.5 reads and 177k of tool output, against 98k with the meter. With the meter, Opus planned around the budget from the first turn. From its reasoning:

> *"Compaction will likely happen, so I'll write my findings progressively into ARCHITECTURE.md to avoid losing anything."*
>
> *"I'm at about 85% context, so compaction is close and I need to settle this quickly."*

This differs from [Ramp Labs](https://labs.ramp.com/research/coding-agents-ignore-spend/), where a live budget counter had no effect on GPT-5.4 in mini-swe-agent. Model, harness and task differ, so the two results do not contradict each other directly.

### 2. Every consolidation is a full cache rewrite

Anthropic checks for cached prefixes only about 20 content blocks back from the cache breakpoint ([prompt caching docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)). Pi puts the breakpoint on the last block. Any edit older than that makes the next request re-write the whole conversation. Pruning very recent results was cheap in the runs (3–15k written). Every consolidation that reached older results resumed from the system prompt (52–68k written, about $0.30 each).

### 3. Consolidate late and deep, not early and often

With early thresholds (0.6 → 0.4), `net` consolidated 6 times per run. Each consolidation freed only 20–40k but cost a full rewrite, so cache writes rose to $2.58 per run and `net` ended up dearer than `meter`. With late, deep thresholds (0.85 → 0.35) it consolidated twice, freed about 66k each time, and was the cheapest run of the study. These are now the defaults.

### 4. Letting the model prune (`full`) has overhead at small budgets

Under budget pressure the model pruned often and in small steps: 13 steward tool calls per run and up to 14 consolidations. It also produced about 14% more output. `full` read the fewest files and never compacted, but cost more than `meter`.

At 300k (run 1) the model behaved differently. It pruned once, at the phase boundary: 16 results, 166k → 57k, plus three pinned facts. `full` is therefore opt-in rather than the automatic choice.

### 5. A consolidation is fast; a compaction is not

| Event | Duration in the runs |
|---|---|
| Consolidation | 0.02–0.4 s, no model call |
| Pi compaction at 128k | 18, 53 and 55 s |

## Estimate for a 300k budget

A cost model built from the runs reproduces the 128k results within about 5%:

| Variant | Measured | Model |
|---|---|---|
| `off` | $6.24, 3 compactions | $6.20, 3 compactions |
| `meter` | $4.08, 1 compaction | $3.88, 1 compaction |
| `net` 0.85 → 0.35 | $3.84, 2 consolidations | $3.91, 2 consolidations |

Per request, it accounts for cache reads of the current context, cache writes of new tokens, output, and the fixed costs of a consolidation or compaction, including the extra requests after a compaction. For a 300k budget and a task three times this size (about 240 requests), it estimates:

| Variant | Cost | Time | Compactions |
|---|---|---|---|
| `off` | ~$20 | ~42 min | 3 |
| `meter` | $16–19 | 38–40 min | 2–3 |
| `net` 0.85 → 0.35 | $17–19 | ~34 min | 0 |
| `full` 0.85 → 0.35 | $18–20 | ~35 min | 0 |

The ranges come from one unknown: whether the meter keeps Opus as frugal at 300k as it did at 128k, where the pressure was higher.

At 300k, cache reads dominate the cost. A compaction drops the context lower (to about 46k) than a consolidation (to about 105k). So the plugin modes come out roughly even on cost and win on time and on avoiding lossy summaries.

## What this does not show

- **Few runs.** One to four runs per variant, one model, one task. Run-to-run variance, from build environments for example, was sometimes larger than the differences between variants.
- **Coverage depth was not part of the goal.** Every run exceeded it. The cheapest run also covered the fewest lines (97 missed of 548). It may have stopped earlier, or it may be noise.
- **A task that is easy to recover from.** Everything a compaction lost could be re-read. Tasks whose state cannot be recovered, like long debugging sessions with many hypotheses, should benefit more from avoiding compaction. This is untested.
- **The 300k figures are estimates**, not measurements.

## Reproduce

1. Install the extension and pick a budget, for example `reserveTokens: 872000` for 128k with Opus 5.5.
2. Run the task prompt above in a fresh directory for each variant: `--steward-mode off|meter|net|full` and `--steward-label <name>`.
3. Record each run's success in `outcomes.csv`, then run:

```bash
node scripts/analyze.mjs --by group --group '^(\w+)-' --outcomes outcomes.csv
```
