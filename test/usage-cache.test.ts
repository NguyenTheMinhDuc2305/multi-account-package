import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CooldownTracker } from "../src/cooldown.ts";
import { JsonFileStore } from "../src/state-file.ts";
import {
	cachedOf,
	emptyUsageCache,
	fullWindowReset,
	parseUsageCache,
	UsageCache,
	type UsageCacheState,
	usageBlock,
	USAGE_FRESH_MS,
	USAGE_STALE_MS,
} from "../src/usage-cache.ts";
import type { UsageReport } from "../src/usage.ts";

const NOW = 1_800_000_000_000;
const H = 3600_000;
const store = (path: string) => new JsonFileStore<UsageCacheState>(path, { version: 1, locked: true, empty: emptyUsageCache, parse: parseUsageCache });
const ok = (windows: { label: string; usedPercent: number; resetAt?: number }[], at = NOW) => ({ at, status: "ok" as const, windows });

test("threshold: any applicable window at or over it blocks a new project; default 85%", () => {
	assert.deepEqual(usageBlock(ok([{ label: "5h session", usedPercent: 40 }, { label: "7d weekly", usedPercent: 85 }]), "claude-opus-4-8", undefined, NOW), {
		label: "weekly 7d 85%",
		kind: "weekly",
		percent: 85,
		threshold: 85,
	});
	assert.equal(usageBlock(ok([{ label: "5h session", usedPercent: 84.9 }]), "m", undefined, NOW), undefined);
	assert.equal(usageBlock(ok([{ label: "5h session", usedPercent: 95 }]), "m", 96, NOW), undefined, "own threshold");
	assert.equal(usageBlock(ok([{ label: "5h session", usedPercent: 100 }]), "m", "off", NOW), undefined, "threshold off");
});

test("threshold: model-specific weekly windows count for their models only; windows already reset do not count", () => {
	const entry = ok([{ label: "7d Opus", usedPercent: 99 }, { label: "5h session", usedPercent: 90, resetAt: NOW - 1 }]);
	assert.equal(usageBlock(entry, "claude-opus-4-8", undefined, NOW)?.label, "weekly 7d Opus 99%");
	assert.equal(usageBlock(entry, "claude-sonnet-5", undefined, NOW), undefined);
});

test("threshold: unknown, stale, failed usage and API keys never block", () => {
	const full = [{ label: "5h session", usedPercent: 100 }];
	assert.equal(usageBlock(undefined, "m", undefined, NOW), undefined);
	assert.equal(usageBlock(ok(full, NOW - USAGE_STALE_MS - 1), "m", undefined, NOW), undefined, "older than 15 minutes = unknown");
	assert.ok(usageBlock(ok(full, NOW - USAGE_STALE_MS), "m", undefined, NOW));
	assert.equal(usageBlock({ at: NOW, status: "error", error: "HTTP 500" }, "m", undefined, NOW), undefined);
	assert.equal(usageBlock({ at: NOW, status: "api_key" }, "m", undefined, NOW), undefined);
});

test("exact cooldown: the latest reset among FULL windows (weekly beats 5h); nothing when no window is full", () => {
	const windows = [
		{ label: "5h session", usedPercent: 100, resetAt: NOW + 2 * H },
		{ label: "7d weekly", usedPercent: 100, resetAt: NOW + 50 * H },
		{ label: "7d Opus", usedPercent: 100, resetAt: NOW + 90 * H },
	];
	assert.deepEqual(fullWindowReset(windows, "claude-sonnet-5", NOW), { until: NOW + 50 * H, label: "7d weekly" });
	assert.deepEqual(fullWindowReset(windows, "claude-opus-4-8", NOW), { until: NOW + 90 * H, label: "7d Opus" });
	assert.deepEqual(fullWindowReset(windows.slice(0, 1), "m", NOW), { until: NOW + 2 * H, label: "5h session" });
	assert.equal(fullWindowReset([{ label: "5h session", usedPercent: 99, resetAt: NOW + H }], "m", NOW), undefined);
	assert.equal(fullWindowReset([{ label: "5h session", usedPercent: 100 }], "m", NOW), undefined, "no reset time known");
});

test("setUntil moves an existing cooldown to the reset time, but never revives a cleared one", () => {
	let now = NOW;
	const cooldowns = new CooldownTracker({ now: () => now });
	cooldowns.mark("acc", "opus", 120_000, "rate_limit (429)");
	const changed = cooldowns.setUntil("acc", "opus", NOW + 50 * H, (old) => `${old} \u00b7 7d weekly full`);
	assert.equal(changed?.until, NOW + 50 * H);
	assert.equal(cooldowns.get("acc", "opus")?.reason, "rate_limit (429) \u00b7 7d weekly full");
	cooldowns.clear("acc");
	assert.equal(cooldowns.setUntil("acc", "opus", NOW + H, "x"), undefined);
	assert.equal(cooldowns.get("acc", "opus"), undefined);
});

test("cached entries keep windows and timestamps only, never a token or the raw body", () => {
	const report: UsageReport = { status: "ok", windows: [{ label: "5h session", usedPercent: 50, resetAt: 5 }], limitReached: false, plan: "Max", email: "me@x.io" };
	assert.deepEqual(cachedOf(report, 7), { at: 7, status: "ok", windows: [{ label: "5h session", usedPercent: 50, resetAt: 5 }] });
	assert.equal(cachedOf({ status: "error", error: "x".repeat(500), relogin: false }, 7).error!.length, 200);
});

test("background refresh: only stale entries, one refresher at a time across processes, results shared", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mapkg-usage-"));
	try {
		const path = join(dir, "usage.json");
		let now = NOW;
		const a = new UsageCache({ store: store(path), now: () => now, isAlive: () => true, pid: 1 });
		const b = new UsageCache({ store: store(path), now: () => now, isAlive: () => true, pid: 2 });
		const calls: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow = async (account: string): Promise<UsageReport> => {
			calls.push(`a:${account}`);
			await gate;
			return { status: "ok", windows: [{ label: "5h session", usedPercent: 90 }], limitReached: false };
		};
		const fast = async (account: string): Promise<UsageReport> => {
			calls.push(`b:${account}`);
			return { status: "ok", windows: [], limitReached: false };
		};
		const first = a.refresh(["x", "y"], slow);
		await new Promise((r) => setTimeout(r, 20));
		await b.refresh(["x", "y"], fast); // a holds the claim: b does not fetch
		assert.deepEqual(calls.sort(), ["a:x", "a:y"]);
		release();
		await first;
		assert.equal(b.get("x")?.windows?.[0]?.usedPercent, 90, "the other process sees the result");
		assert.equal(JSON.parse(readFileSync(path, "utf8")).refresh, undefined, "claim released");
		now += USAGE_FRESH_MS - 1;
		await b.refresh(["x", "y"], fast);
		assert.deepEqual(calls.length, 2, "fresh entries are not fetched again");
		now += 2;
		await b.refresh(["x"], fast);
		assert.deepEqual(calls.at(-1), "b:x");
		// A claim of a dead process does not block.
		const c = new UsageCache({ store: store(path), now: () => now, isAlive: (pid) => pid !== 9, pid: 9 });
		store(path).update((s) => { s.refresh = { pid: 9, token: "t", until: now + 60_000 }; });
		now += USAGE_FRESH_MS;
		await b.refresh(["y"], fast);
		assert.deepEqual(calls.at(-1), "b:y");
		assert.ok(c);
		// A failing fetch is stored as an error (unknown), never thrown.
		now += USAGE_FRESH_MS;
		await b.refresh(["x"], async () => { throw new Error("network down"); });
		assert.equal(b.get("x")?.status, "error");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
