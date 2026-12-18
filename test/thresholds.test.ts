/** Per-kind usage thresholds (session = 5-hour windows, weekly = 7-day windows incl. model weeklies). */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSettings, writeSettings } from "../src/config.ts";
import { parseLabelArgs } from "../src/label.ts";
import { DEFAULT_USAGE_THRESHOLD, effectiveThreshold, shortWindowLabel, thresholdDetail, thresholdShort, windowKind } from "../src/thresholds.ts";
import { type CachedUsage, usageBlock } from "../src/usage-cache.ts";

const parse = (s: string) => parseLabelArgs(s.split(/\s+/));
const NOW = 1_800_000_000_000;
const ok = (windows: CachedUsage["windows"], at = NOW): CachedUsage => ({ at, status: "ok", windows });

test("parse: threshold [session|weekly] <percent|off|default>; general form unchanged", () => {
	assert.deepEqual(parse("anthropic threshold 90"), { kind: "threshold", account: "anthropic", threshold: 90 });
	assert.deepEqual(parse("anthropic threshold session 70"), { kind: "threshold", account: "anthropic", threshold: 70, window: "session" });
	assert.deepEqual(parse("anthropic threshold weekly 60%"), { kind: "threshold", account: "anthropic", threshold: 60, window: "weekly" });
	assert.deepEqual(parse("anthropic threshold WEEKLY off"), { kind: "threshold", account: "anthropic", threshold: "off", window: "weekly" });
	assert.deepEqual(parse("anthropic threshold session default"), { kind: "threshold", account: "anthropic", threshold: null, window: "session" });
	for (const bad of ["anthropic threshold daily 50", "anthropic threshold session 0", "anthropic threshold weekly 101", "anthropic threshold weekly lots"])
		assert.equal(parse(bad).kind, "error", bad);
	assert.match((parse("anthropic threshold monthly 5") as { error: string }).error, /session or weekly/);
});

test("classification: 5h windows are session, 7d windows (incl. model weeklies) are weekly, unknown is other", () => {
	for (const l of ["5h session", "5h", "session", "1.5h burst", "5-hour"]) assert.equal(windowKind(l), "session", l);
	for (const l of ["7d weekly", "7d Opus", "7d Sonnet", "7d", "weekly", "7-day"]) assert.equal(windowKind(l), "weekly", l);
	for (const l of ["monthly", "credits", "Opus"]) assert.equal(windowKind(l), "other", l);
	assert.equal(shortWindowLabel("7d weekly"), "7d"); assert.equal(shortWindowLabel("5h session"), "5h"); assert.equal(shortWindowLabel("7d Opus"), "7d Opus");
});

test("inheritance: kind value > general > default 85", () => {
	assert.deepEqual(effectiveThreshold(undefined, "session"), { value: DEFAULT_USAGE_THRESHOLD, source: "default" });
	assert.deepEqual(effectiveThreshold({ usageThreshold: 90 }, "weekly"), { value: 90, source: "general" });
	assert.deepEqual(effectiveThreshold({ usageThreshold: 90, usageThresholdWeekly: 70 }, "weekly"), { value: 70, source: "own" });
	assert.deepEqual(effectiveThreshold({ usageThreshold: 90, usageThresholdWeekly: 70 }, "session"), { value: 90, source: "general" });
	assert.deepEqual(effectiveThreshold({ usageThreshold: "off", usageThresholdSession: 95 }, "session"), { value: 95, source: "own" });
	assert.deepEqual(effectiveThreshold({ usageThreshold: "off" }, "weekly"), { value: "off", source: "general" });
	assert.deepEqual(effectiveThreshold({ usageThresholdSession: 50, usageThresholdWeekly: 50 }, "other"), { value: 85, source: "default" }, "unknown kinds use the general value");
});

test("block decisions per window kind", () => {
	const windows = [{ label: "5h session", usedPercent: 92 }, { label: "7d weekly", usedPercent: 72 }, { label: "7d Opus", usedPercent: 60 }];
	// session over its 90 but weekly under its 80 -> blocked by the session window
	assert.deepEqual(usageBlock(ok(windows), "claude-opus-4-8", { usageThresholdSession: 90, usageThresholdWeekly: 80 }, NOW),
		{ label: "session 5h 92%", percent: 92, threshold: 90, kind: "session" });
	// session raised above use, weekly lowered under use -> blocked by weekly
	assert.deepEqual(usageBlock(ok(windows), "claude-opus-4-8", { usageThresholdSession: 95, usageThresholdWeekly: 70 }, NOW),
		{ label: "weekly 7d 72%", percent: 72, threshold: 70, kind: "weekly" });
	// both under -> free
	assert.equal(usageBlock(ok(windows), "claude-opus-4-8", { usageThresholdSession: 95, usageThresholdWeekly: 75 }, NOW), undefined);
	// session off: only weekly windows can block
	assert.equal(usageBlock(ok(windows), "claude-opus-4-8", { usageThresholdSession: "off" }, NOW), undefined, "weekly 72 < default 85");
	assert.equal(usageBlock(ok(windows), "claude-opus-4-8", { usageThresholdSession: "off", usageThreshold: 70 }, NOW)?.label, "weekly 7d 72%");
	// model weekly: weekly threshold applies to "7d Opus" for opus models only
	assert.equal(usageBlock(ok(windows), "claude-opus-4-8", { usageThresholdSession: "off", usageThresholdWeekly: 55 }, NOW)?.label, "weekly 7d 72%", "highest blocked window wins");
	const opusOnly = [{ label: "5h session", usedPercent: 10 }, { label: "7d Opus", usedPercent: 60 }];
	assert.equal(usageBlock(ok(opusOnly), "claude-opus-4-8", { usageThresholdWeekly: 55 }, NOW)?.label, "weekly 7d Opus 60%");
	assert.equal(usageBlock(ok(opusOnly), "claude-sonnet-5", { usageThresholdWeekly: 55 }, NOW), undefined);
	// general only (old behaviour): every kind uses it; a bare value is still accepted
	assert.equal(usageBlock(ok(windows), "m", 70, NOW)?.label, "session 5h 92%");
	assert.equal(usageBlock(ok(windows), "m", { usageThreshold: "off" }, NOW), undefined);
	// unknown kind uses the general value
	assert.equal(usageBlock(ok([{ label: "credits", usedPercent: 80 }]), "m", { usageThreshold: 75, usageThresholdSession: 99, usageThresholdWeekly: 99 }, NOW)?.label, "credits 80%");
});

test("config: read/write session and weekly values; invalid values ignored; absent = inherit", () => {
	const dir = mkdtempSync(join(tmpdir(), "mapkg-thr-"));
	const path = join(dir, "multiple-account.json");
	try {
		writeFileSync(path, JSON.stringify({ accounts: {
			anthropic: { usageThreshold: 90, usageThresholdSession: 70, usageThresholdWeekly: "off" },
			"anthropic-account-2": { usageThresholdWeekly: 60 },
			"anthropic-account-3": { usageThresholdSession: 0, usageThresholdWeekly: "never", name: "Bad" },
		} }));
		const { settings } = readSettings(path);
		assert.deepEqual(settings.accounts.anthropic, { usageThreshold: 90, usageThresholdSession: 70, usageThresholdWeekly: "off" });
		assert.deepEqual(settings.accounts["anthropic-account-2"], { usageThresholdWeekly: 60 }, "a note with only a weekly value is kept");
		assert.deepEqual(settings.accounts["anthropic-account-3"], { name: "Bad" }, "invalid values ignored");
		writeSettings(path, settings);
		const written = JSON.parse(readFileSync(path, "utf8")).accounts;
		assert.deepEqual(written.anthropic, { usageThreshold: 90, usageThresholdSession: 70, usageThresholdWeekly: "off" });
		assert.deepEqual(written["anthropic-account-2"], { usageThresholdWeekly: 60 });
		assert.deepEqual(readSettings(path).settings.accounts, settings.accounts, "round trip");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("display: detail with sources; short form only when set (general alone stays 'threshold 90%')", () => {
	assert.equal(thresholdDetail(undefined), "session 85% (default) \u00b7 weekly 85% (default)");
	assert.equal(thresholdDetail({ usageThreshold: 90, usageThresholdWeekly: 70 }), "session 90% (from general) \u00b7 weekly 70% (set)");
	assert.equal(thresholdDetail({ usageThresholdSession: "off" }), "session off (set) \u00b7 weekly 85% (default)");
	assert.equal(thresholdShort(undefined), undefined); assert.equal(thresholdShort({ name: "x" } as never), undefined);
	assert.equal(thresholdShort({ usageThreshold: 90 }), "threshold 90%");
	assert.equal(thresholdShort({ usageThreshold: "off" }), "threshold off");
	assert.equal(thresholdShort({ usageThreshold: 90, usageThresholdWeekly: 70 }), "threshold session 90% \u00b7 weekly 70%");
	assert.equal(thresholdShort({ usageThresholdSession: "off" }), "threshold session off \u00b7 weekly 85%");
});

// ---- the real extension, fake Pi, temporary agent dir (never the user's ~/.pi) --------------------

test("extension: /label-account sets/shows per-kind thresholds, completion, lists, and acquire refusal text", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mapkg-thr-ext-"));
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	const commands = new Map<string, any>();
	const events = new Map<string, (data: any) => void>();
	const hooks = new Map<string, (...args: any[]) => any>();
	const notes: string[] = [];
	try {
		// placeholder login (not a credential), as in extension-safety.test.ts
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "x", refresh: "y", expires: 1 } }));
		const { default: multipleAccount } = await import("../extensions/index.ts");
		multipleAccount({
			on: (name: string, fn: any) => hooks.set(name, fn),
			registerProvider: () => {}, unregisterProvider: () => {}, registerTool: () => {},
			registerCommand: (name: string, def: any) => commands.set(name, def),
			getCommands: () => [],
			events: { on: (name: string, fn: any) => events.set(name, fn), emit: () => {} },
		} as never);
		const ctx = {
			hasUI: true, ui: { notify: (m: string) => notes.push(m) },
			model: { provider: "anthropic", id: "claude-opus-4-8" },
			modelRegistry: { getProviderAuthStatus: (id: string) => ({ configured: id === "anthropic" }), getProvider: () => undefined, getProviderAuth: async () => undefined },
			sessionManager: { getSessionId: () => "session-1" }, isIdle: () => true,
		};
		await hooks.get("session_start")!({}, ctx);
		const run = async (cmd: string, args: string) => { notes.length = 0; await commands.get(cmd).handler(args, ctx); return notes.join("\n"); };

		// completion
		const labels = (prefix: string) => (commands.get("label-account").getArgumentCompletions(prefix) ?? []).map((i: any) => i.label);
		assert.ok(labels("anthropic ").includes("threshold"));
		assert.deepEqual(labels("anthropic threshold ").filter((l: string) => ["session", "weekly"].includes(l)), ["session", "weekly"]);
		assert.deepEqual(labels("anthropic threshold w"), ["weekly"]);
		assert.deepEqual(labels("anthropic threshold weekly "), ["off", "default"]);

		// set and show
		assert.match(await run("label-account", "anthropic threshold weekly 70"), /session 85% \(default\) \u00b7 weekly 70% \(set\)/);
		assert.match(await run("label-account", "anthropic threshold 90"), /session 90% \(from general\) \u00b7 weekly 70% \(set\)/);
		assert.match(await run("label-account", "anthropic"), /usage thresholds session 90% \(from general\) \u00b7 weekly 70% \(set\)/);
		const saved = JSON.parse(readFileSync(join(dir, "multiple-account.json"), "utf8")).accounts.anthropic;
		assert.deepEqual(saved, { usageThreshold: 90, usageThresholdWeekly: 70 });
		assert.match(await run("label-account", "anthropic threshold weekly default"), /weekly 90% \(from general\)/);
		assert.equal(JSON.parse(readFileSync(join(dir, "multiple-account.json"), "utf8")).accounts.anthropic.usageThresholdWeekly, undefined);
		await run("label-account", "anthropic threshold weekly 70");

		// lists
		assert.match(await run("switch-account", "list"), /anthropic .*threshold session 90% \u00b7 weekly 70%/);

		// cached usage: session 80% (< 90), weekly 72% (>= 70) -> new project refused with the weekly reason
		writeFileSync(join(dir, "multiple-account-usage.json"), JSON.stringify({ version: 1, accounts: { anthropic: { at: Date.now(), status: "ok", windows: [
			{ label: "5h session", usedPercent: 80 }, { label: "7d weekly", usedPercent: 72 },
		] } } }));
		assert.match(await run("pool", ""), /usage weekly 7d 72% \u2265 70%: no new project/);
		let answer: any;
		events.get("multiple-account:acquire")!({ model: "anthropic/claude-opus-4-8", sessionId: "agent-1", owner: "agent-1", label: "agent", project: dir, reply: (r: any) => { answer = r; } });
		assert.ok(answer?.error, JSON.stringify(answer));
		assert.match(answer.error, /usage weekly 7d 72% \u2265 70%/);

		// weekly raised: the session window (80 < 90) no longer blocks either -> granted
		await run("label-account", "anthropic threshold weekly 75");
		events.get("multiple-account:acquire")!({ model: "anthropic/claude-opus-4-8", sessionId: "agent-2", owner: "agent-2", label: "agent", project: dir, reply: (r: any) => { answer = r; } });
		assert.equal(answer.error, undefined, JSON.stringify(answer)); assert.equal(answer.account, "anthropic");
		events.get("multiple-account:release")?.({ sessionId: "agent-2" });
		await hooks.get("session_shutdown")?.();
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
		rmSync(dir, { recursive: true, force: true });
	}
});
