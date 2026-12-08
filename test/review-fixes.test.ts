import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { allocate, type AllocationInput, type QueueEntry } from "../src/allocate.ts";
import { CooldownTracker } from "../src/cooldown.ts";
import { emptyLeases, LeaseBook, type LeaseState, parseLeaseState } from "../src/leases.ts";
import { JsonFileStore, lockFs } from "../src/state-file.ts";

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
const withDir = async (fn: (dir: string) => void | Promise<void>) => {
	const dir = mkdtempSync(join(tmpdir(), "mapkg-review-"));
	try {
		await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};
const store = (path: string) => new JsonFileStore<LeaseState>(path, { version: 1, locked: true, lockTimeoutMs: 200, empty: emptyLeases, parse: parseLeaseState });

// ---- 1. exact cooldown only moves later ------------------------------------------------------------

test("setUntil never shortens a cooldown: a longer one (Retry-After, another process) is kept, reason unchanged", () => {
	const now = 1_000_000;
	const cooldowns = new CooldownTracker({ now: () => now });
	cooldowns.mark("acc", "opus", 6 * 3600_000, "rate_limit (429)"); // long Retry-After
	assert.equal(cooldowns.setUntil("acc", "opus", now + 3600_000, (old) => `${old} · 5h session full`), undefined);
	assert.deepEqual([cooldowns.get("acc", "opus")!.until, cooldowns.get("acc", "opus")!.reason], [now + 6 * 3600_000, "rate_limit (429)"]);
	assert.equal(cooldowns.setUntil("acc", "opus", now + 6 * 3600_000, "same"), undefined, "equal end: nothing changes");
	assert.equal(cooldowns.setUntil("acc", "opus", now + 9 * 3600_000, (old) => `${old} · 7d weekly full`)?.until, now + 9 * 3600_000);
	assert.equal(cooldowns.get("acc", "opus")!.reason, "rate_limit (429) · 7d weekly full");
});

// ---- 2. lock cleanup -------------------------------------------------------------------------------

test("lock: owner.json write failure removes the just-created lock and rethrows; the next update works", () =>
	withDir((dir) => {
		const path = join(dir, "leases.json");
		const original = lockFs.writeOwner;
		lockFs.writeOwner = () => { throw errno("ENOSPC"); };
		try {
			assert.throws(() => store(path).update(() => {}), /ENOSPC/);
		} finally {
			lockFs.writeOwner = original;
		}
		assert.equal(existsSync(`${path}.lock`), false, "no stuck lock");
		store(path).update((s) => { s.last.x = { account: "a", at: 1 }; });
		assert.equal(store(path).read().last.x?.account, "a");
	}));

test("lock: transient EPERM/EBUSY/ENOTEMPTY on unlock is retried; the lock is released", () =>
	withDir((dir) => {
		const path = join(dir, "leases.json");
		const { unlink, rmdir } = lockFs;
		let unlinkFails = 2;
		let rmdirFails = 3;
		lockFs.unlink = (p) => { if (unlinkFails-- > 0) throw errno("EBUSY"); unlink(p); };
		lockFs.rmdir = (p) => { if (rmdirFails-- > 0) throw errno(rmdirFails % 2 ? "EPERM" : "ENOTEMPTY"); rmdir(p); };
		try {
			store(path).update((s) => { s.last.y = { account: "b", at: 1 }; });
		} finally {
			Object.assign(lockFs, { unlink, rmdir });
		}
		assert.equal(existsSync(`${path}.lock`), false);
		assert.equal(store(path).read().last.y?.account, "b");
	}));

test("lock: an unlock failure never replaces the mutate error; after a successful write it is a clear error", () =>
	withDir((dir) => {
		const path = join(dir, "leases.json");
		const { rmdir } = lockFs;
		lockFs.rmdir = () => { throw errno("EPERM"); };
		try {
			assert.throws(() => store(path).update(() => { throw new Error("mutator failed"); }), /^Error: mutator failed$/);
			rmdir(`${path}.lock`); // clean the stuck (empty) lock left by the permanent failure
			assert.throws(() => store(path).update((s) => { s.last.z = { account: "c", at: 1 }; }), /leases\.json was saved, but its lock could not be released: EPERM/);
		} finally {
			lockFs.rmdir = rmdir;
		}
		assert.equal(JSON.parse(readFileSync(path, "utf8")).last.z.account, "c", "the state was written");
	}));

// ---- 3. main-session lease of another live window --------------------------------------------------

test("hold: a main lease of the same session in another live window is taken over, not thrown; agents stay protected", () =>
	withDir((dir) => {
		const path = join(dir, "leases.json");
		const a = new LeaseBook({ store: store(path), isAlive: () => true });
		const b = new LeaseBook({ store: store(path), isAlive: () => true });
		a.hold("s", { account: "x", kind: "main", label: "main session", pid: 1 });
		assert.doesNotThrow(() => b.hold("s", { account: "y", kind: "main", label: "main session", pid: 2 }));
		assert.deepEqual([b.get("s")?.account, b.get("s")?.pid], ["y", 2]);
		a.touch(["s"]); // the old window's heartbeat no longer touches it
		a.release("s");
		assert.equal(b.get("s")?.pid, 2);
		a.hold("agent", { account: "x", kind: "agent", label: "agent", pid: 1 });
		assert.throws(() => b.hold("agent", { account: "y", kind: "agent", label: "agent", pid: 2 }), /already leased by another owner/);
	}));

// ---- 4. queue fairness -----------------------------------------------------------------------------

const POOL = ["a1", "a2"].map((account, i) => ({ account, priority: i + 1 }));
const NOW = 1_800_000_000_000;
const waiter = (project: string, extra: Partial<QueueEntry>): QueueEntry => ({ pool: "p", project, enqueuedAt: NOW - 10_000, pid: 1, heartbeat: NOW, expires: NOW + 60_000, ...extra });
const input = (over: Partial<AllocationInput>): AllocationInput => ({
	pool: "p", model: "claude-sonnet-5", project: "sonnet-proj", members: POOL,
	occupants: [{ account: "a1", kind: "agent", project: "busy" }], queue: [],
	usable: () => true, coolingUntil: () => undefined, maxProjects: () => 1, usageBlock: () => undefined, now: NOW, ...over,
});

test("queue: an opus project waiting because every account cools for opus does not hold a slot from a sonnet project", () => {
	const opus = waiter("opus-proj", { kind: "cooling", model: "claude-opus-4-8", accounts: [] });
	assert.deepEqual(allocate(input({ queue: [opus] })), { ok: true, account: "a2", reason: "priority" });
	// Same model, cooling for that model: still no slot held.
	assert.equal((allocate(input({ queue: [{ ...opus, model: "claude-sonnet-5" }] })) as { ok: boolean }).ok, true);
	// A slot-blocked waiter of ANOTHER model holds nothing either.
	assert.equal((allocate(input({ queue: [waiter("o2", { kind: "limit", model: "claude-opus-4-8", accounts: ["a1", "a2"] })] })) as { ok: boolean }).ok, true);
	// A slot-blocked waiter of the same model that could use the free account a2 does.
	const blocked = allocate(input({ queue: [waiter("s2", { kind: "limit", model: "claude-sonnet-5", accounts: ["a1", "a2"] }), opus] }));
	assert.ok(blocked && !blocked.ok);
	assert.equal(blocked.wait.position, 3, "positions still count every older waiter");
	assert.match(blocked.reason, /^free slots kept for 1 older waiting project; queue position 3$/);
	// … unless its accounts do not include the free one.
	assert.equal((allocate(input({ queue: [waiter("s3", { kind: "limit", model: "claude-sonnet-5", accounts: ["a9"] })] })) as { ok: boolean }).ok, true);
});

test("queue entries record kind, model and usable accounts", () =>
	withDir((dir) => {
		const book = new LeaseBook({ store: store(join(dir, "leases.json")), isAlive: () => true });
		const ready = { usable: () => true, coolingUntil: (a: string) => (a === "a2" ? NOW + 60_000 : undefined) };
		book.acquire("busy", "busy", POOL, ready, "agent", 1, { pool: "p", model: "m", project: "busy", maxProjects: () => 1 });
		const got = book.acquire("s", "s", POOL, ready, "agent", 1, { pool: "p", model: "m", project: "w", maxProjects: () => 1 });
		assert.equal(got?.wait?.kind, "limit");
		const entry = book.waiting()[0]!;
		assert.deepEqual([entry.kind, entry.model, entry.accounts], ["limit", "m", ["a1"]]);
	}));
