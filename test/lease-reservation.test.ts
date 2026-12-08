import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { emptyLeases, LeaseBook, LEASE_STALE_MS, type LeaseState } from "../src/leases.ts";
import { JsonFileStore } from "../src/state-file.ts";

const members = ["a", "b"].map((account, priority) => ({ account, priority }));
const ready = { usable: () => true, coolingUntil: () => undefined };
const store = (path: string) => new JsonFileStore<LeaseState>(path, {
	version: 1, locked: true, lockTimeoutMs: 150, empty: emptyLeases,
	parse: (raw) => ({ leases: raw.leases as LeaseState["leases"], last: raw.last as LeaseState["last"] }),
});

test("run boundary: release remembers, resume reselects; active duplicate is sticky and does not count itself", () => {
	const book = new LeaseBook();
	assert.equal(book.acquire("s", "owner", members, ready, "agent")?.account, "a");
	book.release("s", "owner");
	assert.equal(book.acquire("s", "owner", members, ready, "agent")?.account, "a", "free previous kept");
	book.release("s", "owner");
	book.hold("main", { account: "a", kind: "main", label: "main", pid: process.pid });
	assert.equal(book.acquire("s", "owner", members, ready, "agent")?.account, "b", "busy previous -> free");
	book.release("main");
	book.hold("other", { account: "b", kind: "agent", label: "other", pid: process.pid });
	const before = book.get("s");
	assert.equal(book.acquire("s", "owner", members, ready, "agent")?.account, "b", "duplicate cannot move to now-free a");
	assert.deepEqual(book.get("s"), before, "duplicate keeps reservation generation and heartbeat");
	assert.equal(book.users("b", "s"), 1);
	book.release("s", "owner");
	assert.equal(book.acquire("s", "owner", members, ready, "agent")?.account, "a", "next run does reconsider");
});

test("fresh snapshot excludes own, dead and stale leases; occupancy is global across pools", () => {
	const dir = mkdtempSync(join(tmpdir(), "lease-select-"));
	try {
		const disk = store(join(dir, "leases.json"));
		const now = 1_000_000;
		const book = new LeaseBook({ store: disk, now: () => now, isAlive: (pid) => pid !== 99 });
		// Written after construction to prove acquire uses a fresh snapshot, not the cached state.
		disk.update((s) => {
			for (const [key, pid, heartbeat] of [["dead", 99, now], ["stale", 2, now - LEASE_STALE_MS - 1], ["self", 2, 0]] as const) {
				s.leases[key] = { account: "a", pid, heartbeat, kind: "agent", label: key };
			}
			s.last.owner = { account: "a", at: now };
		});
		assert.equal(book.acquire("self", "owner", members, ready, "agent")?.account, "a");
		// Different pool with an overlapping account still sees that occupant.
		assert.equal(book.acquire("second", "second", [{ account: "a", priority: 0 }, { account: "c", priority: 1 }], ready, "agent")?.account, "c");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("foreign live session cannot be stolen; late release/heartbeat cannot affect a replacement generation", () => {
	const dir = mkdtempSync(join(tmpdir(), "lease-owner-"));
	try {
		const path = join(dir, "leases.json");
		let now = 1000;
		const a = new LeaseBook({ store: store(path), now: () => now, isAlive: () => true });
		const b = new LeaseBook({ store: store(path), now: () => now, isAlive: () => true });
		a.acquire("s", "owner", members, ready, "agent", 1);
		assert.throws(() => b.acquire("s", "owner", members, ready, "agent", 2), /another owner/);
		assert.throws(() => b.hold("s", { account: "b", kind: "agent", label: "intruder", pid: 2 }), /another owner/);
		b.touch(["s"]);
		b.release("s", "owner");
		assert.equal(a.get("s")?.pid, 1);
		now += LEASE_STALE_MS + 1;
		b.acquire("s", "owner", members, ready, "replacement", 2);
		const replacement = store(path).read().leases.s;
		now += 10;
		a.touch(["s"]);
		a.release("s", "owner");
		assert.deepEqual(store(path).read().leases.s, replacement);
		assert.equal(b.last("owner"), undefined);
		b.release("s", "owner");
		assert.equal(b.last("owner"), "a");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("same PID but different LeaseBook generation cannot heartbeat or release another reservation", () => {
	const dir = mkdtempSync(join(tmpdir(), "lease-generation-"));
	try {
		const path = join(dir, "leases.json");
		let now = 1000;
		const options = { now: () => now, isAlive: () => true };
		const a = new LeaseBook({ ...options, store: store(path) });
		const b = new LeaseBook({ ...options, store: store(path) });
		a.acquire("s", "owner", members, ready, "old");
		now += LEASE_STALE_MS + 1;
		b.acquire("s", "owner", members, ready, "new");
		const before = store(path).read();
		now++;
		a.touch(["s"]);
		a.release("s", "owner");
		assert.deepEqual(store(path).read(), before);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("failed release ends locally; acquire retries original release before selecting a free account", () => {
	const dir = mkdtempSync(join(tmpdir(), "lease-release-retry-"));
	try {
		const path = join(dir, "leases.json"), lock = `${path}.lock`;
		let now = 1000;
		const book = new LeaseBook({ store: store(path), now: () => now, isAlive: () => true });
		assert.equal(book.acquire("s", "original-owner", members, ready, "agent")?.account, "a");
		book.hold("other", { account: "a", kind: "main", label: "other", pid: process.pid });
		const before = store(path).read().leases.s!;
		mkdirSync(lock);
		now += 100;
		assert.throws(() => book.release("s", "original-owner"), /Lease lock busy/);
		assert.throws(() => book.release("s", "wrong-owner"), /Lease lock busy/, "duplicate release retains original pending metadata");
		assert.throws(() => book.touch(["s", "other"]), /Lease lock busy/);
		assert.throws(() => book.acquire("s", "next-owner", members, ready, "agent"), /Lease lock busy/);
		assert.deepEqual(store(path).read().leases.s, before, "no unlocked deletion or heartbeat");
		rmSync(lock, { recursive: true });
		assert.equal(book.acquire("s", "next-owner", members, ready, "agent")?.account, "b", "resume is not an active duplicate");
		assert.equal(book.last("original-owner"), "a");
		assert.equal(book.last("wrong-owner"), undefined);
		assert.notEqual(book.get("s")?.token, before.token);
		book.retryReleases();
		assert.equal(book.get("s")?.account, "b", "no pending retry can delete the new run");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("heartbeat retries failed releases even with no active keys; it never revives the finished run", () => {
	const dir = mkdtempSync(join(tmpdir(), "lease-release-heartbeat-"));
	try {
		const path = join(dir, "leases.json"), lock = `${path}.lock`;
		const book = new LeaseBook({ store: store(path) });
		book.acquire("s", "owner", members, ready, "agent");
		mkdirSync(lock);
		assert.throws(() => book.release("s", "owner"), /Lease lock busy/);
		rmSync(lock, { recursive: true });
		book.touch([]);
		book.touch(["s"]); // Even a stale caller's key list cannot restore it.
		assert.equal(book.get("s"), undefined);
		assert.equal(book.last("owner"), "a");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pending release never deletes or overwrites affinity for a replacement PID/generation", () => {
	for (const replacementPid of [1, 2]) {
		const dir = mkdtempSync(join(tmpdir(), "lease-release-generation-"));
		try {
			const path = join(dir, "leases.json"), lock = `${path}.lock`;
			let now = 1000;
			const options = { now: () => now, isAlive: () => true };
			const old = new LeaseBook({ ...options, store: store(path) });
			const next = new LeaseBook({ ...options, store: store(path) });
			old.acquire("s", "owner", members, ready, "old", 1);
			mkdirSync(lock);
			assert.throws(() => old.release("s", "owner"), /Lease lock busy/);
			rmSync(lock, { recursive: true });
			now += LEASE_STALE_MS + 1;
			next.acquire("s", "owner", members, ready, "replacement", replacementPid);
			store(path).update((s) => { s.last.owner = { account: "b", at: now }; });
			const before = store(path).read();
			now++;
			old.touch(["s"]); // Flush pending, but do not renew or delete replacement.
			old.release("s", "owner");
			assert.deepEqual(store(path).read(), before);
			assert.throws(() => old.acquire("s", "owner", members, ready, "old", 1), /another owner/);
			assert.deepEqual(store(path).read(), before);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
});

test("lock contention and orphan metadata fail closed in bounded time; exceptions unlock", () => {
	const dir = mkdtempSync(join(tmpdir(), "lease-lock-"));
	try {
		const path = join(dir, "leases.json");
		const disk = store(path);
		const lock = `${path}.lock`;
		for (const owner of [undefined, { pid: process.pid }, { pid: 99999999 }]) {
			mkdirSync(lock);
			if (owner) writeFileSync(join(lock, "owner.json"), JSON.stringify(owner));
			const start = Date.now();
			assert.throws(() => disk.update(() => assert.fail("must not mutate")), /Lease lock busy/);
			assert.ok(Date.now() - start < 2000);
			if (owner) assert.deepEqual(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")), owner);
			rmSync(lock, { recursive: true });
		}
		assert.throws(() => disk.update(() => { throw new Error("mutator failed"); }), /mutator failed/);
		disk.update((s) => { s.last.ok = { account: "a", at: 1 }; });
		assert.equal(disk.read().last.ok?.account, "a");
		writeFileSync(path, "{broken");
		assert.throws(() => disk.update(() => assert.fail("must not discard corrupt leases")));
		assert.equal(readFileSync(path, "utf8"), "{broken");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

function message(child: ChildProcess, expected: string): Promise<any> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => done(new Error(`Timed out waiting for ${expected}`)), 10_000);
		const onExit = (code: number | null) => done(new Error(`Child exited: ${code}`));
		const onMessage = (value: any) => {
			if (value.event === "error") done(new Error(value.error));
			else if (value.event === expected) done(undefined, value);
		};
		function done(error?: Error, value?: any) {
			clearTimeout(timer);
			child.off("exit", onExit);
			child.off("message", onMessage);
			if (error) reject(error); else resolve(value);
		}
		child.on("exit", onExit);
		child.on("message", onMessage);
	});
}

test("simultaneous processes reserve different free accounts and preserve every lease update", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lease-process-"));
	const path = join(dir, "leases.json");
	const children: ChildProcess[] = [];
	try {
		const worker = fileURLToPath(new URL("./fixtures/lease-worker.ts", import.meta.url));
		const readyMessages = ["one", "two"].map((key) => {
			const child = fork(worker, [path, key], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
			children.push(child);
			return message(child, "ready");
		});
		await Promise.all(readyMessages);
		const acquisitions = children.map((child) => message(child, "acquired"));
		children.forEach((child) => child.send("acquire"));
		const results = await Promise.all(acquisitions);
		assert.deepEqual(results.map((r) => r.account).sort(), ["a", "b"]);
		assert.equal(Object.keys(store(path).read().leases).length, 2);
		const finishes = children.map((child) => message(child, "finished"));
		children.forEach((child) => child.send("finish"));
		await Promise.all(finishes);
		const final = store(path).read();
		assert.deepEqual(Object.keys(final.leases).sort(), ["one-main", "two-main"]);
		assert.deepEqual(Object.keys(final.last).sort(), ["one", "two"]);
		assert.deepEqual(Object.values(final.last).map((v) => v.account).sort(), ["a", "b"]);
	} finally {
		await Promise.all(children.map((child) => new Promise<void>((resolve) => {
			if (child.exitCode !== null) return resolve();
			child.once("exit", () => resolve());
			child.kill();
		})));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});
