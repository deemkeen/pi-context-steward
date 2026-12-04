/**
 * Pin-preserving compaction. Hooks `session_before_compact` (threshold, overflow and manual)
 * and produces the summary with Pi's own summarizer, adding:
 *   - instructions that keep the notes of pruned-result stubs,
 *   - the pinned facts, appended verbatim (not left to the summarizer),
 *   - read/modified file lists in the same format Pi uses.
 * On any failure it returns undefined, and Pi falls back to its default compaction.
 */

import type { Context, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	type ExtensionContext,
	generateSummaryWithUsage,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { compactionInstructions } from "./prompt.ts";

export interface CompactionOptions {
	pins: string[];
	summaryModel?: string;
	/** Model to summarize with when no summaryModel is configured (e.g. the previous, larger model). */
	fallbackModel?: Model<any>;
}

function fileList(tag: string, files: Iterable<string>): string {
	const list = [...files].sort();
	return list.length > 0 ? `\n<${tag}>\n${list.join("\n")}\n</${tag}>` : "";
}

function resolveModel(ctx: ExtensionContext, spec: string | undefined): Model<any> | undefined {
	if (!spec) return ctx.model;
	const slash = spec.indexOf("/");
	if (slash <= 0) return ctx.model;
	return ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1)) ?? ctx.model;
}

export async function stewardCompaction(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	options: CompactionOptions,
): Promise<SessionBeforeCompactResult | undefined> {
	const { preparation, signal } = event;
	const model = options.summaryModel ? resolveModel(ctx, options.summaryModel) : (options.fallbackModel ?? ctx.model);
	if (!model) return undefined;

	// Stream through Pi's model registry: it resolves auth (API keys, OAuth such as Copilot,
	// base URL overrides) at request time for any configured provider.
	const streamFn = (m: Model<any>, context: unknown, opts?: unknown) =>
		ctx.modelRegistry.streamSimple(m, context as Context, opts as ModelsSimpleStreamOptions);

	const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
	if (messages.length === 0) return undefined;

	const { text, usage } = await generateSummaryWithUsage(
		messages,
		model,
		preparation.settings.reserveTokens,
		undefined,
		undefined,
		signal,
		compactionInstructions(options.pins, event.customInstructions),
		preparation.previousSummary,
		ctx.thinkingLevel,
		streamFn,
	);
	if (!text.trim()) return undefined;

	const { read, written, edited } = preparation.fileOps;
	const modified = new Set([...written, ...edited]);
	const readOnly = [...read].filter((f) => !modified.has(f));
	const pinned =
		options.pins.length > 0 ? `\n\n## Pinned facts (verbatim)\n${options.pins.map((p) => `- ${p}`).join("\n")}` : "";

	return {
		compaction: {
			summary: `${text.trim()}${pinned}${fileList("read-files", readOnly)}${fileList("modified-files", modified)}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			usage,
			details: { readFiles: readOnly.sort(), modifiedFiles: [...modified].sort(), steward: { pins: options.pins.length } },
		},
	};
}
