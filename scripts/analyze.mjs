#!/usr/bin/env node
/**
 * Summarize context-steward metrics per run label (or per mode / session).
 *
 * Usage:
 *   node scripts/analyze.mjs [metrics.jsonl] [--by label|mode|session|group] [--group <regex>]
 *                            [--match <regex>] [--outcomes outcomes.csv] [--csv]
 *
 *   --by group --group '^(\w+)-'   groups labels by the first capture, e.g. "full-2048-r1" -> "full"
 *   --outcomes file.csv            lines "label,success" (1/0, pass/fail, yes/no) to add a success rate
 *
 * Default metrics path: ~/.pi/agent/context-steward/metrics.jsonl
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(`--${name}`);
const valued = new Set(["--by", "--group", "--match", "--outcomes"]);
const positional = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && valued.has(args[i - 1])));
const path = positional[0] ?? join(homedir(), ".pi", "agent", "context-steward", "metrics.jsonl");
const by = opt("by") ?? "label";
const groupRe = opt("group") ? new RegExp(opt("group")) : undefined;
const matchRe = opt("match") ? new RegExp(opt("match")) : undefined;

const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
const events = lines.map((l) => JSON.parse(l)).filter((e) => !matchRe || matchRe.test(e.label ?? ""));

const outcomes = new Map();
if (opt("outcomes")) {
	for (const row of readFileSync(opt("outcomes"), "utf8").split("\n")) {
		const [label, raw] = row.split(",").map((s) => s?.trim());
		if (!label || raw === undefined || label === "label") continue;
		outcomes.set(label, /^(1|pass|yes|true|ok)$/i.test(raw));
	}
}

function keyOf(e) {
	if (by === "mode") return e.mode || "?";
	if (by === "session") return e.sessionId || "?";
	if (by === "group") {
		const m = groupRe?.exec(e.label ?? "");
		return m?.[1] ?? e.label ?? "?";
	}
	return e.label || e.sessionId || "?";
}

const groups = new Map();
const get = (key) => {
	if (!groups.has(key))
		groups.set(key, {
			key,
			labels: new Set(),
			sessions: new Set(),
			modes: new Set(),
			models: new Set(),
			requests: 0,
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			peakPrompt: 0,
			promptSum: 0,
			consolidations: 0,
			freed: 0,
			elided: 0,
			rewrite: 0,
			compactions: 0,
			compactionFailures: 0,
			stewardSummaries: 0,
			pruneRequests: 0,
			prunedByModel: 0,
			pins: 0,
		});
	return groups.get(key);
};

for (const e of events) {
	const g = get(keyOf(e));
	if (e.label) g.labels.add(e.label);
	if (e.sessionId) g.sessions.add(e.sessionId);
	if (e.mode) g.modes.add(e.mode);
	if (e.model) g.models.add(e.model);
	switch (e.event) {
		case "request":
			g.requests++;
			g.input += e.input;
			g.output += e.output;
			g.cacheRead += e.cacheRead;
			g.cacheWrite += e.cacheWrite;
			g.cost += e.cost;
			g.peakPrompt = Math.max(g.peakPrompt, e.prompt);
			g.promptSum += e.prompt;
			break;
		case "consolidation":
			g.consolidations++;
			g.freed += e.freed;
			g.rewrite += e.rewriteTokens;
			g.prunedByModel += e.reasons?.requested ?? 0;
			g.elided += e.elidedInputs ?? 0;
			break;
		case "compaction":
			g.compactions++;
			if (e.fromExtension) g.stewardSummaries++;
			g.cost += e.summaryCost ?? 0;
			break;
		case "compaction_failed":
			g.compactionFailures++;
			break;
		case "prune_request":
			g.pruneRequests += e.handles?.length ?? 0;
			break;
		case "pin":
			g.pins++;
			break;
	}
}

const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
const rows = [...groups.values()].map((g) => {
	const promptTotal = g.input + g.cacheRead + g.cacheWrite;
	const runs = g.sessions.size || 1;
	const labelOutcomes = [...g.labels].filter((l) => outcomes.has(l));
	const success = labelOutcomes.length > 0 ? labelOutcomes.filter((l) => outcomes.get(l)).length / labelOutcomes.length : undefined;
	return {
		group: g.key,
		mode: [...g.modes].join("/"),
		runs,
		requests: g.requests,
		"cost $": g.cost.toFixed(2),
		"cost/run $": (g.cost / runs).toFixed(2),
		"cache hit": promptTotal > 0 ? `${((g.cacheRead / promptTotal) * 100).toFixed(1)}%` : "-",
		"cache write": k(g.cacheWrite),
		"uncached in": k(g.input),
		output: k(g.output),
		"mean prompt": g.requests ? k(g.promptSum / g.requests) : "-",
		"peak prompt": k(g.peakPrompt),
		consolidations: g.consolidations,
		freed: k(g.freed),
		"inputs shortened": g.elided,
		compactions: `${g.compactions}${g.compactionFailures ? ` (+${g.compactionFailures} failed)` : ""}`,
		"model prunes": `${g.pruneRequests} req / ${g.prunedByModel} applied`,
		pins: g.pins,
		success: success === undefined ? "-" : `${(success * 100).toFixed(0)}% (${labelOutcomes.length})`,
	};
});
rows.sort((a, b) => a.group.localeCompare(b.group));

if (rows.length === 0) {
	console.log("No events.");
	process.exit(0);
}
const cols = Object.keys(rows[0]);
if (flag("csv")) {
	console.log(cols.join(","));
	for (const r of rows) console.log(cols.map((c) => JSON.stringify(String(r[c]))).join(","));
} else {
	console.log(`| ${cols.join(" | ")} |`);
	console.log(`| ${cols.map(() => "---").join(" | ")} |`);
	for (const r of rows) console.log(`| ${cols.map((c) => r[c]).join(" | ")} |`);
}
