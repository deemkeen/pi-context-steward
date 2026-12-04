/**
 * Configuration, lowest to highest precedence:
 *
 *   1. defaults
 *   2. ~/.pi/agent/context-steward.json             (global; created with defaults on first start;
 *                                                     PI_STEWARD_CONFIG overrides the path)
 *   3. <project>/.pi/context-steward.json           (project, only when the project is trusted)
 *   4. "models" entries of 2 and 3 for the active model ("provider/id")
 *   5. environment variables (PI_STEWARD_*)
 *   6. CLI flags (--steward-*)
 *
 * Env and flags exist for scripted experiment runs (mode and label per run); day-to-day
 * settings belong in the JSON files.
 *
 * Budget: if no layer sets one, the budget follows Pi's compaction threshold when that
 * threshold is configured explicitly (compaction.reserveTokens or a model override in Pi's
 * settings.json); otherwise it is min(context window, 128k).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * auto  – default: net or meter, chosen from the effective budget (see autoMode)
 * off   – metrics only
 * meter – meter + prompt section
 * net   – meter + harness consolidation + pin-preserving compaction, no tools for the model
 * full  – net + context_prune / context_pin for the model
 */
export type StewardMode = "off" | "meter" | "net" | "full";

/** What a config may ask for: a fixed mode, or "auto" (the default when no layer sets a mode). */
export type ConfiguredMode = StewardMode | "auto";

export function isConfiguredMode(value: unknown): value is ConfiguredMode {
	return value === "auto" || value === "off" || value === "meter" || value === "net" || value === "full";
}

/** Below this budget the automatic mode picks "meter" instead of "net". */
export const AUTO_MIN_BUDGET = 32_000;

/**
 * Automatic mode, derived from the effective budget (model window and Pi's reserveTokens).
 *
 * Evidence from Opus 5.5 runs on a read/test-heavy task:
 *   - 128k: net with late, deep consolidation (0.85 -> 0.35) was cheapest and fastest of all
 *     variants and avoided every compaction; full cost more because of model-side management.
 *   - 300k (estimate from a model calibrated on those runs): net about as cheap as meter,
 *     ~10% faster, no compactions.
 * Small budgets: the protected newest results take most of the room, so a consolidation can
 * rarely free enough to pay for a cache rewrite; the meter alone is the safer choice there.
 * "full" is never chosen automatically: it showed no cost advantage, only extra overhead.
 */
export function autoMode(budget: number): { mode: StewardMode; reason: string } {
	const k = `${Math.round(budget / 1000)}k`;
	if (budget < AUTO_MIN_BUDGET) {
		return { mode: "meter", reason: `budget ${k} < ${AUTO_MIN_BUDGET / 1000}k: too little room for consolidation to pay off` };
	}
	return { mode: "net", reason: `budget ${k}: harness consolidation, no compactions in measured runs` };
}

/** Modes in which the harness consolidates and handles compaction. */
export function isManaged(mode: StewardMode): boolean {
	return mode === "net" || mode === "full";
}

export interface StewardConfig {
	/** Requested mode; "auto" is resolved per model with autoMode(). */
	mode: ConfiguredMode;
	/** Shorten large inputs (file contents, long scripts) of successful tool calls during consolidation. */
	elideInputs: boolean;
	/** Explicit budget. Undefined means: derive it (see resolveBudget). */
	budgetOverride?: number;
	softRatio: number;
	targetRatio: number;
	minFreeRatio: number;
	protectRecentResults: number;
	protectTailRatio: number;
	label: string;
	summaryModel?: string;
	metricsPath: string;
}

/** Settings that may appear at the top level of a config file and inside "models" entries. */
export interface TunableSettings {
	mode?: ConfiguredMode;
	elideInputs?: boolean;
	budget?: number;
	softRatio?: number;
	targetRatio?: number;
	minFreeRatio?: number;
	protectRecentResults?: number;
	protectTailRatio?: number;
	summaryModel?: string;
}

export interface ConfigFile extends TunableSettings {
	label?: string;
	metricsPath?: string;
	/** Per-model overrides keyed by "provider/id", e.g. "github-copilot/claude-opus-5.5". */
	models?: Record<string, TunableSettings>;
}

export interface ConfigLayer {
	path: string;
	data: ConfigFile;
}

export const DEFAULT_BUDGET_CAP = 128_000;
/** Global config file; PI_STEWARD_CONFIG points to another one (e.g. one file per experiment arm). */
export function globalConfigPath(): string {
	return process.env.PI_STEWARD_CONFIG?.trim() || defaultGlobalConfigPath();
}
export const projectConfigPath = (cwd: string) => join(cwd, ".pi", "context-steward.json");

function defaultGlobalConfigPath(): string {
	return join(homedir(), ".pi", "agent", "context-steward.json");
}

/** Absolute path of the bundled JSON schema, if it can be located. */
export function schemaPath(): string | undefined {
	try {
		const path = fileURLToPath(new URL("../context-steward.schema.json", import.meta.url));
		return existsSync(path) ? path : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Content of the file written on first start: every tunable with its default, but neither a
 * mode (= automatic) nor a budget (= follow Pi's compaction threshold).
 */
export function defaultConfigFile(): ConfigFile & { $schema?: string } {
	const d = defaultConfig();
	const schema = schemaPath();
	return {
		...(schema ? { $schema: schema } : {}),
		elideInputs: d.elideInputs,
		softRatio: d.softRatio,
		targetRatio: d.targetRatio,
		minFreeRatio: d.minFreeRatio,
		protectRecentResults: d.protectRecentResults,
		protectTailRatio: d.protectTailRatio,
		models: {},
	};
}

/**
 * Writes ~/.pi/agent/context-steward.json with defaults if it does not exist yet.
 * Skipped when PI_STEWARD_CONFIG points elsewhere (experiments, tests). Never overwrites.
 * Returns the path when a file was created.
 */
export function ensureDefaultConfig(): string | undefined {
	if (process.env.PI_STEWARD_CONFIG?.trim()) return undefined;
	const path = defaultGlobalConfigPath();
	if (existsSync(path)) return undefined;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(defaultConfigFile(), null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		return path;
	} catch {
		return undefined; // exists meanwhile, or not writable: run on defaults
	}
}

const TUNABLE_KEYS = [
	"mode",
	"elideInputs",
	"budget",
	"softRatio",
	"targetRatio",
	"minFreeRatio",
	"protectRecentResults",
	"protectTailRatio",
	"summaryModel",
] as const;
const FILE_KEYS = new Set<string>([...TUNABLE_KEYS, "label", "metricsPath", "models", "$schema"]);

// ---------------------------------------------------------------- validation

function validateTunables(obj: Record<string, unknown>, where: string, errors: string[], allowed: Set<string>): TunableSettings {
	const out: TunableSettings = {};
	for (const [key, value] of Object.entries(obj)) {
		if (!allowed.has(key)) {
			errors.push(`${where}: unknown key "${key}"`);
			continue;
		}
		switch (key) {
			case "mode":
				if (isConfiguredMode(value)) out.mode = value;
				else errors.push(`${where}: "mode" must be "auto", "off", "meter", "net" or "full"`);
				break;
			case "elideInputs":
				if (typeof value === "boolean") out.elideInputs = value;
				else errors.push(`${where}: "elideInputs" must be true or false`);
				break;
			case "budget":
			case "protectRecentResults":
				if (Number.isInteger(value) && (value as number) >= 0) out[key] = value as number;
				else errors.push(`${where}: "${key}" must be a non-negative integer`);
				break;
			case "softRatio":
			case "targetRatio":
			case "minFreeRatio":
			case "protectTailRatio":
				if (typeof value === "number" && value >= 0 && value < 1) out[key] = value;
				else errors.push(`${where}: "${key}" must be a number in [0, 1)`);
				break;
			case "summaryModel":
				if (typeof value === "string" && value.includes("/")) out.summaryModel = value;
				else errors.push(`${where}: "summaryModel" must be "provider/id"`);
				break;
		}
	}
	return out;
}

export function parseConfigFile(raw: string, path: string, errors: string[]): ConfigFile | undefined {
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (error) {
		errors.push(`${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
		return undefined;
	}
	if (!json || typeof json !== "object" || Array.isArray(json)) {
		errors.push(`${path}: expected a JSON object`);
		return undefined;
	}
	const obj = json as Record<string, unknown>;
	const file: ConfigFile = validateTunables(obj, path, errors, FILE_KEYS);
	if (typeof obj.label === "string") file.label = obj.label;
	else if (obj.label !== undefined) errors.push(`${path}: "label" must be a string`);
	if (typeof obj.metricsPath === "string") file.metricsPath = obj.metricsPath.replace(/^~(?=\/)/, homedir());
	else if (obj.metricsPath !== undefined) errors.push(`${path}: "metricsPath" must be a string`);
	if (obj.models !== undefined) {
		if (!obj.models || typeof obj.models !== "object" || Array.isArray(obj.models)) {
			errors.push(`${path}: "models" must be an object keyed by "provider/id"`);
		} else {
			file.models = {};
			for (const [modelKey, entry] of Object.entries(obj.models as Record<string, unknown>)) {
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
					errors.push(`${path}: models["${modelKey}"] must be an object`);
					continue;
				}
				file.models[modelKey] = validateTunables(
					entry as Record<string, unknown>,
					`${path} models["${modelKey}"]`,
					errors,
					new Set(TUNABLE_KEYS),
				);
			}
		}
	}
	return file;
}

export function loadConfigLayers(cwd: string, projectTrusted: boolean): { layers: ConfigLayer[]; errors: string[] } {
	const errors: string[] = [];
	const layers: ConfigLayer[] = [];
	const paths = [globalConfigPath()];
	if (projectTrusted) paths.push(projectConfigPath(cwd));
	for (const path of paths) {
		if (!existsSync(path)) continue;
		try {
			const data = parseConfigFile(readFileSync(path, "utf8"), path, errors);
			if (data) layers.push({ path, data });
		} catch (error) {
			errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { layers, errors };
}

// ---------------------------------------------------------------- resolution

type FlagReader = (name: string) => boolean | string | undefined;

function flagOrEnv(flags: FlagReader, flag: string, env: string): string | undefined {
	const fromFlag = flags(flag);
	if (typeof fromFlag === "string" && fromFlag.trim() !== "") return fromFlag.trim();
	const fromEnv = process.env[env];
	if (fromEnv && fromEnv.trim() !== "") return fromEnv.trim();
	return undefined;
}

function envRatio(env: string): number | undefined {
	const raw = process.env[env];
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 && value < 1 ? value : undefined;
}

function parseInt_(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const value = Number(raw.replace(/[_,]/g, "").replace(/k$/i, "000"));
	return Number.isInteger(value) && value > 0 ? value : undefined;
}

function applyTunables(target: StewardConfig, s: TunableSettings | undefined): void {
	if (!s) return;
	if (s.mode !== undefined) target.mode = s.mode;
	if (s.elideInputs !== undefined) target.elideInputs = s.elideInputs;
	if (s.budget !== undefined) target.budgetOverride = s.budget > 0 ? s.budget : undefined; // 0 = derive
	if (s.softRatio !== undefined) target.softRatio = s.softRatio;
	if (s.targetRatio !== undefined) target.targetRatio = s.targetRatio;
	if (s.minFreeRatio !== undefined) target.minFreeRatio = s.minFreeRatio;
	if (s.protectRecentResults !== undefined) target.protectRecentResults = s.protectRecentResults;
	if (s.protectTailRatio !== undefined) target.protectTailRatio = s.protectTailRatio;
	if (s.summaryModel !== undefined) target.summaryModel = s.summaryModel;
}

export function defaultConfig(): StewardConfig {
	return {
		mode: "auto",
		elideInputs: true,
		softRatio: 0.85,
		targetRatio: 0.35,
		minFreeRatio: 0.12,
		protectRecentResults: 6,
		protectTailRatio: 0.15,
		label: "",
		metricsPath: join(homedir(), ".pi", "agent", "context-steward", "metrics.jsonl"),
	};
}

export function readConfig(flags: FlagReader, layers: ConfigLayer[] = [], modelKey?: string): StewardConfig {
	const config = defaultConfig();
	for (const { data } of layers) {
		applyTunables(config, data);
		if (data.label !== undefined) config.label = data.label;
		if (data.metricsPath !== undefined) config.metricsPath = data.metricsPath;
	}
	if (modelKey) for (const { data } of layers) applyTunables(config, data.models?.[modelKey]);

	const mode = flagOrEnv(flags, "steward-mode", "PI_STEWARD_MODE");
	if (isConfiguredMode(mode)) config.mode = mode;
	const budget = parseInt_(flagOrEnv(flags, "steward-budget", "PI_STEWARD_BUDGET"));
	if (budget) config.budgetOverride = budget;
	const label = flagOrEnv(flags, "steward-label", "PI_STEWARD_LABEL");
	if (label) config.label = label;
	const summaryModel = flagOrEnv(flags, "steward-summary-model", "PI_STEWARD_SUMMARY_MODEL");
	if (summaryModel) config.summaryModel = summaryModel;
	const elide = process.env.PI_STEWARD_ELIDE_INPUTS?.trim();
	if (elide === "0" || elide === "false") config.elideInputs = false;
	else if (elide === "1" || elide === "true") config.elideInputs = true;
	config.softRatio = envRatio("PI_STEWARD_SOFT") ?? config.softRatio;
	config.targetRatio = envRatio("PI_STEWARD_TARGET") ?? config.targetRatio;
	config.minFreeRatio = envRatio("PI_STEWARD_MIN_FREE") ?? config.minFreeRatio;
	config.protectTailRatio = envRatio("PI_STEWARD_PROTECT_TAIL") ?? config.protectTailRatio;
	config.protectRecentResults = parseInt_(process.env.PI_STEWARD_PROTECT_RESULTS) ?? config.protectRecentResults;
	if (process.env.PI_STEWARD_METRICS?.trim()) config.metricsPath = process.env.PI_STEWARD_METRICS.trim();

	// keep the target safely below the trigger
	config.targetRatio = Math.min(config.targetRatio, Math.max(0, config.softRatio - 0.05));
	return config;
}

export interface PiThreshold {
	/** Tokens at which Pi compacts (Infinity when auto-compaction is disabled). */
	tokens: number;
	/** True when reserveTokens was set in Pi's settings (globally or for this model). */
	explicit: boolean;
}

/**
 * The working budget:
 *   1. explicit budget from config/env/flag (capped at the context window),
 *   2. else Pi's compaction threshold, if configured explicitly,
 *   3. else min(context window, 128k).
 */
export function resolveBudget(config: StewardConfig, contextWindow: number | undefined, pi?: PiThreshold): number {
	const window = contextWindow ?? Number.POSITIVE_INFINITY;
	if (config.budgetOverride) return Math.min(config.budgetOverride, window);
	if (pi?.explicit && Number.isFinite(pi.tokens) && pi.tokens > 0) return Math.min(pi.tokens, window);
	return Math.min(contextWindow ?? DEFAULT_BUDGET_CAP, DEFAULT_BUDGET_CAP);
}
