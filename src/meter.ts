/**
 * The meter is a single text block appended to every tool result when the result is created.
 *
 * It is written into the persisted tool result (via the `tool_result` hook), never injected
 * per request. That matters for prompt caching: Pi places the Anthropic cache breakpoint on the
 * last block of the request, so anything that exists in one request but not in the next
 * (an ephemeral meter) would make every cached prefix unreachable. A persisted meter is
 * byte-identical in every later request.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export type ResultContent = (TextContent | ImageContent)[];

export const OPEN = "⟦";
export const CLOSE = "⟧";

const METER_RE = /^⟦[^⟧]*⟧$/;
const HANDLE_RE = /^⟦(r\d+)\b/;
const STUB_RE = /^⟦r\d+ pruned/;

export function fmtTokens(n: number): string {
	if (n < 1000) return String(Math.max(0, Math.round(n)));
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	return `${Math.round(n / 1000)}k`;
}

export interface MeterInput {
	handle?: string;
	resultTokens: number;
	contextTokens: number;
	budget: number;
	softAt?: number;
	queuedTokens?: number;
}

/**
 * Examples:
 *   ⟦r12 · 3.1k · ctx 46k/128k 36%⟧
 *   ⟦r31 · 900 · ctx 71k/128k 55% · consolidation at 77k · queued 9.4k⟧
 *   ⟦ctx 46k/128k 36% · result 3.1k⟧            (meter-only mode, no handle)
 */
export function formatMeter(m: MeterInput): string {
	const pct = Math.round((m.contextTokens / m.budget) * 100);
	const ctx = `ctx ${fmtTokens(m.contextTokens)}/${fmtTokens(m.budget)} ${pct}%`;
	const parts: string[] = m.handle ? [m.handle, fmtTokens(m.resultTokens), ctx] : [ctx, `result ${fmtTokens(m.resultTokens)}`];
	if (m.softAt !== undefined && m.contextTokens >= m.softAt * 0.8) parts.push(`consolidation at ${fmtTokens(m.softAt)}`);
	if (m.queuedTokens && m.queuedTokens > 0) parts.push(`queued ${fmtTokens(m.queuedTokens)}`);
	return `${OPEN}${parts.join(" · ")}${CLOSE}`;
}

/** Compact form used when a meter is rewritten during a consolidation (cost-free at that point). */
export function formatShortMeter(handle: string, resultTokens: number): string {
	return `${OPEN}${handle} · ${fmtTokens(resultTokens)}${CLOSE}`;
}

function isText(block: TextContent | ImageContent): block is TextContent {
	return block.type === "text";
}

/** The trailing meter block, if the content ends with one. */
export function findMeter(content: ResultContent): string | undefined {
	const last = content[content.length - 1];
	if (!last || !isText(last)) return undefined;
	const text = last.text.trim();
	return METER_RE.test(text) ? text : undefined;
}

/** Handle of a result: from its meter, or from a stub that replaced it. */
export function parseHandle(content: ResultContent): string | undefined {
	const meter = findMeter(content);
	if (meter) return HANDLE_RE.exec(meter)?.[1];
	const first = content[0];
	if (first && isText(first)) return HANDLE_RE.exec(first.text.trim())?.[1];
	return undefined;
}

export function isStub(content: ResultContent): boolean {
	const first = content[0];
	return !!first && isText(first) && STUB_RE.test(first.text.trim());
}

/** True when the meter is the long form (more than handle and size), i.e. worth shortening. */
export function hasLongMeter(content: ResultContent): boolean {
	const meter = findMeter(content);
	return !!meter && meter.includes("ctx ");
}

export function withoutMeter(content: ResultContent): ResultContent {
	return findMeter(content) ? content.slice(0, -1) : content;
}

export function contentText(content: ResultContent): string {
	return content.map((b) => (isText(b) ? b.text : `[image ${b.mimeType}]`)).join("\n");
}

/** chars/4, images counted flat. Same heuristic family as Pi's estimateTokens. */
export function estimateContentTokens(content: ResultContent): number {
	let chars = 0;
	for (const block of content) chars += isText(block) ? block.text.length : 4800;
	return Math.ceil(chars / 4);
}
