/**
 * System prompt sections. Descriptive, not prescriptive: they explain the meter and the
 * mechanics, the model decides. The text is stable within a session (no changing numbers
 * besides the budget), so it stays inside the cached prefix.
 */

import { fmtTokens } from "./meter.ts";

export interface PromptNumbers {
	budget: number;
	soft: number;
	piThreshold: number;
}

/** Example context size for the prompt: about a third of the budget, so the example is consistent. */
function example(n: PromptNumbers): string {
	return `${fmtTokens(Math.round(n.budget * 0.36))}/${fmtTokens(n.budget)} 36%`;
}

export function meterPrompt(n: PromptNumbers): string {
	return [
		"## Context meter",
		`You work within a context budget of ${fmtTokens(n.budget)} tokens. Every tool result ends with a meter such as`,
		`⟦ctx ${example(n)} · result 3.1k⟧: the current context size against the budget and the size of that result.`,
		`When the context reaches about ${fmtTokens(n.piThreshold)} tokens, the conversation history is summarized (compaction)`,
		"and older details are lost.",
	].join("\n");
}

export function netPrompt(n: PromptNumbers): string {
	return [
		"## Context steward",
		`You work within a context budget of ${fmtTokens(n.budget)} tokens. Every tool result ends with a meter such as`,
		`⟦r12 · 3.1k · ctx ${example(n)}⟧: r12 is the result's handle, 3.1k its size, then the current context size against the budget.`,
		"",
		"How the context is kept small:",
		`- Consolidation: at about ${fmtTokens(n.soft)} tokens the harness replaces selected old tool results with short stubs:`,
		"  stale ones first (a file edited or read again later, a command run again), then old listings, old command",
		"  output and old file reads. Large inputs of your own earlier tool calls (file contents you wrote, long",
		"  scripts) may be shortened to their first and last lines. The newest results are kept. Each stub names a file",
		"  with the full original; files on disk are never affected.",
		`- Compaction: at about ${fmtTokens(n.piThreshold)} tokens the whole history is summarized. Consolidation exists to make this rare.`,
	].join("\n");
}

export function fullPrompt(n: PromptNumbers): string {
	return [
		"## Context steward",
		`You work within a context budget of ${fmtTokens(n.budget)} tokens. Every tool result ends with a meter such as`,
		`⟦r12 · 3.1k · ctx ${example(n)}⟧: r12 is the result's handle, 3.1k its size, then the current context size against the budget.`,
		"",
		"How the context is kept small:",
		`- Consolidation: at about ${fmtTokens(n.soft)} tokens the harness replaces selected old tool results with short stubs.`,
		"  Results you asked to prune go first, then stale ones (a file edited or read again later, a command run again),",
		"  then old listings and old command output. The newest results are kept.",
		`- Compaction: at about ${fmtTokens(n.piThreshold)} tokens the whole history is summarized. Consolidation exists to make this rare.`,
		"- Rewriting history invalidates the prompt cache from the first changed message onward, so changes are",
		"  collected and applied in one batch rather than one at a time.",
		"",
		"Your tools for this:",
		"- context_prune: mark results you no longer need. Whatever you write in the note replaces the result, so put",
		"  the part worth keeping there (a finding, a signature, a failing test name). The full original is saved to a",
		"  file named in the stub and can be read again.",
		"- context_pin: record facts that must survive compaction word for word (decisions, constraints, key paths).",
		"",
		"During consolidation, large inputs of your own earlier tool calls (file contents you wrote, long scripts)",
		"may also be shortened to their first and last lines. Files on disk are not affected; read a file again for",
		"its current content.",
		"",
		"A result has served its purpose once you have acted on it: a large file you extracted what you needed from,",
		"a test run you already fixed, a search whose hit you opened.",
	].join("\n");
}

export function compactionInstructions(pins: string[], extra?: string): string {
	const parts: string[] = [];
	if (extra?.trim()) parts.push(extra.trim());
	parts.push(
		"Some tool results in this conversation were replaced by stubs that start with ⟦rN pruned⟧. Keep the notes and",
		"file paths those stubs carry when they are still relevant; they are the agent's own distillation of the original.",
	);
	if (pins.length > 0) {
		parts.push(
			"The agent pinned these facts. They are appended to the summary verbatim, so do not repeat them, but keep",
			"everything that depends on them consistent:",
			...pins.map((p) => `- ${p}`),
		);
	}
	return parts.join("\n");
}
