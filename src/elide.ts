/**
 * Shortening of large tool-call inputs (file contents, long scripts). Pure functions.
 */

/** Strings longer than this in a tool call's arguments are shortened when the input is elided. */
export const ELIDE_MIN_CHARS = 2000;
const KEEP_HEAD = 300;
const KEEP_TAIL = 200;

function elideString(text: string, label: string): string {
	if (text.length <= ELIDE_MIN_CHARS) return text;
	const removed = text.length - KEEP_HEAD - KEEP_TAIL;
	return `${text.slice(0, KEEP_HEAD)}\n⟦${label} elided · ${removed} chars · already executed; files on disk are unaffected⟧\n${text.slice(-KEEP_TAIL)}`;
}

function elideValue(value: unknown, label: string): unknown {
	if (typeof value === "string") return elideString(value, label);
	if (Array.isArray(value)) return value.map((v) => elideValue(v, label));
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, elideValue(v, label)]));
	}
	return value;
}

/** Arguments with every long string shortened to head + marker + tail. Short values stay as they are. */
export function elideArgs(args: Record<string, unknown>, handle?: string): Record<string, unknown> {
	return elideValue(args, handle ? `${handle} input` : "input") as Record<string, unknown>;
}

/**
 * Characters that elideArgs would remove. 0 means eliding changes nothing, for example
 * because the input was elided before or holds no single long string.
 */
export function elidableChars(value: unknown): number {
	if (typeof value === "string") return value.length > ELIDE_MIN_CHARS ? value.length - KEEP_HEAD - KEEP_TAIL : 0;
	if (Array.isArray(value)) return value.reduce((sum: number, v) => sum + elidableChars(v), 0);
	if (value && typeof value === "object") return Object.values(value).reduce((sum: number, v) => sum + elidableChars(v), 0);
	return 0;
}
