/** Shared setup: real Pi runtime, scripted faux model, context-steward loaded inline. */

import { type AssistantMessage, fauxProvider, type FauxResponseStep, type Message } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contextSteward from "../src/index.ts";

export function filler(name: string, kChars: number): string {
	const line = `// ${name}: lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor\n`;
	return line.repeat(Math.ceil((kChars * 1000) / line.length));
}

export interface RunOptions {
	env: Record<string, string>;
	files: Record<string, string>;
	contextWindow: number;
	reserveTokens: number;
	keepRecentTokens?: number;
	prompt: string;
	/** Extra models of the faux provider (the first model is the session's start model). */
	extraModels?: Array<{ id: string; contextWindow: number }>;
	/** Runs after the first prompt; may switch models. Then followUp is sent as a second prompt. */
	between?: (session: any, getModel: (id: string) => any) => Promise<void>;
	followUp?: string;
	/** Called for every model request; returns the response. */
	respond: (messages: Message[], callIndex: number, modelId: string) => AssistantMessage;
}

export interface RunResult {
	dir: string;
	requests: Message[][];
	metrics: Array<Record<string, any>>;
}

export async function runSession(options: RunOptions): Promise<RunResult> {
	const dir = mkdtempSync(join(tmpdir(), "steward-e2e-"));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	for (const [name, content] of Object.entries(options.files)) writeFileSync(join(dir, name), content);
	const metricsPath = join(dir, "metrics.jsonl");
	for (const key of Object.keys(process.env)) if (key.startsWith("PI_STEWARD_")) delete process.env[key];
	// isolate from any real ~/.pi/agent/context-steward.json
	// The e2e scenarios were designed for early consolidation (0.6 -> 0.4); tests may override.
	Object.assign(
		process.env,
		{ PI_STEWARD_METRICS: metricsPath, PI_STEWARD_CONFIG: join(dir, "no-config.json"), PI_STEWARD_SOFT: "0.6", PI_STEWARD_TARGET: "0.4" },
		options.env,
	);

	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "faux-1", contextWindow: options.contextWindow, maxTokens: 4000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
			...(options.extraModels ?? []).map((m) => ({ ...m, maxTokens: 4000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } })),
		],
	});
	const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey("faux", "test-key");

	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true, reserveTokens: options.reserveTokens, keepRecentTokens: options.keepRecentTokens ?? 4000 },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir,
		settingsManager,
		extensionFactories: [contextSteward],
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const requests: Message[][] = [];
	const factory: FauxResponseStep = (context, _opts, _state, model) => {
		requests.push(structuredClone(context.messages));
		return options.respond(context.messages, requests.length - 1, model.id);
	};
	faux.setResponses(Array.from({ length: 200 }, () => factory));

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(dir),
	});
	await session.bindExtensions({});
	try {
		await session.prompt(options.prompt);
		if (options.between) await options.between(session, (id: string) => faux.getModel(id));
		if (options.followUp) await session.prompt(options.followUp);
	} finally {
		session.dispose();
	}
	const metrics = readFileSync(metricsPath, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	return { dir, requests, metrics };
}

export const text = (m: Message) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));

/** Requests whose message list does not extend the previous request's list. */
export function prefixBreaks(requests: Message[][]): Array<{ request: number; firstChanged: number }> {
	const breaks: Array<{ request: number; firstChanged: number }> = [];
	for (let k = 1; k < requests.length; k++) {
		const prev = requests[k - 1]!;
		const cur = requests[k]!;
		let i = 0;
		while (i < prev.length && i < cur.length && prev[i]!.role === cur[i]!.role && text(prev[i]!) === text(cur[i]!)) i++;
		if (i < prev.length) breaks.push({ request: k, firstChanged: i });
	}
	return breaks;
}

export function isSummaryRequest(messages: Message[]): boolean {
	return messages.some((m) => m.role === "user" && text(m).includes("<conversation>"));
}
