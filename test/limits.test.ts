import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptySettings, readSettings, writeSettings } from "../src/config.ts";
import { formatList } from "../src/format.ts";
import { parseLabelArgs } from "../src/label.ts";
import { formatPoolStatus } from "../src/pool-status.ts";
import { resolvePools } from "../src/pools.ts";
import { followResets } from "../src/reset-follow.ts";

const parse = (line: string) => parseLabelArgs(line.split(/\s+/).filter(Boolean));

test("/label-account <account> projects <n|off> and threshold <percent|off|default>", () => {
	assert.deepEqual(parse("anthropic-account-3 projects 2"), { kind: "projects", account: "anthropic-account-3", maxProjects: 2 });
	assert.deepEqual(parse("anthropic-account-3 projects off"), { kind: "projects", account: "anthropic-account-3", maxProjects: null });
	assert.deepEqual(parse("anthropic threshold 90"), { kind: "threshold", account: "anthropic", threshold: 90 });
	assert.deepEqual(parse("anthropic threshold 90%"), { kind: "threshold", account: "anthropic", threshold: 90 });
	assert.deepEqual(parse("anthropic threshold off"), { kind: "threshold", account: "anthropic", threshold: "off" });
	assert.deepEqual(parse("anthropic threshold default"), { kind: "threshold", account: "anthropic", threshold: null });
	for (const bad of ["anthropic projects 0", "anthropic projects 1.5", "anthropic projects many", "anthropic threshold 0", "anthropic threshold 101"]) {
		assert.equal(parse(bad).kind, "error", bad);
	}
	// Names that merely contain the word still work as before.
	assert.deepEqual(parse("anthropic projects team"), { kind: "error", error: 'projects takes a whole number from 1 (or off), not "team"' });
	assert.deepEqual(parse("anthropic name projects 2"), { kind: "set", account: "anthropic", name: "projects 2" });
	assert.deepEqual(parse("anthropic Big projects account"), { kind: "set", account: "anthropic", name: "Big projects account" });
});

test("limits round-trip in multiple-account.json next to names; invalid values are ignored", () => {
	const d = mkdtempSync(join(tmpdir(), "multiple-account-limits-"));
	try {
		const path = join(d, "multiple-account.json");
		writeSettings(path, {
			...emptySettings(),
			accounts: { "anthropic-account-3": { name: "Console", maxProjects: 2, usageThreshold: 90 }, anthropic: { usageThreshold: "off" } },
		});
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).accounts, {
			"anthropic-account-3": { name: "Console", maxProjects: 2, usageThreshold: 90 },
			anthropic: { usageThreshold: "off" },
		});
		assert.deepEqual(readSettings(path).settings.accounts, {
			"anthropic-account-3": { name: "Console", maxProjects: 2, usageThreshold: 90 },
			anthropic: { usageThreshold: "off" },
		});
		writeFileSync(path, JSON.stringify({ accounts: { a: { maxProjects: 0, usageThreshold: 150 }, b: { maxProjects: "2" } } }));
		assert.deepEqual(readSettings(path).settings.accounts, {});
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("/switch-account list and /pool show limits, projects in use, usage and waiting projects", () => {
	const list = formatList([{ family: "anthropic", name: "Anthropic", loggedIn: [{ id: "anthropic", family: "anthropic", n: 1 }, { id: "anthropic-account-3", family: "anthropic", n: 3 }], details: { "anthropic-account-3": "projects \u2264 2 \u00b7 threshold 90%" } }], "anthropic");
	assert.match(list, /\n {4}anthropic-account-3 \u00b7 projects \u2264 2 \u00b7 threshold 90%/);
	assert.match(list, /\u25cf anthropic\n/);

	const ids = ["anthropic", "anthropic-account-3"];
	const kinds = new Map(ids.map((id) => [id, "oauth" as const]));
	const result = resolvePools({}, { ids, kinds }, ["anthropic"]);
	const status = formatPoolStatus({
		result,
		settingsPath: "x.json",
		providerName: (f) => f,
		describe: (a) => a,
		loggedIn: new Set(ids),
		kinds,
		cooldowns: [],
		holders: [],
		pid: 1,
		now: Date.parse("2026-12-08T14:30:00"),
		accountFacts: (a) => (a === "anthropic-account-3" ? ["projects 1/2", "usage 91% (5h session), threshold 85%"] : []),
		waiting: [{ pool: "anthropic", project: "f:\\work\\b", enqueuedAt: Date.parse("2026-12-08T14:02:00"), pid: 1, heartbeat: 0, expires: 0 }],
	});
	assert.match(status, /anthropic-account-3 +subscription \u00b7 projects 1\/2 \u00b7 usage 91% \(5h session\), threshold 85%/);
	assert.match(status, /waiting for an account \(oldest first\): 1\. f:\\work\\b \(since 14:02\)/);
});

test("/pool reset in another window: followed once, only by windows on that pool, and only while idle", () => {
	// A window starts after two resets of fable: nothing to replay.
	let seen: Record<string, number> = { fable: 2 };
	let r = followResets(seen, { fable: 2 }, "fable", true);
	assert.deepEqual(r.actions, []);
	// Another window resets fable while this one is busy: wait, do not mark seen.
	r = followResets(seen, { fable: 3 }, "fable", false);
	assert.deepEqual(r.actions, [{ pool: "fable", generation: 3, action: "wait" }]);
	seen = r.seen;
	assert.equal(seen.fable, 2);
	// Idle now: switch once …
	r = followResets(seen, { fable: 3 }, "fable", true);
	assert.deepEqual(r.actions, [{ pool: "fable", generation: 3, action: "switch" }]);
	seen = r.seen;
	// … and never again for the same generation.
	assert.deepEqual(followResets(seen, { fable: 3 }, "fable", true).actions, []);
	// A reset of another pool is only marked seen.
	r = followResets(seen, { fable: 3, anthropic: 1 }, "fable", true);
	assert.deepEqual(r.actions, [{ pool: "anthropic", generation: 1, action: "skip" }]);
	assert.deepEqual(r.seen, { fable: 3, anthropic: 1 });
	// A rewritten file (older version) resyncs instead of switching.
	r = followResets(r.seen, { anthropic: 1 }, "fable", true);
	assert.deepEqual(r.actions, []);
	assert.equal(r.seen.fable, 0);
	assert.deepEqual(followResets(r.seen, { fable: 1, anthropic: 1 }, "fable", true).actions, [{ pool: "fable", generation: 1, action: "switch" }]);
});
