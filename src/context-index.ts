/**
 * A flat view of the model-visible context: every tool result with its handle, size,
 * position (tokens before it) and the arguments of the call that produced it.
 *
 * Built from Pi's session projection, i.e. after compaction and after earlier context edits.
 */

import { elidableChars } from "./elide.ts";
import { estimateContentTokens, hasLongMeter, isStub, parseHandle, type ResultContent } from "./meter.ts";

/** Minimal shape of Pi's ProjectedSessionEntry that the index needs. */
export interface ProjectedLike {
	sourceEntry: { id: string };
	messages: MessageLike[];
}

export type MessageLike =
	| { role: "toolResult"; toolCallId: string; toolName: string; content: ResultContent; isError: boolean }
	| { role: "assistant"; content: Array<{ type: string; id?: string; name?: string; arguments?: Record<string, unknown> }> }
	| { role: string; content?: unknown };

/** The assistant tool call that produced a result. */
export interface CallRef {
	/** Entry id of the assistant message that holds the call. */
	entryId: string;
	/** Estimated tokens of all context before that assistant message. */
	position: number;
	/** Estimated tokens of the call's JSON arguments. */
	argsTokens: number;
	/** Estimated tokens that eliding the input would remove (0: nothing to elide). */
	elidableTokens: number;
	/** Content-block number of the assistant message (for the prompt-cache lookback). */
	block: number;
}

export interface IndexedResult {
	entryId: string;
	handle?: string;
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	content: ResultContent;
	tokens: number;
	/** Estimated tokens of all context before this result. */
	position: number;
	/** Running number among tool results in the current context (0 = oldest). */
	order: number;
	isError: boolean;
	isStub: boolean;
	hasLongMeter: boolean;
	call?: CallRef;
	/** Content-block number of this result, counted from the start of the conversation. */
	block: number;
}

export interface ContextIndex {
	results: IndexedResult[];
	byHandle: Map<string, IndexedResult>;
	/** Current content of every assistant message, by entry id (to rebuild it with shortened inputs). */
	assistants: Map<string, AssistantBlock[]>;
	/** Estimated tokens of the whole projected context (messages only, no system prompt). */
	estimatedTokens: number;
	/** Number of content blocks in the projected context. */
	totalBlocks: number;
}

export type AssistantBlock = { type: string; id?: string; name?: string; arguments?: Record<string, unknown> };

export type MessageEstimator = (message: MessageLike) => number;

/** Fallback estimator (chars/4) for messages Pi's estimator is not given for. */
export function roughEstimate(message: MessageLike): number {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return Math.ceil(content.length / 4);
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content as Array<Record<string, unknown>>) {
		if (typeof block.text === "string") chars += block.text.length;
		else if (typeof block.thinking === "string") chars += block.thinking.length;
		else if (block.type === "toolCall") chars += JSON.stringify(block.arguments ?? {}).length + String(block.name ?? "").length;
		else if (block.type === "image") chars += 4800;
	}
	return Math.ceil(chars / 4);
}

export function buildIndex(entries: ProjectedLike[], estimate: MessageEstimator = roughEstimate): ContextIndex {
	const callArgs = new Map<string, Record<string, unknown>>();
	const callRefs = new Map<string, CallRef>();
	const assistants = new Map<string, AssistantBlock[]>();
	const results: IndexedResult[] = [];
	const byHandle = new Map<string, IndexedResult>();
	let position = 0;
	let blockCounter = 0;

	for (const entry of entries) {
		for (const message of entry.messages) {
			const content = (message as { content?: unknown }).content;
			const blockCount = Array.isArray(content) ? Math.max(1, content.length) : 1;
			if (message.role === "assistant" && Array.isArray(message.content)) {
				const blocks = message.content as AssistantBlock[];
				assistants.set(entry.sourceEntry.id, blocks);
				for (const block of blocks) {
					if (block.type !== "toolCall" || !block.id) continue;
					const args = block.arguments ?? {};
					callArgs.set(block.id, args);
					callRefs.set(block.id, {
						entryId: entry.sourceEntry.id,
						position,
						argsTokens: Math.ceil(JSON.stringify(args).length / 4),
						elidableTokens: Math.floor(elidableChars(args) / 4),
						block: blockCounter,
					});
				}
			}
			if (message.role === "toolResult") {
				const m = message as Extract<MessageLike, { role: "toolResult" }>;
				const handle = parseHandle(m.content);
				const result: IndexedResult = {
					entryId: entry.sourceEntry.id,
					handle,
					toolCallId: m.toolCallId,
					toolName: m.toolName,
					args: callArgs.get(m.toolCallId) ?? {},
					content: m.content,
					tokens: estimateContentTokens(m.content),
					position,
					order: results.length,
					isError: m.isError,
					isStub: isStub(m.content),
					hasLongMeter: hasLongMeter(m.content),
					call: callRefs.get(m.toolCallId),
					block: blockCounter,
				};
				results.push(result);
				if (handle) byHandle.set(handle, result);
			}
			position += estimate(message);
			// A tool result is one tool_result block in the provider request, whatever its content.
			blockCounter += message.role === "toolResult" ? 1 : blockCount;
		}
	}
	return { results, byHandle, assistants, estimatedTokens: position, totalBlocks: blockCounter };
}
