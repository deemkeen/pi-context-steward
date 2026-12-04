import assert from "node:assert/strict";
import { test } from "node:test";
import { buildIndex, type ProjectedLike } from "../src/context-index.ts";
import { findMeter, formatMeter, isStub, parseHandle } from "../src/meter.ts";
import { findStale, planConsolidation, type PlannerSettings } from "../src/planner.ts";

const settings: PlannerSettings = {
	elideInputs: false,
	softRatio: 0.6,
	targetRatio: 0.45,
	minFreeRatio: 0.08,
	protectRecentResults: 2,
	protectTailRatio: 0.05,
};
const exempt = new Set(["context_prune", "context_pin"]);

let seq = 0;
/** One assistant tool call plus its result, as two projected entries. */
function call(name: string, args: Record<string, unknown>, body: string, handle: string, extra = "· ctx 10k/100k 10%"): ProjectedLike[] {
	const id = `call_${++seq}`;
	return [
		{ sourceEntry: { id: `a_${id}` }, messages: [{ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }] },
		{
			sourceEntry: { id: `t_${id}` },
			messages: [
				{
					role: "toolResult",
					toolCallId: id,
					toolName: name,
					isError: false,
					content: [
						{ type: "text", text: body },
						{ type: "text", text: `⟦${handle} · 1k ${extra}⟧` },
					],
				},
			],
		},
	];
}

const kb = (n: number) => "x".repeat(n * 1000);

test("meter round trip and stub detection", () => {
	const meter = formatMeter({ handle: "r7", resultTokens: 3100, contextTokens: 46_000, budget: 128_000 });
	assert.equal(meter, "⟦r7 · 3.1k · ctx 46k/128k 36%⟧");
	const content = [{ type: "text" as const, text: "hello" }, { type: "text" as const, text: meter }];
	assert.equal(findMeter(content), meter);
	assert.equal(parseHandle(content), "r7");
	const stub = [{ type: "text" as const, text: "⟦r7 pruned · read a.ts · was 3.1k⟧\nOld file read." }];
	assert.equal(parseHandle(stub), "r7");
	assert.ok(isStub(stub));
	assert.ok(!isStub(content));
	assert.match(
		formatMeter({ handle: "r9", resultTokens: 500, contextTokens: 70_000, budget: 128_000, softAt: 76_800, queuedTokens: 9400 }),
		/consolidation at 77k · queued 9\.4k⟧$/,
	);
});

test("index maps handles, args and positions", () => {
	const entries = [...call("read", { path: "a.ts" }, kb(4), "r1"), ...call("bash", { command: "npm test" }, kb(8), "r2")];
	const index = buildIndex(entries);
	assert.equal(index.results.length, 2);
	const r2 = index.byHandle.get("r2")!;
	assert.equal(r2.args.command, "npm test");
	assert.ok(r2.position > index.byHandle.get("r1")!.position);
	assert.ok(r2.tokens >= 2000);
});

test("stale detection: re-read, edit after read, repeated command, partial reads", () => {
	const entries = [
		...call("read", { path: "a.ts" }, kb(4), "r1"),
		...call("read", { path: "b.ts", offset: 1, limit: 50 }, kb(4), "r2"),
		...call("bash", { command: "npm test" }, kb(4), "r3"),
		...call("edit", { path: "a.ts" }, "ok", "r4"),
		...call("read", { path: "b.ts", offset: 200, limit: 50 }, kb(4), "r5"),
		...call("bash", { command: "npm test" }, kb(4), "r6"),
	];
	const index = buildIndex(entries);
	const stale = findStale(index.results);
	const byHandle = (h: string) => index.byHandle.get(h)!;
	assert.equal(stale.get(byHandle("r1"))?.reason, "stale-read");
	assert.equal(stale.get(byHandle("r1"))?.by, "r4");
	assert.equal(stale.get(byHandle("r2")), undefined, "different range of b.ts is not a supersession");
	assert.equal(stale.get(byHandle("r3"))?.reason, "repeated-command");
});

test("no consolidation below the soft limit without a request", () => {
	const index = buildIndex([...call("read", { path: "a.ts" }, kb(20), "r1")]);
	const plan = planConsolidation({ index, contextTokens: 50_000, budget: 100_000, settings, pending: [{ handle: "r1" }], force: false, exemptTools: exempt });
	assert.equal(plan, undefined);
});

test("soft limit: requested first, then stale, then oldest listings/outputs until target", () => {
	const entries = [
		...call("bash", { command: "ls -R src" }, kb(12), "r1"),
		...call("read", { path: "a.ts" }, kb(12), "r2"),
		...call("bash", { command: "npm run build" }, kb(12), "r3"),
		...call("read", { path: "c.ts" }, kb(12), "r4"),
		...call("edit", { path: "a.ts" }, "ok", "r5"),
		...call("read", { path: "d.ts" }, kb(12), "r6"),
		...call("read", { path: "e.ts" }, kb(4), "r7"),
		...call("read", { path: "f.ts" }, kb(4), "r8"),
	];
	const index = buildIndex(entries);
	const contextTokens = index.estimatedTokens; // scale = 1
	const budget = Math.round(contextTokens / 0.9); // context at 90% of budget
	const plan = planConsolidation({
		index,
		contextTokens,
		budget,
		settings,
		pending: [{ handle: "r4", note: "c.ts exports parse()" }, { handle: "r99" }],
		force: false,
		exemptTools: exempt,
		prices: { cacheRead: 0.2, cacheWrite: 5 },
	});
	assert.ok(plan);
	assert.equal(plan.trigger, "soft-limit");
	const reasons = Object.fromEntries(plan.prunes.map((p) => [p.result.handle, p.reason]));
	assert.equal(reasons.r4, "requested");
	assert.equal(reasons.r2, "stale-read");
	assert.equal(reasons.r1, "listing");
	assert.equal(reasons.r3, undefined, "target reached before old outputs are touched");
	assert.equal(reasons.r7, undefined, "protected: among the newest results");
	assert.equal(reasons.r8, undefined);
	assert.deepEqual(plan.ignored, [{ handle: "r99" }]);
	assert.ok(plan.contextAfter <= budget * settings.targetRatio, "reaches the target");
	assert.ok(plan.estRewriteCost! > 0 && plan.breakEvenRequests! > 0);
	// every long meter after the first edit is shortened (free once the cache is broken)
	const restamped = plan.restamps.map((r) => r.handle);
	assert.ok(restamped.includes("r8"));
	assert.ok(!restamped.includes("r1"));
});

test("soft limit: skip when the possible gain is too small to justify a cache rewrite", () => {
	const entries = [...call("read", { path: "a.ts" }, kb(1), "r1"), ...call("read", { path: "b.ts" }, kb(1), "r2")];
	const index = buildIndex(entries);
	const plan = planConsolidation({ index, contextTokens: 70_000, budget: 100_000, settings, pending: [], force: false, exemptTools: exempt });
	assert.equal(plan, undefined);
});

test("forced request: only requested items plus free riders after the first edit", () => {
	const entries = [
		...call("read", { path: "a.ts" }, kb(8), "r1"),
		...call("edit", { path: "a.ts" }, "ok", "r2"), // makes r1 stale, but r1 lies before the requested item
		...call("bash", { command: "npm test" }, kb(8), "r3"),
		...call("read", { path: "b.ts" }, kb(8), "r4"),
		...call("bash", { command: "npm test" }, kb(8), "r5"), // makes r3 stale (after first edit? no, r3 < r4)
		...call("read", { path: "c.ts" }, kb(8), "r6"),
		...call("edit", { path: "c.ts" }, "ok", "r7"),
		...call("read", { path: "x.ts" }, kb(1), "r8"),
		...call("read", { path: "y.ts" }, kb(1), "r9"),
	];
	const index = buildIndex(entries);
	const plan = planConsolidation({
		index,
		contextTokens: index.estimatedTokens,
		budget: 100_000,
		settings: { ...settings, protectTailRatio: 0 },
		pending: [{ handle: "r4", note: "b.ts is fine" }],
		force: true,
		exemptTools: exempt,
	});
	assert.ok(plan);
	assert.equal(plan.trigger, "requested");
	const handles = plan.prunes.map((p) => p.result.handle);
	assert.deepEqual(handles, ["r4", "r6"], "r6 (stale, after r4) rides along; r1/r3 lie before r4 and stay");
});

test("input elision: large inputs of successful calls are shortened before results are touched", () => {
	const entries = [
		...call("write", { path: "A.java", content: kb(16) }, "ok", "r1"), // 4k-token input
		...call("bash", { command: `cat > B.java <<'EOF'\n${kb(12)}\nEOF` }, "", "r2"), // 3k-token heredoc
		...call("read", { path: "c.ts" }, kb(12), "r3"),
		...call("read", { path: "d.ts" }, kb(4), "r4"),
		...call("read", { path: "e.ts" }, kb(4), "r5"),
	];
	const index = buildIndex(entries);
	const contextTokens = index.estimatedTokens;
	const budget = Math.round(contextTokens / 0.75); // need ≈ 40% of the context
	const plan = planConsolidation({
		index,
		contextTokens,
		budget,
		settings: { ...settings, elideInputs: true },
		pending: [],
		force: false,
		exemptTools: exempt,
	});
	assert.ok(plan);
	assert.deepEqual(plan.elisions.map((r) => r.handle), ["r1", "r2"]);
	assert.equal(plan.prunes.length, 0, "inputs alone reach the target; the read results stay");
	assert.equal(plan.earliestPosition, 0, "the first edit is the first assistant message");
});

test("input elision: off by setting, never for failed calls", () => {
	const failed: ProjectedLike[] = call("write", { path: "A.java", content: kb(16) }, "boom", "r1");
	(failed[1]!.messages[0] as { isError: boolean }).isError = true;
	const entries = [...failed, ...call("bash", { command: "echo " + kb(12) }, "", "r2"), ...call("read", { path: "x" }, kb(1), "r3")];
	const index = buildIndex(entries);
	const args = { index, contextTokens: index.estimatedTokens, budget: Math.round(index.estimatedTokens / 0.75), pending: [], force: false, exemptTools: exempt };
	const on = planConsolidation({ ...args, settings: { ...settings, elideInputs: true, protectRecentResults: 1, protectTailRatio: 0 } });
	assert.deepEqual(on?.elisions.map((r) => r.handle), ["r2"]);
	const off = planConsolidation({ ...args, settings: { ...settings, elideInputs: false, protectRecentResults: 1, protectTailRatio: 0 } });
	assert.equal(off?.elisions.length ?? 0, 0);
});

test("elideArgs keeps head and tail, marks the cut, leaves short values alone", async () => {
	const { elideArgs, elidableChars } = await import("../src/elide.ts");
	const content = "HEAD" + "x".repeat(5000) + "TAIL";
	const out = elideArgs({ path: "A.java", content, edits: [{ oldText: "short", newText: content }] }, "r7") as any;
	assert.equal(out.path, "A.java");
	assert.ok(out.content.startsWith("HEAD") && out.content.endsWith("TAIL"));
	assert.match(out.content, /⟦r7 input elided · 4508 chars · already executed/);
	assert.equal(out.edits[0].oldText, "short");
	assert.ok(out.edits[0].newText.length < 700);
	assert.equal(elidableChars(out), 0, "an elided input has nothing left to elide");
	assert.equal(elidableChars({ content }), 4508);
});

test("cost model: an edit beyond the cache lookback window rewrites the whole conversation", () => {
	const old = Array.from({ length: 15 }, (_, i) => call("read", { path: `old${i}.ts` }, kb(4), `r${i + 1}`)).flat();
	const index = buildIndex([...old, ...call("read", { path: "new.ts" }, kb(4), "r16")]);
	const base = { index, contextTokens: index.estimatedTokens, budget: 1_000_000, settings, force: true, exemptTools: exempt };
	const far = planConsolidation({ ...base, pending: [{ handle: "r2" }] })!;
	assert.equal(Math.round(far.rewriteTokens), Math.round(far.contextAfter), "r2 lies ~28 blocks back: full rewrite");
	const near = planConsolidation({ ...base, pending: [{ handle: "r15" }] })!;
	assert.ok(near.rewriteTokens < near.contextAfter * 0.2, "r15 lies within the window: only the tail is rewritten");
});
