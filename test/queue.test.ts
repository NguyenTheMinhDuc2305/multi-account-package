import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { QUEUE_GRACE_MS } from "../src/allocate.ts";
import { emptyLeases, LeaseBook, type LeaseState, parseLeaseState } from "../src/leases.ts";
import { resolvePools, routeOf, type Logins } from "../src/pools.ts";
import { JsonFileStore } from "../src/state-file.ts";

const store = (path: string) => new JsonFileStore<LeaseState>(path, { version: 1, locked: true, empty: emptyLeases, parse: parseLeaseState });
const members = ["a", "b"].map((account, i) => ({ account, priority: i + 1 }));
const ready = { usable: () => true, coolingUntil: () => undefined };
const one = { maxProjects: () => 1 };

function withDir(fn: (dir: string) => void | Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), "mapkg-queue-"));
		try {
			await fn(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	};
}

test("refused acquire reserves nothing, persists the project's queue place across retries, and the oldest waiter gets the freed slot", withDir((dir) => {
	let now = 1_000_000;
	const path = join(dir, "leases.json");
	const book = new LeaseBook({ store: store(path), now: () => now, isAlive: () => true });
	const other = new LeaseBook({ store: store(path), now: () => now, isAlive: () => true }); // another Pi window
	const policy = (project: string) => ({ pool: "anthropic", project, ...one });
	assert.equal(book.acquire("s1", "o1", members, ready, "agent", 1, policy("p1"))?.account, "a");
	assert.equal(book.acquire("s2", "o2", members, ready, "agent", 1, policy("p2"))?.account, "b");

	now += 1000;
	const p3 = other.acquire("s3", "o3", members, ready, "agent", 2, policy("p3"));
	assert.deepEqual(p3?.wait, { kind: "limit", retryAfterSec: 30, position: 1 });
	assert.equal(p3?.error, 'no account available yet in pool "anthropic" (project limit reached; queue position 1); not started, retry in 30s');
	assert.equal(book.get("s3"), undefined, "nothing reserved for a refused run");
	now += 1000;
	assert.equal(book.acquire("s4", "o4", members, ready, "agent", 1, policy("p4"))?.wait?.position, 2);
	now += 1000;
	assert.equal(other.acquire("s3b", "o3", members, ready, "agent", 2, policy("p3"))?.wait?.position, 1, "a retry keeps its place");
	assert.equal(book.acquire("s4", "o4", members, ready, "agent", 1, policy("p4"))?.wait?.position, 2);
	assert.deepEqual(book.waiting().map((q) => q.project), ["p3", "p4"]);

	// Another agent of p1 joins p1's account: not blocked by the queue, no new slot.
	assert.equal(book.acquire("s1b", "o1b", members, ready, "agent", 1, policy("p1"))?.account, "a");

	book.release("s2", "o2"); // b frees up
	now += 1000;
	const jumper = book.acquire("s4", "o4", members, ready, "agent", 1, policy("p4"));
	assert.equal(jumper?.wait?.kind, "queue", "the newer project must not jump ahead");
	assert.equal(jumper?.wait?.position, 2);
	assert.equal(other.acquire("s3", "o3", members, ready, "agent", 2, policy("p3"))?.account, "b", "the oldest waiter gets it");
	assert.deepEqual(book.waiting().map((q) => q.project), ["p4"], "served projects leave the queue");
	assert.equal(book.acquire("s4", "o4", members, ready, "agent", 1, policy("p4"))?.wait?.position, 1);
}));

test("stale and dead waiters are dropped: a project that stopped asking, or whose process is gone, holds no place", withDir((dir) => {
	let now = 1_000_000;
	const dead = new Set<number>();
	const path = join(dir, "leases.json");
	const book = new LeaseBook({ store: store(path), now: () => now, isAlive: (pid) => !dead.has(pid) });
	const policy = (project: string) => ({ pool: "anthropic", project, ...one });
	book.acquire("s1", "o1", members, ready, "agent", 1, policy("p1"));
	book.acquire("s2", "o2", members, ready, "agent", 1, policy("p2"));
	assert.equal(book.acquire("w1", "w1", members, ready, "agent", 7, policy("gone"))?.wait?.position, 1);
	now += 1;
	assert.equal(book.acquire("w2", "w2", members, ready, "agent", 8, policy("quiet"))?.wait?.position, 2);
	now += 1;
	assert.equal(book.acquire("w3", "w3", members, ready, "agent", 1, policy("p3"))?.wait?.position, 3);
	dead.add(7);
	assert.equal(book.acquire("w3", "w3", members, ready, "agent", 1, policy("p3"))?.wait?.position, 2, "dead process dropped");
	now += 30_000 + QUEUE_GRACE_MS - 1;
	book.acquire("w3", "w3", members, ready, "agent", 1, policy("p3"));
	now += 2;
	assert.equal(book.acquire("w3", "w3", members, ready, "agent", 1, policy("p3"))?.wait?.position, 1, "stopped asking: dropped");
	assert.deepEqual(store(path).read().queue && Object.values(store(path).read().queue!).map((q) => q.project), ["p3"]);
}));

test("every account cooling: refused with the not-started message instead of a doomed run", withDir((dir) => {
	const now = Date.parse("2026-12-08T13:00:00");
	const book = new LeaseBook({ store: store(join(dir, "leases.json")), now: () => now, isAlive: () => true });
	const until = now + 65 * 60_000;
	const got = book.acquire("s", "o", members, { usable: () => true, coolingUntil: (a) => (a === "a" ? until : until + 1) }, "agent", 1, { pool: "fable", project: "p" });
	assert.equal(got?.account, undefined);
	assert.deepEqual(got?.wait, { kind: "cooling", retryAfterSec: 900, position: 1 });
	assert.equal(got?.error, 'no account available yet in pool "fable" (all accounts cooling until 14:05); not started, retry in 900s');
	assert.equal(book.get("s"), undefined);
}));

test("an account in two chat pools (fable with models + default anthropic) validates, and its occupancy and projects are global", withDir((dir) => {
	const logins: Logins = { ids: ["anthropic", "anthropic-account-2", "anthropic-account-3"], kinds: new Map([["anthropic", "oauth"], ["anthropic-account-2", "oauth"], ["anthropic-account-3", "oauth"]]) };
	const raw = {
		pools: {
			fable: { models: ["claude-fable-5-2"], members: [{ account: "anthropic-account-3", priority: 1 }] },
			anthropic: { default: true, members: [{ account: "anthropic-account-3", priority: 1 }, { account: "anthropic", priority: 2 }, { account: "anthropic-account-2", priority: 3 }] },
		},
	};
	const resolved = resolvePools(raw, logins, ["anthropic", "openai-codex"]);
	assert.ok(resolved.ok, resolved.ok ? "" : resolved.errors.join("; "));
	if (!resolved.ok) return;
	const fable = routeOf(resolved.value, "anthropic", "claude-fable-5-2")!;
	const anthropic = routeOf(resolved.value, "anthropic", "claude-opus-4-8")!;
	assert.equal(fable.name, "fable");
	assert.equal(anthropic.name, "anthropic");
	assert.ok(anthropic.members.some((m) => m.account === "anthropic-account-3"));

	const book = new LeaseBook({ store: store(join(dir, "leases.json")), isAlive: () => true });
	const limit = { maxProjects: (a: string) => (a === "anthropic-account-3" ? 1 : undefined) };
	assert.equal(book.acquire("f1", "f1", fable.members, ready, "agent", 1, { pool: "fable", project: "p1", ...limit })?.account, "anthropic-account-3");
	// The anthropic pool sees fable's agent: account 3 is occupied (least occupied → account 1) …
	assert.equal(book.acquire("x1", "x1", anthropic.members, ready, "agent", 1, { pool: "anthropic", project: "p1" })?.account, "anthropic");
	// … and its project slot is taken globally: a new project in fable must wait.
	const p2 = book.acquire("f2", "f2", fable.members, ready, "agent", 1, { pool: "fable", project: "p2", ...limit });
	assert.equal(p2?.wait?.kind, "limit");
	// The same project in either pool may use it (it is already there).
	assert.equal(book.acquire("f3", "f3", fable.members, ready, "agent", 1, { pool: "fable", project: "p1", ...limit })?.account, "anthropic-account-3");
	assert.equal(book.users("anthropic-account-3"), 2, "occupancy counted by account id across pools");
}));

test("/pool reset generation is shared through the lease file and survives other updates", withDir((dir) => {
	const path = join(dir, "leases.json");
	const a = new LeaseBook({ store: store(path), isAlive: () => true });
	const b = new LeaseBook({ store: store(path), isAlive: () => true });
	assert.deepEqual(b.resets(), {});
	assert.equal(a.bumpReset("fable"), 1);
	b.hold("m", { account: "x", kind: "main", label: "main", pid: 1 });
	assert.equal(b.bumpReset("fable"), 2);
	assert.deepEqual(a.resets(), { fable: 2 });
}));

test("a failover move keeps the agent's project; the project then counts on the new account", () => {
	const book = new LeaseBook({ isAlive: () => true });
	book.acquire("s", "o", members, ready, "agent", process.pid, { pool: "p", project: "proj" });
	book.hold("s", { account: "b", kind: "agent", label: "agent", pid: process.pid });
	assert.equal(book.get("s")?.project, "proj");
	assert.equal(book.get("s")?.account, "b");
});

function message(child: ChildProcess, expected: string): Promise<any> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => done(new Error(`Timed out waiting for ${expected}`)), 15_000);
		const onExit = (code: number | null) => done(new Error(`Child exited: ${code}`));
		const onMessage = (value: any) => {
			if (value.event === "error") done(new Error(value.error));
			else if (value.event === expected) done(undefined, value);
		};
		function done(error?: Error, value?: any) {
			clearTimeout(timer);
			child.off("exit", onExit);
			child.off("message", onMessage);
			if (error) reject(error);
			else resolve(value);
		}
		child.on("exit", onExit);
		child.on("message", onMessage);
	});
}

test("two processes racing for the last project slot: exactly one gets it, the other is queued, nothing is lost", withDir(async (dir) => {
	const path = join(dir, "leases.json");
	const worker = fileURLToPath(new URL("./fixtures/alloc-worker.ts", import.meta.url));
	const children: ChildProcess[] = [];
	try {
		for (const project of ["proj-one", "proj-two"]) {
			children.push(fork(worker, [path, project], { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
		}
		await Promise.all(children.map((c) => message(c, "ready")));
		let waitingBefore: string | undefined;
		for (let round = 0; round < 5; round++) {
			const results = children.map((c) => message(c, "acquired"));
			children.forEach((c) => c.send("acquire"));
			const got = await Promise.all(results);
			const winners = got.filter((r) => r.account);
			const losers = got.filter((r) => r.wait);
			assert.equal(winners.length, 1, JSON.stringify(got));
			assert.equal(losers.length, 1);
			// Refused while the older waiter is still queued: behind it (2); after it was served: first (1).
			assert.equal(losers[0].wait.position, losers[0].wait.kind === "queue" ? 2 : 1);
			// From the second round on, whoever asks first: the project that waited gets the slot (FIFO).
			if (waitingBefore) assert.equal(winners[0].project, waitingBefore);
			assert.ok(["limit", "queue"].includes(losers[0].wait.kind));
			waitingBefore = losers[0].project;
			const state = store(path).read();
			assert.equal(Object.keys(state.leases).length, 1);
			assert.deepEqual(Object.values(state.queue ?? {}).map((q) => q.project), [losers[0].project]);
			const released = children.map((c) => message(c, "released"));
			children.forEach((c) => c.send("release"));
			await Promise.all(released);
			assert.equal(Object.keys(store(path).read().leases).length, 0);
		}
	} finally {
		await Promise.all(children.map((child) => new Promise<void>((resolve) => {
			if (child.exitCode !== null) return resolve();
			child.once("exit", () => resolve());
			child.kill();
		})));
	}
}));
