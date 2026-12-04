/**
 * Replacement content for pruned results, and offloading of the original output to disk
 * so that pruning stays lossless: the stub names a file the model can read back.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IndexedResult } from "./context-index.ts";
import { contentText, fmtTokens, formatShortMeter, type ResultContent, withoutMeter } from "./meter.ts";
import type { PlannedPrune } from "./planner.ts";

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Short human-readable description of the call that produced a result. */
export function describeCall(r: IndexedResult): string {
	const a = r.args;
	const s = (v: unknown) => (typeof v === "string" ? v : undefined);
	switch (r.toolName) {
		case "read": {
			const range = a.offset !== undefined || a.limit !== undefined ? ` [offset ${a.offset ?? 0}, limit ${a.limit ?? "-"}]` : "";
			return `read ${s(a.path) ?? "?"}${range}`;
		}
		case "bash":
			return `bash \`${oneLine(s(a.command) ?? "?", 80)}\``;
		case "grep":
			return `grep ${JSON.stringify(s(a.pattern) ?? "")} in ${s(a.path) ?? "."}`;
		case "find":
			return `find ${JSON.stringify(s(a.pattern) ?? "")} in ${s(a.path) ?? "."}`;
		case "ls":
			return `ls ${s(a.path) ?? "."}`;
		case "edit":
		case "write":
			return `${r.toolName} ${s(a.path) ?? "?"}`;
		default:
			return r.toolName;
	}
}

/** Last non-empty lines of a command output: usually the verdict (test summary, exit status). */
function tailGist(text: string, lines = 3, max = 240): string {
	const tail = text
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l) => l.trim() !== "")
		.slice(-lines)
		.join(" | ");
	return oneLine(tail, max);
}

export function buildStub(p: PlannedPrune, offloadPath: string | undefined): string {
	const r = p.result;
	const head = `⟦${r.handle} pruned · ${describeCall(r)} · was ${fmtTokens(r.tokens)}⟧`;
	const lines = [head];
	switch (p.reason) {
		case "requested":
			lines.push(p.note?.trim() ? `Your note: ${p.note.trim()}` : "Pruned on your request (no note).");
			break;
		case "stale-read":
			lines.push(`Stale: the file was modified or read again later${p.supersededBy ? ` (${p.supersededBy})` : ""}.`);
			break;
		case "repeated-command":
			lines.push(`Superseded: the same command ran again later${p.supersededBy ? ` (${p.supersededBy})` : ""}.`);
			break;
		case "listing":
			lines.push("Old listing/search output.");
			break;
		case "old-output":
			lines.push(`Old output. Ended with: ${tailGist(contentText(withoutMeter(r.content)))}`);
			break;
		case "old-read":
			lines.push("Old file read. Re-read the file if you need it.");
			break;
	}
	if (offloadPath) lines.push(`Original: ${offloadPath}`);
	return lines.join("\n");
}

/** Content with the long meter replaced by a short one (handle and size only). */
export function restampContent(r: IndexedResult): ResultContent {
	return [...withoutMeter(r.content), { type: "text", text: formatShortMeter(r.handle!, r.tokens) }];
}

/** Writes the original text of a result to disk. Returns the path, or undefined on failure. */
export function offload(dir: string, r: IndexedResult): string | undefined {
	try {
		mkdirSync(dir, { recursive: true });
		const path = join(dir, `${r.handle ?? r.toolCallId}.txt`);
		const header = `# ${describeCall(r)}\n# tool call ${r.toolCallId}${r.isError ? " (error)" : ""}\n\n`;
		writeFileSync(path, header + contentText(withoutMeter(r.content)), "utf8");
		return path;
	} catch {
		return undefined;
	}
}

