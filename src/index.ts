/**
 * context-steward: context awareness and cache-aware context management for Pi.
 *
 * Three layers:
 *   1. Meter: every tool result gets a persisted meter (handle, size, context vs. budget).
 *   2. Levers: `context_prune` (queue results for removal, with a note that replaces them)
 *      and `context_pin` (facts that survive compaction verbatim).
 *   3. Safety net: batched consolidation at a soft limit via Pi `context_edit` entries
 *      (model requests first, then stale results, then old listings/outputs), and a
 *      pin-preserving compaction hook for the hard limit.
 *
 * Modes: off (metrics only), meter (layer 1), net (layers 1 and 3), full (all layers). See README.md.
 */

import type { ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import {
	type BoundaryResult,
	type BoundaryState,
	estimateTokens,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { stewardCompaction } from "./compaction.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	defaultConfigFile,
	ensureDefaultConfig,
	loadConfigLayers,
	autoMode,
	isManaged,
	type PiThreshold,
	projectConfigPath,
	readConfig,
	resolveBudget,
	type StewardConfig,
	type StewardMode,
} from "./config.ts";
import { buildIndex, type MessageEstimator, type ProjectedLike } from "./context-index.ts";
import { estimateContentTokens, fmtTokens, formatMeter, parseHandle, withoutMeter } from "./meter.ts";
import { Metrics } from "./metrics.ts";
import { planConsolidation, type PruneRequest } from "./planner.ts";
import { fullPrompt, meterPrompt, netPrompt } from "./prompt.ts";
import { elideArgs } from "./elide.ts";
import { buildStub, offload, restampContent } from "./stubs.ts";

const CUSTOM_TYPE = "context-steward";
const PRUNE_TOOL = "context_prune";
const PIN_TOOL = "context_pin";
const STEWARD_TOOLS: ReadonlySet<string> = new Set([PRUNE_TOOL, PIN_TOOL]);
const MAX_PINS = 30;
const MAX_PIN_CHARS = 300;

interface QueuedPrune extends PruneRequest {
	tokens: number;
}

interface Pin {
	id: number;
	text: string;
}

interface PruneDetails {
	queued: QueuedPrune[];
	now: boolean;
}

interface PinDetails {
	pins: Pin[];
	nextPinId: number;
}

type ResultContent = (TextContent | ImageContent)[];

export default function contextSteward(pi: ExtensionAPI) {
	pi.registerFlag("steward-mode", { type: "string", description: "context-steward mode: off | meter | net | full" });
	pi.registerFlag("steward-budget", { type: "string", description: "context-steward working budget in tokens" });
	pi.registerFlag("steward-label", { type: "string", description: "context-steward label for metrics (experiment run)" });
	pi.registerFlag("steward-summary-model", { type: "string", description: "provider/model for compaction summaries" });

	let config: StewardConfig = readConfig(() => undefined);
	let metrics = new Metrics(config.metricsPath);

	/** Effective mode after resolving "auto". */
	let mode: StewardMode = "net";
	let modeSource = "default";
	/** The model in use before the last switch (a larger one can still write a compaction summary). */
	let previousModel: Model<any> | undefined;
	let configSources: string[] = [];
	let configErrors: string[] = [];
	let budget = 128_000;
	let soft = budget * config.softRatio;
	let piThreshold = budget;
	let nextHandle = 1;
	let turnAccum = 0;
	let lastPromptTokens = 0;
	let forceConsolidation = false;
	let requestsAtLastConsolidation = -1;
	const pending = new Map<string, QueuedPrune>();
	let pins: Pin[] = [];
	let nextPinId = 1;
	const counters = { requests: 0, consolidations: 0, compactions: 0, prunedResults: 0, freedTokens: 0 };

	const estimate = estimateTokens as unknown as MessageEstimator;

	// ---------------------------------------------------------------- configuration

	function computePiThreshold(ctx: ExtensionContext): PiThreshold {
		const model = ctx.model;
		if (!model) return { tokens: budget, explicit: false };
		const comp = ((pi.getSettings() as { compaction?: Record<string, unknown> }).compaction ?? {}) as {
			enabled?: boolean;
			reserveTokens?: number;
			modelOverrides?: Record<string, { reserveTokens?: number }>;
		};
		if (comp.enabled === false) return { tokens: Number.POSITIVE_INFINITY, explicit: false };
		const override = comp.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens;
		const reserve = override ?? comp.reserveTokens ?? 16_384;
		return { tokens: model.contextWindow - reserve, explicit: override !== undefined || comp.reserveTokens !== undefined };
	}

	function settingsHint(ctx: ExtensionContext): string | undefined {
		const model = ctx.model;
		if (!model || Math.abs(piThreshold - budget) <= budget * 0.02) return undefined;
		const reserve = model.contextWindow - budget;
		const snippet = JSON.stringify(
			{ compaction: { modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens: reserve } } } },
			null,
			2,
		);
		const at = Number.isFinite(piThreshold) ? fmtTokens(piThreshold) : "never (auto-compaction disabled)";
		return `Pi compacts at ${at}, but the steward budget is ${fmtTokens(budget)}. Add to ~/.pi/agent/settings.json:\n${snippet}`;
	}

	function configure(ctx: ExtensionContext): void {
		const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		let trusted = false;
		try {
			trusted = ctx.isProjectTrusted();
		} catch {
			trusted = false;
		}
		const { layers, errors } = loadConfigLayers(ctx.cwd, trusted);
		configSources = layers.map((l) => l.path);
		configErrors = errors;
		config = readConfig((name) => pi.getFlag(name), layers, modelKey);
		metrics = new Metrics(config.metricsPath);
		const threshold = computePiThreshold(ctx);
		piThreshold = threshold.tokens;
		budget = resolveBudget(config, ctx.model?.contextWindow, threshold);
		soft = Math.round(budget * config.softRatio);
		if (config.mode === "auto") {
			const auto = autoMode(budget);
			mode = auto.mode;
			modeSource = `auto (${auto.reason})`;
		} else {
			mode = config.mode;
			modeSource = "config";
		}
		metrics.context = {
			sessionId: ctx.sessionManager.getSessionId(),
			label: config.label,
			mode,
			model: modelKey ?? "",
		};
	}

	function applyToolActivation(): void {
		const active = pi.getActiveTools();
		if (mode === "full") {
			const missing = [...STEWARD_TOOLS].filter((t) => !active.includes(t));
			if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
		} else if (active.some((t) => STEWARD_TOOLS.has(t))) {
			pi.setActiveTools(active.filter((t) => !STEWARD_TOOLS.has(t)));
		}
	}

	/** Rebuild handle counter, queued prunes and pins from the active branch (branch-correct state). */
	function rebuildFromBranch(ctx: ExtensionContext): void {
		nextHandle = 1;
		pending.clear();
		pins = [];
		nextPinId = 1;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				const msg = entry.message;
				const handle = parseHandle(msg.content);
				if (handle) nextHandle = Math.max(nextHandle, Number(handle.slice(1)) + 1);
				if (msg.toolName === PRUNE_TOOL) {
					const details = msg.details as Partial<PruneDetails> | undefined;
					for (const q of details?.queued ?? []) pending.set(q.handle, q);
				} else if (msg.toolName === PIN_TOOL) {
					const details = msg.details as Partial<PinDetails> | undefined;
					if (details?.pins) {
						pins = details.pins;
						nextPinId = details.nextPinId ?? nextPinId;
					}
				}
			} else if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
				const data = entry.data as { applied?: string[]; dropped?: string[] } | undefined;
				for (const h of [...(data?.applied ?? []), ...(data?.dropped ?? [])]) pending.delete(h);
			}
		}
	}

	function updateStatus(ctx: ExtensionContext, tokens?: number): void {
		if (!ctx.hasUI || mode === "off") return;
		const t = tokens ?? currentTokens(ctx);
		const queued = [...pending.values()].reduce((s, q) => s + q.tokens, 0);
		const parts = [`ctx ${fmtTokens(t)}/${fmtTokens(budget)}`];
		if (isManaged(mode)) {
			if (queued > 0) parts.push(`queued ${fmtTokens(queued)}`);
			parts.push(`cons ${counters.consolidations}`, `comp ${counters.compactions}`);
		}
		ctx.ui.setStatus(CUSTOM_TYPE, parts.join(" · "));
	}

	/**
	 * Which model should write a compaction summary of `tokens` tokens: the configured summaryModel
	 * (resolved in compaction.ts), else the current model, unless its window is too small for the
	 * history and the previous model's window is large enough.
	 */
	function summaryModelFor(ctx: ExtensionContext, tokens: number): Model<any> | undefined {
		if (config.summaryModel) return undefined;
		const current = ctx.model;
		if (!current || tokens <= current.contextWindow * 0.8) return current;
		if (previousModel && previousModel.contextWindow * 0.8 > tokens) return previousModel;
		return undefined;
	}

	/** Pi's context estimate; right after a compaction it is unknown, then estimate the projection. */
	function currentTokens(ctx: ExtensionContext): number {
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens != null) return tokens;
		try {
			const projection = ctx.sessionManager.buildSessionProjection();
			return buildIndex(projection.entries as unknown as ProjectedLike[], estimate).estimatedTokens;
		} catch {
			return lastPromptTokens;
		}
	}

	function offloadDir(ctx: ExtensionContext): string {
		let base: string;
		try {
			base = ctx.sessionManager.getSessionDir() || tmpdir();
		} catch {
			base = tmpdir();
		}
		return join(base, "context-steward", ctx.sessionManager.getSessionId());
	}

	// ---------------------------------------------------------------- session lifecycle

	pi.on("session_start", async (event, ctx) => {
		const created = ensureDefaultConfig();
		configure(ctx);
		if (created) {
			metrics.write("config_created", { path: created });
			if (ctx.hasUI) ctx.ui.notify(`context-steward: wrote default config to ${created}`, "info");
		}
		applyToolActivation();
		rebuildFromBranch(ctx);
		metrics.write("session", {
			reason: event.reason,
			budget,
			soft,
			piThreshold: Number.isFinite(piThreshold) ? piThreshold : null,
			contextWindow: ctx.model?.contextWindow ?? null,
			modeSource,
			configSources,
		});
		if (configErrors.length > 0) {
			metrics.write("config_error", { errors: configErrors });
			if (ctx.hasUI) ctx.ui.notify(`context-steward config:\n${configErrors.join("\n")}`, "error");
		}
		const hint = settingsHint(ctx);
		if (hint && mode !== "off" && ctx.hasUI) ctx.ui.notify(hint, "warning");
		updateStatus(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => rebuildFromBranch(ctx));

	pi.on("model_select", async (event, ctx) => {
		previousModel = event.previousModel;
		configure(ctx);
		applyToolActivation();
		metrics.write("model", { budget, soft, piThreshold: Number.isFinite(piThreshold) ? piThreshold : null });
		const tokens = currentTokens(ctx);
		const model = ctx.model;
		if (model && tokens > budget) {
			const summarizer = summaryModelFor(ctx, tokens);
			const name = (m: Model<any>) => `${m.provider}/${m.id}`;
			const lines = [
				`context-steward: the context (${fmtTokens(tokens)}) is larger than the budget of ${name(model)} (${fmtTokens(budget)}).`,
				`Pi will compact before the next request; the summary is written by ${config.summaryModel ?? (summarizer ? name(summarizer) : name(model))}.`,
			];
			if (!config.summaryModel && tokens > model.contextWindow * 0.8 && !summarizer) {
				lines.push("This model's window may be too small to summarize that much. Switch back and run /compact first, or set summaryModel.");
			} else if (summarizer && summarizer !== model && !config.summaryModel) {
				lines.push("(The previous model is used because this model's window is too small for the summary.)");
			}
			lines.push("To control what the summary keeps, switch back and run /compact first.");
			metrics.write("model_switch_over_budget", { tokens, budget, summarizer: summarizer ? name(summarizer) : null });
			if (ctx.hasUI) ctx.ui.notify(lines.join("\n"), "warning");
		}
		updateStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		metrics.write("session_end", { ...counters, pending: pending.size, pins: pins.length });
	});

	// ---------------------------------------------------------------- prompt

	pi.on("before_agent_start", async (event) => {
		if (mode === "off") return undefined;
		if (event.systemPrompt.includes("## Context steward") || event.systemPrompt.includes("## Context meter")) return undefined;
		const numbers = { budget, soft, piThreshold: Number.isFinite(piThreshold) ? Math.min(piThreshold, budget) : budget };
		const section =
			mode === "full" ? fullPrompt(numbers) : mode === "net" ? netPrompt(numbers) : meterPrompt(numbers);
		return { systemPrompt: `${event.systemPrompt}\n\n${section}` };
	});

	// ---------------------------------------------------------------- meter

	pi.on("turn_start", async () => {
		turnAccum = 0;
	});

	pi.on("tool_result", async (event, ctx) => {
		if (mode === "off" || event.parentToolCallId) return undefined;
		const resultTokens = estimateContentTokens(event.content);
		const base = currentTokens(ctx);
		turnAccum += resultTokens;
		const contextTokens = base + turnAccum;
		const handle = isManaged(mode) ? `r${nextHandle++}` : undefined;
		const queuedTokens = mode === "full" ? [...pending.values()].reduce((s, q) => s + q.tokens, 0) : 0;
		const meter = formatMeter({
			handle,
			resultTokens,
			contextTokens,
			budget,
			softAt: isManaged(mode) ? soft : undefined,
			queuedTokens,
		});
		const content: ResultContent = [...event.content, { type: "text", text: meter }];
		return event.structuredContent !== undefined ? { content, structuredContent: event.structuredContent } : { content };
	});

	pi.on("message_end", async (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant") return undefined;
		const u = message.usage;
		lastPromptTokens = u.input + u.cacheRead + u.cacheWrite;
		counters.requests++;
		metrics.write("request", {
			input: u.input,
			output: u.output,
			cacheRead: u.cacheRead,
			cacheWrite: u.cacheWrite,
			cost: u.cost?.total ?? 0,
			prompt: lastPromptTokens,
			stopReason: message.stopReason,
		});
		updateStatus(ctx, lastPromptTokens + u.output);
		return undefined;
	});

	// ---------------------------------------------------------------- consolidation

	async function consolidate(event: BoundaryState, ctx: ExtensionContext): Promise<BoundaryResult | undefined> {
		if (!isManaged(mode) || event.outcome !== "completed") return undefined;
		// turn_end and agent_before_settle can both fire without a model request in between;
		// the second one would plan on a stale token count.
		if (counters.requests === requestsAtLastConsolidation && !forceConsolidation) return undefined;
		const index = buildIndex(event.context.contextEntries as unknown as ProjectedLike[], estimate);
		const contextTokens = ctx.getContextUsage()?.tokens ?? index.estimatedTokens;
		const force = forceConsolidation;
		forceConsolidation = false;
		const cost = ctx.model?.cost;
		const plan = planConsolidation({
			index,
			contextTokens,
			budget,
			settings: config,
			pending: [...pending.values()],
			force,
			exemptTools: STEWARD_TOOLS,
			prices: cost ? { cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite } : undefined,
		});
		if (!plan) return undefined;

		const dir = offloadDir(ctx);
		const drafts: SessionBoundaryDraft[] = [];
		for (const p of plan.prunes) {
			const path = offload(dir, p.result);
			drafts.push({
				type: "context_edit",
				targetId: p.result.entryId,
				replacement: { content: [{ type: "text", text: buildStub(p, path) }] },
			});
		}

		// Shortened inputs: one edit per assistant message, all its affected tool calls rewritten,
		// every other block (text, thinking with its signature) left exactly as it is.
		const elideByEntry = new Map<string, Map<string, string | undefined>>();
		for (const r of plan.elisions) {
			if (!r.call) continue;
			const calls = elideByEntry.get(r.call.entryId) ?? new Map<string, string | undefined>();
			calls.set(r.toolCallId, r.handle);
			elideByEntry.set(r.call.entryId, calls);
		}
		for (const [entryId, calls] of elideByEntry) {
			const blocks = index.assistants.get(entryId);
			if (!blocks) continue;
			const content = blocks.map((b) =>
				b.type === "toolCall" && b.id && calls.has(b.id) ? { ...b, arguments: elideArgs(b.arguments ?? {}, calls.get(b.id)) } : b,
			);
			drafts.push({ type: "context_edit", targetId: entryId, replacement: { content: content as never } });
		}

		// The newest result gets a fresh meter that reports the consolidation; it lies in the
		// rewritten region, so this is free. Older long meters there are shortened.
		const newest = index.results[index.results.length - 1];
		const prunedSet = new Set(plan.prunes.map((p) => p.result));
		for (const r of plan.restamps) {
			if (r === newest) continue;
			drafts.push({ type: "context_edit", targetId: r.entryId, replacement: { content: restampContent(r) } });
		}
		if (newest && newest.handle && !prunedSet.has(newest)) {
			const notice = formatMeter({
				handle: newest.handle,
				resultTokens: newest.tokens,
				contextTokens: plan.contextAfter,
				budget,
				softAt: soft,
				queuedTokens: 0,
			}).replace(
				/⟧$/,
				` · consolidated: ${plan.prunes.length} results pruned${plan.elisions.length > 0 ? `, ${plan.elisions.length} inputs shortened` : ""}, ${fmtTokens(plan.freedTokens)} freed⟧`,
			);
			drafts.push({
				type: "context_edit",
				targetId: newest.entryId,
				replacement: { content: [...withoutMeter(newest.content), { type: "text", text: notice }] },
			});
		}

		const applied = plan.prunes.map((p) => p.result.handle).filter((h): h is string => !!h);
		const dropped = plan.ignored.map((i) => i.handle);
		drafts.push({
			type: "custom",
			customType: CUSTOM_TYPE,
			data: {
				kind: "consolidation",
				trigger: plan.trigger,
				applied,
				dropped,
				elided: plan.elisions.map((r) => r.handle ?? r.toolCallId),
				freed: Math.round(plan.freedTokens),
			},
		});
		for (const h of [...applied, ...dropped]) pending.delete(h);

		counters.consolidations++;
		requestsAtLastConsolidation = counters.requests;
		counters.prunedResults += plan.prunes.length;
		counters.freedTokens += plan.freedTokens;
		metrics.write("consolidation", {
			trigger: plan.trigger,
			contextBefore: Math.round(plan.contextBefore),
			contextAfter: Math.round(plan.contextAfter),
			freed: Math.round(plan.freedTokens),
			pruned: plan.prunes.length,
			reasons: plan.prunes.reduce<Record<string, number>>((acc, p) => {
				acc[p.reason] = (acc[p.reason] ?? 0) + 1;
				return acc;
			}, {}),
			restamped: plan.restamps.length,
			elidedInputs: plan.elisions.length,
			elidedTokens: Math.round(plan.elisions.reduce((sum, r) => sum + (r.call?.argsTokens ?? 0), 0)),
			earliestPosition: Math.round(plan.earliestPosition),
			rewriteTokens: Math.round(plan.rewriteTokens),
			estRewriteCost: plan.estRewriteCost,
			estSavedPerRequest: plan.estSavedPerRequest,
			breakEvenRequests: plan.breakEvenRequests,
		});
		updateStatus(ctx, plan.contextAfter);
		return { entries: [...event.entries, ...drafts] };
	}

	pi.on("turn_end", async (event, ctx) => consolidate(event, ctx));
	pi.on("agent_before_settle", async (event, ctx) => consolidate(event, ctx));

	// ---------------------------------------------------------------- compaction

	pi.on("session_before_compact", async (event, ctx) => {
		metrics.write("compaction_start", { reason: event.reason, tokensBefore: event.preparation.tokensBefore });
		if (!isManaged(mode)) return undefined;
		try {
			return await stewardCompaction(event, ctx, {
				pins: pins.map((p) => p.text),
				summaryModel: config.summaryModel,
				fallbackModel: summaryModelFor(ctx, event.preparation.tokensBefore),
			});
		} catch (error) {
			if (event.signal.aborted) throw error;
			metrics.write("steward_compaction_error", { message: error instanceof Error ? error.message : String(error) });
			return undefined; // Pi falls back to its default compaction
		}
	});

	pi.on("session_compact", async (event, ctx) => {
		counters.compactions++;
		metrics.write("compaction", {
			reason: event.reason,
			fromExtension: event.fromExtension,
			tokensBefore: event.compactionEntry.tokensBefore,
			summaryCost: event.compactionEntry.usage?.cost?.total ?? 0,
		});
		updateStatus(ctx);
	});

	pi.on("session_compact_failed", async (event) => {
		metrics.write("compaction_failed", { reason: event.reason, aborted: event.aborted, error: event.errorMessage });
	});

	// ---------------------------------------------------------------- tools

	const PruneParams = Type.Object({
		items: Type.Array(
			Type.Object({
				id: Type.String({ description: "Result handle from the meter, e.g. r12" }),
				note: Type.Optional(
					Type.String({ description: "What is worth keeping from this result. Replaces its content in your context." }),
				),
			}),
			{ minItems: 1 },
		),
		now: Type.Optional(
			Type.Boolean({
				description:
					"Apply at the end of this turn instead of at the next consolidation. Rewrites the prompt cache from the earliest pruned result onward.",
			}),
		),
	});

	pi.registerTool({
		name: PRUNE_TOOL,
		label: "Context prune",
		description:
			"Mark tool results you no longer need, by handle (r12). Each is replaced by a short stub carrying your note " +
			"and the path of a file with the full original. Changes are batched: they take effect at the next consolidation " +
			"(near the soft limit) unless now is true.",
		promptSnippet: "Mark tool results you no longer need; a note you give replaces them",
		parameters: PruneParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const projection = ctx.sessionManager.buildSessionProjection();
			const index = buildIndex(projection.entries as unknown as ProjectedLike[], estimate);
			const accepted: QueuedPrune[] = [];
			const rejected: string[] = [];
			for (const item of params.items) {
				const handle = `r${item.id.trim().replace(/^r/i, "")}`;
				const r = index.byHandle.get(handle);
				if (!r) rejected.push(`${item.id}: not in context`);
				else if (r.isStub) rejected.push(`${handle}: already pruned`);
				else if (STEWARD_TOOLS.has(r.toolName)) rejected.push(`${handle}: steward results are not pruned`);
				else {
					const q: QueuedPrune = { handle, note: item.note, tokens: r.tokens };
					pending.set(handle, q);
					accepted.push(q);
				}
			}
			const now = params.now === true && accepted.length > 0;
			if (now) forceConsolidation = true;
			metrics.write("prune_request", { handles: accepted.map((q) => q.handle), rejected: rejected.length, now });

			const lines: string[] = [];
			if (accepted.length > 0) {
				const sum = accepted.reduce((s, q) => s + q.tokens, 0);
				lines.push(`Queued ${accepted.map((q) => q.handle).join(", ")} (≈${fmtTokens(sum)} tokens).`);
				if (now) lines.push("They are applied at the end of this turn.");
				else {
					const current = currentTokens(ctx);
					lines.push(
						`They are applied at the next consolidation, at ≈${fmtTokens(soft)} tokens (now ≈${fmtTokens(current)}). ` +
							"Pass now: true to apply them at the end of this turn.",
					);
				}
			}
			if (rejected.length > 0) lines.push(`Not queued: ${rejected.join("; ")}.`);
			const details: PruneDetails = { queued: accepted, now };
			return { content: [{ type: "text", text: lines.join("\n") }], details };
		},
	});

	const PinParams = Type.Object({
		add: Type.Optional(Type.Array(Type.String(), { description: "Facts to pin; short and self-contained, one per item." })),
		remove: Type.Optional(Type.Array(Type.Number(), { description: "Ids of pins to remove." })),
	});

	pi.registerTool({
		name: PIN_TOOL,
		label: "Context pin",
		description:
			"Pin facts that must survive compaction word for word (decisions, constraints, key paths, open problems). " +
			"Pinned facts are appended verbatim to every compaction summary. Remove pins that no longer hold.",
		promptSnippet: "Pin facts that must survive compaction word for word",
		parameters: PinParams,
		async execute(_toolCallId, params) {
			const removed = new Set(params.remove ?? []);
			pins = pins.filter((p) => !removed.has(p.id));
			const skipped: string[] = [];
			for (const raw of params.add ?? []) {
				const text = raw.trim().slice(0, MAX_PIN_CHARS);
				if (!text) continue;
				if (pins.length >= MAX_PINS) {
					skipped.push(text);
					continue;
				}
				pins.push({ id: nextPinId++, text });
			}
			metrics.write("pin", { pins: pins.length, removed: removed.size, skipped: skipped.length });
			const list = pins.length > 0 ? pins.map((p) => `p${p.id}: ${p.text}`).join("\n") : "(none)";
			const note = skipped.length > 0 ? `\nLimit of ${MAX_PINS} pins reached; not added: ${skipped.length}.` : "";
			const details: PinDetails = { pins: [...pins], nextPinId };
			return { content: [{ type: "text", text: `Pinned facts:\n${list}${note}` }], details };
		},
	});

	// ---------------------------------------------------------------- command

	pi.registerCommand("steward", {
		description: "context-steward status; '/steward init' creates .pi/context-steward.json in this project",
		handler: async (args, ctx) => {
			if (args.trim() === "init") {
				const path = projectConfigPath(ctx.cwd);
				if (existsSync(path)) {
					ctx.ui.notify(`${path} exists already; edit it and run /reload.`, "warning");
					return;
				}
				const project = { ...defaultConfigFile(), models: ctx.model ? { [`${ctx.model.provider}/${ctx.model.id}`]: {} } : {} };
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, `${JSON.stringify(project, null, 2)}\n`, "utf8");
				ctx.ui.notify(`Wrote ${path}. Edit it and run /reload.`, "info");
				return;
			}
			const queued = [...pending.values()];
			const lines = [
				`mode ${mode} · ${modeSource}${config.label ? ` · label ${config.label}` : ""}`,
				`context ${fmtTokens(currentTokens(ctx))} / budget ${fmtTokens(budget)} · consolidation at ${fmtTokens(soft)} · Pi compaction at ${Number.isFinite(piThreshold) ? fmtTokens(piThreshold) : "off"}`,
				`requests ${counters.requests} · consolidations ${counters.consolidations} (${counters.prunedResults} results, ${fmtTokens(counters.freedTokens)} freed) · compactions ${counters.compactions}`,
				`queued: ${queued.length > 0 ? queued.map((q) => `${q.handle} (${fmtTokens(q.tokens)})`).join(", ") : "none"}`,
				`pins: ${pins.length > 0 ? pins.map((p) => `p${p.id}`).join(", ") : "none"}`,
				`config: ${configSources.length > 0 ? configSources.join(", ") : "defaults (no context-steward.json)"}`,
				`metrics: ${config.metricsPath}`,
			];
			if (configErrors.length > 0) lines.push("", "Config errors:", ...configErrors);
			const hint = settingsHint(ctx);
			if (hint) lines.push("", hint);
			ctx.ui.notify(lines.join("\n"), hint || configErrors.length > 0 ? "warning" : "info");
		},
	});
}
