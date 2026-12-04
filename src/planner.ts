/**
 * Consolidation planner (pure, no Pi imports).
 *
 * Cache economics drive the design. With Anthropic-style prompt caching a cached token costs
 * roughly 1/20 of a fresh one and a cache write costs more than plain input. Editing a message
 * at position p invalidates the cached prefix from p onward, so the next request re-writes
 * everything after p. Consequences:
 *
 *   1. Never edit history piecemeal. Queue edits and apply them in one batch ("consolidation").
 *   2. Consolidate when the context nears the budget (soft limit), where it replaces or postpones
 *      a compaction, or when the model explicitly asks for it.
 *   3. Once the cache is broken at p, every further edit after p is free. Safe candidates after p
 *      ride along, and long meters after p are shortened.
 *
 * Anthropic checks for cached prefixes only about 20 content blocks back from the request's
 * cache breakpoint (the last block). An edit further back than that cannot reuse any cached
 * conversation prefix, so the next request re-writes the whole conversation. In practice every
 * soft-limit consolidation is a full rewrite; the cost model below accounts for that, and the
 * policy makes each consolidation count (free enough to justify it, go deep enough to be rare).
 *
 * Besides tool results, the planner can shorten large *inputs* of the model's own tool calls
 * (file contents passed to write/edit, long heredoc scripts) once the call has succeeded. In
 * write-heavy phases these inputs are a large, otherwise untouchable share of the context.
 */

import type { ContextIndex, IndexedResult } from "./context-index.ts";

export interface PruneRequest {
	handle: string;
	note?: string;
}

export type PruneReason = "requested" | "stale-read" | "repeated-command" | "listing" | "old-output" | "old-read";

export interface PlannedPrune {
	result: IndexedResult;
	reason: PruneReason;
	note?: string;
	/** Handle of the later result that made this one stale. */
	supersededBy?: string;
}

export interface PlannerSettings {
	/** Shorten large inputs of successful tool calls. */
	elideInputs: boolean;
	softRatio: number;
	targetRatio: number;
	minFreeRatio: number;
	protectRecentResults: number;
	protectTailRatio: number;
}

export interface Prices {
	/** USD per million tokens. */
	cacheRead: number;
	cacheWrite: number;
}

export interface PlanInput {
	index: ContextIndex;
	/** Pi's current estimate of the full context (includes system prompt and tools). */
	contextTokens: number;
	budget: number;
	settings: PlannerSettings;
	pending: PruneRequest[];
	force: boolean;
	/** Tools whose results are never pruned (the steward's own tools). */
	exemptTools: ReadonlySet<string>;
	prices?: Prices;
}

export interface Plan {
	trigger: "soft-limit" | "requested";
	prunes: PlannedPrune[];
	/** Results whose producing tool call gets its large input shortened. */
	elisions: IndexedResult[];
	restamps: IndexedResult[];
	contextBefore: number;
	freedTokens: number;
	contextAfter: number;
	/** Scaled token position of the first edited result. */
	earliestPosition: number;
	/** Tokens the next request writes to the cache again (whole conversation unless the first edit is recent). */
	rewriteTokens: number;
	estRewriteCost?: number;
	estSavedPerRequest?: number;
	breakEvenRequests?: number;
	/** Requests that could not be honored (unknown handle, already pruned, out of context). */
	ignored: PruneRequest[];
}

/** Rough size of a stub that replaces a pruned result. */
export const STUB_TOKENS = 60;
/** Rough size of what remains of an elided input (head, tail, marker). */
export const ELIDED_KEEP_TOKENS = 150;
/** Inputs that would shrink by less than this are left alone. */
export const MIN_ELIDE_TOKENS = 400;
/** Anthropic's cache lookback window in content blocks (with a small safety margin). */
export const CACHE_LOOKBACK_BLOCKS = 18;
const MIN_AUTO_PRUNE_TOKENS = 400;
const MIN_OLD_OUTPUT_TOKENS = 1000;

const LISTING_COMMAND = /^\s*(ls|tree|find|fd|rg|grep|git\s+(status|log|diff\s+--stat|ls-files))\b/;

function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}

function filePath(r: IndexedResult): string | undefined {
	return str(r.args.path) ?? str(r.args.file_path) ?? str(r.args.filePath);
}

function isFullRead(r: IndexedResult): boolean {
	return r.args.offset === undefined && r.args.limit === undefined;
}

function sameRange(a: IndexedResult, b: IndexedResult): boolean {
	return a.args.offset === b.args.offset && a.args.limit === b.args.limit;
}

/** Finds results made stale by a later result: re-read or modified file, re-run command. */
export function findStale(results: IndexedResult[]): Map<IndexedResult, { reason: PruneReason; by?: string }> {
	const stale = new Map<IndexedResult, { reason: PruneReason; by?: string }>();
	for (let i = 0; i < results.length; i++) {
		const r = results[i]!;
		if (r.isStub) continue;
		if (r.toolName === "read") {
			const path = filePath(r);
			if (!path) continue;
			for (let j = i + 1; j < results.length; j++) {
				const later = results[j]!;
				if (filePath(later) !== path) continue;
				const modifies = (later.toolName === "edit" || later.toolName === "write") && !later.isError;
				const rereads = later.toolName === "read" && !later.isError && (isFullRead(later) || sameRange(r, later));
				if (modifies || rereads) {
					stale.set(r, { reason: "stale-read", by: later.handle });
					break;
				}
			}
		} else if (r.toolName === "bash") {
			const command = str(r.args.command);
			if (!command) continue;
			for (let j = i + 1; j < results.length; j++) {
				const later = results[j]!;
				if (later.toolName === "bash" && str(later.args.command) === command) {
					stale.set(r, { reason: "repeated-command", by: later.handle });
					break;
				}
			}
		}
	}
	return stale;
}

function isListing(r: IndexedResult): boolean {
	if (r.toolName === "ls" || r.toolName === "find" || r.toolName === "grep") return true;
	return r.toolName === "bash" && LISTING_COMMAND.test(str(r.args.command) ?? "");
}

export function planConsolidation(input: PlanInput): Plan | undefined {
	const { index, contextTokens, budget, settings, pending, force, exemptTools, prices } = input;
	const soft = budget * settings.softRatio;
	const target = budget * settings.targetRatio;
	const trigger: Plan["trigger"] | undefined = force ? "requested" : contextTokens >= soft ? "soft-limit" : undefined;
	if (!trigger) return undefined;

	// Index positions are chars/4 estimates; scale them onto Pi's own context estimate.
	const scale = index.estimatedTokens > 0 && contextTokens > 0 ? contextTokens / index.estimatedTokens : 1;
	const tokensOf = (r: IndexedResult) => r.tokens * scale;
	const posOf = (r: IndexedResult) => r.position * scale;
	const gain = (r: IndexedResult) => Math.max(0, tokensOf(r) - STUB_TOKENS);

	const results = index.results;
	const protectFromOrder = results.length - settings.protectRecentResults;
	const protectFromPosition = contextTokens - settings.protectTailRatio * budget;
	const isProtected = (r: IndexedResult) =>
		r.isStub || exemptTools.has(r.toolName) || r.order >= protectFromOrder || posOf(r) >= protectFromPosition;

	// Inputs of successful calls that are large enough to be worth shortening.
	const callPosOf = (r: IndexedResult) => (r.call ? r.call.position * scale : posOf(r));
	// Only what eliding actually removes counts; an input elided before has nothing left.
	const inputGain = (r: IndexedResult) => (r.call ? r.call.elidableTokens * scale : 0);
	const elidable = (r: IndexedResult) =>
		settings.elideInputs && !!r.call && !r.isError && !exemptTools.has(r.toolName) && inputGain(r) >= MIN_ELIDE_TOKENS;

	// 1. Requests from the model: honored even inside the protected window (the model knows best).
	const chosen = new Map<IndexedResult, PlannedPrune>();
	const elided = new Set<IndexedResult>();
	const ignored: PruneRequest[] = [];
	for (const request of pending) {
		const r = index.byHandle.get(request.handle);
		if (!r || r.isStub || exemptTools.has(r.toolName)) {
			ignored.push(request);
			continue;
		}
		chosen.set(r, { result: r, reason: "requested", note: request.note });
	}

	const stale = findStale(results);
	const safe = results.filter((r) => stale.has(r) && !isProtected(r) && !chosen.has(r) && tokensOf(r) >= MIN_AUTO_PRUNE_TOKENS);
	const add = (r: IndexedResult, reason: PruneReason, by?: string) => chosen.set(r, { result: r, reason, supersededBy: by });
	const freedSoFar = () =>
		[...chosen.keys()].reduce((sum, r) => sum + gain(r), 0) + [...elided].reduce((sum, r) => sum + inputGain(r), 0);
	// The input of a pruned result's call goes with it when it is large (same unit of work).
	const elideInputsOfChosen = () => {
		for (const r of chosen.keys()) if (elidable(r)) elided.add(r);
	};

	if (trigger === "soft-limit") {
		for (const r of safe) add(r, stale.get(r)!.reason, stale.get(r)!.by);
		elideInputsOfChosen();
		const need = contextTokens - target;
		let freed = freedSoFar();
		// Large inputs of older successful calls: the work is done and on disk, so this is cheap to lose.
		for (const r of results) {
			if (freed >= need) break;
			if (!elided.has(r) && !isProtected(r) && elidable(r)) {
				elided.add(r);
				freed += inputGain(r);
			}
		}
		const open = (r: IndexedResult) => !chosen.has(r) && !isProtected(r) && !r.isError;
		const tiers: Array<[PruneReason, (r: IndexedResult) => boolean]> = [
			["listing", (r) => isListing(r) && tokensOf(r) >= MIN_AUTO_PRUNE_TOKENS],
			["old-output", (r) => r.toolName !== "read" && !isListing(r) && tokensOf(r) >= MIN_OLD_OUTPUT_TOKENS],
			["old-read", (r) => r.toolName === "read" && tokensOf(r) >= MIN_OLD_OUTPUT_TOKENS],
		];
		for (const [reason, match] of tiers) {
			for (const r of results) {
				if (freed >= need) break;
				if (open(r) && match(r)) {
					add(r, reason);
					freed += gain(r);
				}
			}
		}
		if (freed < settings.minFreeRatio * budget) return undefined; // not worth a cache rewrite
	} else {
		if (chosen.size === 0) return undefined;
		elideInputsOfChosen();
	}

	// Free riders: once the cache breaks at the first edit, safe edits after it cost nothing extra.
	const firstEdit = () =>
		Math.min(...[...chosen.keys()].map(posOf), ...[...elided].map(callPosOf), Number.POSITIVE_INFINITY);
	const breakAt = firstEdit();
	for (const r of safe) if (!chosen.has(r) && posOf(r) >= breakAt) add(r, stale.get(r)!.reason, stale.get(r)!.by);
	for (const r of results) if (!elided.has(r) && !isProtected(r) && elidable(r) && callPosOf(r) >= breakAt) elided.add(r);
	elideInputsOfChosen();

	const prunes = [...chosen.values()].sort((a, b) => a.result.order - b.result.order);
	const elisions = [...elided].sort((a, b) => a.order - b.order);
	const earliestPosition = firstEdit();
	const restamps = results.filter((r) => !chosen.has(r) && r.hasLongMeter && posOf(r) >= earliestPosition && !!r.handle);
	const freedTokens = freedSoFar();
	const contextAfter = Math.max(0, contextTokens - freedTokens);
	// Within the lookback window the cache resumes right before the first edit; beyond it the
	// whole conversation is written again.
	const earliestBlock = Math.min(
		...[...chosen.keys()].map((r) => r.block),
		...[...elided].map((r) => r.call?.block ?? r.block),
		Number.POSITIVE_INFINITY,
	);
	const withinLookback = index.totalBlocks - earliestBlock <= CACHE_LOOKBACK_BLOCKS;
	const rewriteTokens = withinLookback ? Math.max(0, contextAfter - earliestPosition) : contextAfter;

	const plan: Plan = {
		trigger,
		prunes,
		elisions,
		restamps,
		contextBefore: contextTokens,
		freedTokens,
		contextAfter,
		earliestPosition,
		rewriteTokens,
		ignored,
	};
	if (prices && prices.cacheRead > 0) {
		plan.estRewriteCost = (rewriteTokens * Math.max(0, prices.cacheWrite - prices.cacheRead)) / 1e6;
		plan.estSavedPerRequest = (freedTokens * prices.cacheRead) / 1e6;
		plan.breakEvenRequests = plan.estSavedPerRequest > 0 ? plan.estRewriteCost / plan.estSavedPerRequest : undefined;
	}
	return plan;
}
