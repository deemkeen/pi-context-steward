/**
 * End-to-end tests on the real Pi runtime with a scripted (faux) model. They record the exact
 * message list sent on every request.
 */

import { fauxAssistantMessage, fauxText, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { filler, isSummaryRequest, prefixBreaks, runSession, text } from "./harness.ts";

const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i + 1}.ts`, filler(`f${i + 1}`, 6)]));
const toolResults = (msgs: Message[]) => msgs.filter((m) => m.role === "toolResult");

test("full mode: persisted meters, stable prefix, one batched consolidation carrying the model's note", async () => {
	const script = [
		fauxToolCall("read", { path: "f1.ts" }),
		fauxToolCall("read", { path: "f2.ts" }),
		fauxToolCall("read", { path: "f3.ts" }),
		fauxToolCall("context_prune", { items: [{ id: "r2", note: "f2.ts only has lorem ipsum filler" }] }),
		fauxToolCall("read", { path: "f4.ts" }),
		fauxToolCall("read", { path: "f1.ts" }), // re-read: makes r1 stale
		fauxToolCall("read", { path: "f5.ts" }),
		fauxToolCall("read", { path: "f6.ts" }),
		fauxToolCall("read", { path: "f7.ts" }),
		fauxToolCall("read", { path: "f8.ts" }),
	];
	const { requests, metrics } = await runSession({
		env: { PI_STEWARD_MODE: "full", PI_STEWARD_BUDGET: "20000", PI_STEWARD_PROTECT_RESULTS: "2", PI_STEWARD_LABEL: "e2e" },
		files,
		contextWindow: 40_000,
		reserveTokens: 20_000, // Pi compacts at 40k - 20k = 20k = steward budget
		prompt: "Read the files f1..f8.",
		respond: (_messages, i) => fauxAssistantMessage(script[i] ?? fauxText("done")),
	});

	const last = requests[requests.length - 1]!;
	assert.match(text(toolResults(last).at(-1)!), /⟦r\d+ · /, "meter present");

	const consolidations = metrics.filter((m) => m.event === "consolidation");
	const compactions = metrics.filter((m) => m.event === "compaction");
	assert.equal(consolidations.length, 1);
	assert.equal(compactions.length, 0);

	const breaks = prefixBreaks(requests);
	assert.equal(breaks.length, 1, "history changes exactly once, at the consolidation");
	const { request, firstChanged } = breaks[0]!;
	const changed = requests[request]![firstChanged]!;
	assert.equal(changed.role, "toolResult");
	assert.match(text(changed), /pruned/);

	const after = requests[request]!.map(text).join("\n");
	assert.match(after, /⟦r2 pruned · read f2\.ts/);
	assert.match(after, /Your note: f2\.ts only has lorem ipsum filler/);
	assert.match(after, /⟦r1 pruned · read f1\.ts[^⟧]*⟧\\nStale/);
	assert.match(after, /consolidated: \d+ results pruned/);

	const c = consolidations[0]!;
	assert.ok(c.contextAfter < c.contextBefore);
	console.log(JSON.stringify({ requests: requests.length, breaks, consolidation: c }, null, 1));
});

test("meter mode: meters only, no steward tools, never rewrites history", async () => {
	const { requests, metrics } = await runSession({
		env: { PI_STEWARD_MODE: "meter", PI_STEWARD_BUDGET: "20000" },
		files,
		contextWindow: 40_000,
		reserveTokens: 20_000,
		prompt: "Read f1..f4.",
		respond: (_m, i) => fauxAssistantMessage(i < 4 ? fauxToolCall("read", { path: `f${i + 1}.ts` }) : fauxText("done")),
	});
	const last = requests.at(-1)!;
	assert.match(text(toolResults(last)[0]!), /⟦ctx [\d.]+k\/20k \d+% · result [\d.]+k⟧/);
	assert.equal(prefixBreaks(requests).length, 0);
	assert.equal(metrics.filter((m) => m.event === "consolidation").length, 0);
	assert.ok(metrics.some((m) => m.event === "request" && m.mode === "meter"));
});

test("JSON config drives the session: per-model budget and mode", async () => {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const cfgDir = mkdtempSync(join(tmpdir(), "steward-json-"));
	const cfg = join(cfgDir, "context-steward.json");
	writeFileSync(cfg, JSON.stringify({ mode: "full", models: { "faux/faux-1": { mode: "meter", budget: 24000 } } }));
	const { requests, metrics } = await runSession({
		env: { PI_STEWARD_CONFIG: cfg },
		files,
		contextWindow: 40_000,
		reserveTokens: 16_000, // Pi compacts at 24k
		prompt: "Read f1.",
		respond: (_m, i) => fauxAssistantMessage(i === 0 ? fauxToolCall("read", { path: "f1.ts" }) : fauxText("done")),
	});
	assert.match(text(toolResults(requests.at(-1)!)[0]!), /⟦ctx [\d.]+k\/24k/);
	const session = metrics.find((m) => m.event === "session")!;
	assert.equal(session.mode, "meter");
	assert.equal(session.budget, 24000);
	assert.deepEqual(session.configSources, [cfg]);
});

test("off mode: no meter, metrics still written", async () => {
	const { requests, metrics } = await runSession({
		env: { PI_STEWARD_MODE: "off" },
		files,
		contextWindow: 40_000,
		reserveTokens: 20_000,
		prompt: "Read f1.",
		respond: (_m, i) => fauxAssistantMessage(i === 0 ? fauxToolCall("read", { path: "f1.ts" }) : fauxText("done")),
	});
	assert.doesNotMatch(text(toolResults(requests.at(-1)!)[0]!), /⟦/);
	assert.equal(metrics.filter((m) => m.event === "request").length, 2);
});

test("compaction keeps pinned facts verbatim and runs through the model registry", async () => {
	const pin = "Decision: keep the public API of f3.ts unchanged (customer contract).";
	const script = [
		fauxToolCall("context_pin", { add: [pin] }),
		...Array.from({ length: 8 }, (_, i) => fauxToolCall("read", { path: `f${i + 1}.ts` })),
	];
	let scriptIndex = 0;
	let summaryPrompt = "";
	const { requests, metrics } = await runSession({
		// consolidation effectively disabled, so the hard limit is reached
		env: { PI_STEWARD_MODE: "full", PI_STEWARD_BUDGET: "12000", PI_STEWARD_MIN_FREE: "0.95" },
		files,
		contextWindow: 40_000,
		reserveTokens: 28_000, // Pi compacts at 12k
		keepRecentTokens: 3000,
		prompt: "Pin the decision, then read all files.",
		respond: (messages) => {
			if (isSummaryRequest(messages)) {
				summaryPrompt = messages.map(text).join("\n");
				return fauxAssistantMessage(fauxText("## Goal\nRead all files.\n\n## Progress\n- [x] read some files"));
			}
			const next = script[scriptIndex++];
			return fauxAssistantMessage(next ?? fauxText("done"));
		},
	});
	const compactions = metrics.filter((m) => m.event === "compaction");
	assert.ok(compactions.length >= 1, "compaction happened");
	assert.equal(compactions[0]!.fromExtension, true, "steward produced the summary");
	assert.equal(metrics.filter((m) => m.event === "steward_compaction_error").length, 0);
	assert.match(summaryPrompt, /pinned these facts/);
	const afterCompaction = requests.filter((r) => !isSummaryRequest(r)).at(-1)!.map(text).join("\n");
	assert.match(afterCompaction, /## Pinned facts \(verbatim\)/);
	assert.ok(afterCompaction.includes(pin));
});

test("large inputs of earlier tool calls are shortened, thinking blocks stay byte-identical, files stay intact", async () => {
	const big = (tag: string) => Array.from({ length: 400 }, (_, i) => `    // ${tag} line ${i}: assertEquals(expected, parser.parse(input));`).join("\n");
	const javaA = `class CoverageA {\n${big("A")}\n}`;
	const javaB = `class CoverageB {\n${big("B")}\n}`;
	const thinking = { type: "thinking" as const, thinking: "I will write the first test class.", thinkingSignature: "sig-abc-123" };
	const script = [
		fauxAssistantMessage([thinking, fauxToolCall("write", { path: "CoverageA.java", content: javaA })]),
		fauxAssistantMessage(fauxToolCall("bash", { command: `cat > CoverageB.java <<'EOF'\n${javaB}\nEOF` })),
		...Array.from({ length: 8 }, (_, i) => fauxAssistantMessage(fauxToolCall("read", { path: `f${i + 1}.ts` }))),
	];
	const { dir, requests, metrics } = await runSession({
		env: { PI_STEWARD_MODE: "full", PI_STEWARD_BUDGET: "24000", PI_STEWARD_PROTECT_RESULTS: "2" },
		files,
		contextWindow: 48_000,
		reserveTokens: 24_000,
		prompt: "Write two test classes, then read f1..f8.",
		respond: (_m, i) => script[i] ?? fauxAssistantMessage(fauxText("done")),
	});

	const consolidations = metrics.filter((m) => m.event === "consolidation");
	assert.ok(consolidations.length >= 1);
	// The bash call is the newest result when the first consolidation runs, so it is protected
	// then and shortened by a later one.
	assert.equal(
		consolidations.reduce((n, c) => n + c.elidedInputs, 0),
		2,
		"both large inputs shortened, each exactly once",
	);

	const breaks = prefixBreaks(requests);
	assert.equal(breaks.length, consolidations.length, "history changes only at consolidations");

	const after = requests.at(-1)!;
	const writeMsg = after.find((m) => m.role === "assistant" && JSON.stringify(m.content).includes("CoverageA.java"))!;
	const blocks = writeMsg.content as any[];
	assert.deepEqual(blocks[0], thinking, "thinking block and signature unchanged");
	const call = blocks.find((b) => b.type === "toolCall");
	assert.equal(call.arguments.path, "CoverageA.java");
	assert.match(call.arguments.content, /⟦r1 input elided · \d+ chars · already executed/);
	assert.ok(call.arguments.content.length < 800);
	const bashMsg = after.find((m) => m.role === "assistant" && JSON.stringify(m.content).includes("CoverageB.java"))!;
	assert.match(JSON.stringify(bashMsg.content), /r2 input elided/);

	assert.equal(readFileSync(join(dir, "CoverageA.java"), "utf8"), javaA, "the file on disk is untouched");
	assert.equal(readFileSync(join(dir, "CoverageB.java"), "utf8").trim(), javaB);
});

test("net mode: harness consolidation without model tools", async () => {
	let toolNames: string[] = [];
	const { requests, metrics } = await runSession({
		env: { PI_STEWARD_MODE: "net", PI_STEWARD_BUDGET: "20000", PI_STEWARD_PROTECT_RESULTS: "2" },
		files,
		contextWindow: 40_000,
		reserveTokens: 20_000,
		prompt: "Read f1..f8.",
		respond: (messages, i) => {
			const system = messages.find((m) => m.role === "system");
			if (system) toolNames = JSON.stringify(system).match(/"name":"[a-z_]+"/g) ?? [];
			return fauxAssistantMessage(i < 8 ? fauxToolCall("read", { path: `f${i + 1}.ts` }) : fauxText("done"));
		},
	});
	const last = requests.at(-1)!;
	assert.match(text(toolResults(last).at(-1)!), /⟦r\d+ · /, "meters carry handles (stubs reference them)");
	assert.ok(toolNames.some((n) => n.includes('"read"')), "tool list captured from the request");
	assert.ok(!toolNames.some((n) => n.includes("context_prune") || n.includes("context_pin")), "no steward tools offered");
	const consolidations = metrics.filter((m) => m.event === "consolidation");
	assert.ok(consolidations.length >= 1);
	assert.ok(consolidations.every((c) => c.trigger === "soft-limit"));
	assert.equal(prefixBreaks(requests).length, consolidations.length);
	assert.equal(metrics.find((m) => m.event === "session")!.mode, "net");
	assert.match(last.map(text).join("\n"), /pruned · read f\d\.ts/);
});

test("automatic mode: net for a 40k budget, meter for a 20k budget (budget follows Pi's reserveTokens)", async () => {
	for (const [window, reserve, expected] of [
		[64_000, 24_000, "net"],
		[40_000, 20_000, "meter"],
	] as const) {
		const { metrics, requests } = await runSession({
			env: {},
			files,
			contextWindow: window,
			reserveTokens: reserve,
			prompt: "Read f1.",
			respond: (_m, i) => fauxAssistantMessage(i === 0 ? fauxToolCall("read", { path: "f1.ts" }) : fauxText("done")),
		});
		const session = metrics.find((m) => m.event === "session")!;
		assert.equal(session.budget, window - reserve);
		assert.equal(session.mode, expected);
		assert.match(session.modeSource, /^auto \(/);
		assert.match(text(toolResults(requests.at(-1)!)[0]!), expected === "net" ? /⟦r1 · / : /⟦ctx /);
	}
});

test("switching to a model with a smaller window: warning, and the larger previous model writes the summary", async () => {
	const summaryBy: string[] = [];
	let i = 0;
	const { metrics } = await runSession({
		env: { PI_STEWARD_MODE: "net" },
		files,
		contextWindow: 120_000,
		reserveTokens: 6_000, // budgets: big 114k, small 16k - 6k = 10k
		extraModels: [{ id: "faux-small", contextWindow: 16_000 }],
		prompt: "Read f1..f8.",
		respond: (messages, _n, modelId) => {
			if (isSummaryRequest(messages)) {
				summaryBy.push(modelId);
				return fauxAssistantMessage(fauxText("## Goal\nRead files."));
			}
			const step = i++;
			return fauxAssistantMessage(step < 8 ? fauxToolCall("read", { path: `f${step + 1}.ts` }) : fauxText("done"));
		},
		between: async (session, getModel) => {
			await session.setModel(getModel("faux-small"));
		},
		followUp: "Summarize what you read.",
	});
	const warn = metrics.find((m) => m.event === "model_switch_over_budget");
	assert.ok(warn, "switch over budget is recorded");
	assert.ok(warn.tokens > 16_000 * 0.8, `context ${warn.tokens} is too large for the small window`);
	assert.equal(warn.summarizer, "faux/faux-1");
	assert.deepEqual(summaryBy, ["faux-1"], "the previous, larger model wrote the summary");
	assert.equal(metrics.filter((m) => m.event === "compaction" && m.fromExtension).length, 1);
});
