/**
 * Append-only JSONL metrics, one line per event. Written in every mode (also "off"),
 * so baseline runs produce comparable data. Analyze with scripts/analyze.mjs.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface MetricsContext {
	sessionId: string;
	label: string;
	mode: string;
	model: string;
}

export class Metrics {
	private ready = false;
	private failed = false;
	context: MetricsContext = { sessionId: "", label: "", mode: "", model: "" };

	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	write(event: string, data: Record<string, unknown> = {}): void {
		if (this.failed) return;
		try {
			if (!this.ready) {
				mkdirSync(dirname(this.path), { recursive: true });
				this.ready = true;
			}
			const line = { ts: new Date().toISOString(), event, ...this.context, ...data };
			appendFileSync(this.path, `${JSON.stringify(line)}\n`, "utf8");
		} catch {
			this.failed = true; // metrics must never break the agent
		}
	}
}
