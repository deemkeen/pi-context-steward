import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { autoMode, loadConfigLayers, parseConfigFile, readConfig, resolveBudget } from "../src/config.ts";

const noFlags = () => undefined;
function clearEnv() {
	for (const key of Object.keys(process.env)) if (key.startsWith("PI_STEWARD_")) delete process.env[key];
}

test("layers: global < project < model override < env < flag", () => {
	clearEnv();
	const dir = mkdtempSync(join(tmpdir(), "steward-cfg-"));
	const globalPath = join(dir, "global.json");
	writeFileSync(
		globalPath,
		JSON.stringify({ mode: "meter", softRatio: 0.5, models: { "github-copilot/claude-opus-5.5": { budget: 300000, mode: "full" } } }),
	);
	mkdirSync(join(dir, "proj", ".pi"), { recursive: true });
	writeFileSync(join(dir, "proj", ".pi", "context-steward.json"), JSON.stringify({ softRatio: 0.7, targetRatio: 0.5 }));
	process.env.PI_STEWARD_CONFIG = globalPath;

	const { layers, errors } = loadConfigLayers(join(dir, "proj"), true);
	assert.deepEqual(errors, []);
	assert.equal(layers.length, 2);

	const opus = readConfig(noFlags, layers, "github-copilot/claude-opus-5.5");
	assert.equal(opus.mode, "full", "model override wins over file top level");
	assert.equal(opus.budgetOverride, 300000);
	assert.equal(opus.softRatio, 0.7, "project wins over global");
	assert.equal(opus.targetRatio, 0.5);

	const other = readConfig(noFlags, layers, "faux/faux-1");
	assert.equal(other.mode, "meter");
	assert.equal(other.budgetOverride, undefined);

	process.env.PI_STEWARD_MODE = "off";
	assert.equal(readConfig(noFlags, layers, "github-copilot/claude-opus-5.5").mode, "off", "env wins over files");
	const flags = (name: string) => (name === "steward-budget" ? "128000" : undefined);
	assert.equal(readConfig(flags, layers, "github-copilot/claude-opus-5.5").budgetOverride, 128000, "flag wins");

	const untrusted = loadConfigLayers(join(dir, "proj"), false);
	assert.equal(untrusted.layers.length, 1, "project file ignored when the project is not trusted");
	clearEnv();
});

test("validation reports unknown keys and bad values, keeps the valid rest", () => {
	const errors: string[] = [];
	const file = parseConfigFile(
		JSON.stringify({ mode: "turbo", budget: 300000, softRatio: 1.5, colour: "red", models: { "a/b": { budget: -1, protectTailRatio: 0.2 } } }),
		"x.json",
		errors,
	);
	assert.equal(file?.budget, 300000);
	assert.equal(file?.models?.["a/b"]?.protectTailRatio, 0.2);
	assert.equal(errors.length, 4);
	assert.ok(errors.some((e) => e.includes('unknown key "colour"')));

	const broken: string[] = [];
	assert.equal(parseConfigFile("{ nope", "y.json", broken), undefined);
	assert.match(broken[0]!, /invalid JSON/);
});

test("budget: explicit, else Pi threshold when configured, else min(window, 128k)", () => {
	clearEnv();
	const base = readConfig(noFlags);
	assert.equal(resolveBudget(base, 1_000_000), 128_000);
	assert.equal(resolveBudget(base, 1_000_000, { tokens: 983_616, explicit: false }), 128_000, "Pi default does not count");
	assert.equal(resolveBudget(base, 1_000_000, { tokens: 300_000, explicit: true }), 300_000, "follows configured Pi threshold");
	assert.equal(resolveBudget({ ...base, budgetOverride: 300_000 }, 1_000_000), 300_000);
	assert.equal(resolveBudget({ ...base, budgetOverride: 300_000 }, 65_000), 65_000, "capped at the window");
});

test("first start writes a default config once, which parses cleanly and leaves the budget to Pi", async () => {
	clearEnv();
	const { ensureDefaultConfig } = await import("../src/config.ts");
	const { readFileSync, writeFileSync: write } = await import("node:fs");
	const home = mkdtempSync(join(tmpdir(), "steward-home-"));
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		const path = ensureDefaultConfig();
		assert.equal(path, join(home, ".pi", "agent", "context-steward.json"));
		const raw = readFileSync(path!, "utf8");
		const errors: string[] = [];
		const file = parseConfigFile(raw, path!, errors);
		assert.deepEqual(errors, []);
		assert.equal(file?.budget, undefined, "no budget: follows Pi's threshold");
		assert.equal(file?.mode, undefined, "no mode: automatic");
		assert.equal(file?.softRatio, 0.85);
		assert.equal(file?.targetRatio, 0.35);
		assert.deepEqual(file?.models, {});
		assert.match(JSON.parse(raw).$schema, /context-steward\.schema\.json$/);

		write(path!, '{"mode":"meter"}');
		assert.equal(ensureDefaultConfig(), undefined, "never overwrites");
		assert.equal(readFileSync(path!, "utf8"), '{"mode":"meter"}');

		process.env.PI_STEWARD_CONFIG = join(home, "elsewhere.json");
		assert.equal(ensureDefaultConfig(), undefined, "skipped when PI_STEWARD_CONFIG is set");
	} finally {
		process.env.HOME = previousHome;
		clearEnv();
	}
});

test("automatic mode: default when no layer sets one, resolved from the budget", () => {
	clearEnv();
	assert.equal(readConfig(noFlags).mode, "auto");
	assert.equal(autoMode(300_000).mode, "net");
	assert.equal(autoMode(128_000).mode, "net");
	assert.equal(autoMode(32_000).mode, "net");
	assert.equal(autoMode(24_000).mode, "meter");
	const errors: string[] = [];
	assert.equal(parseConfigFile('{"mode":"auto"}', "x.json", errors)?.mode, "auto");
	assert.deepEqual(errors, []);
	process.env.PI_STEWARD_MODE = "full";
	assert.equal(readConfig(noFlags).mode, "full", "an explicit mode switches the automatic off");
	clearEnv();
});
