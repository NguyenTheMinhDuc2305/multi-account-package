import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CooldownTracker } from "../src/cooldown.ts";
import { emptyLeases, LEASE_STALE_MS, LeaseBook, type LeaseState } from "../src/leases.ts";
import { cooldownStore, JsonFileStore } from "../src/state-file.ts";

const leaseStore = (path: string) =>
	new JsonFileStore<LeaseState>(path, { version: 1, locked: true, empty: emptyLeases, parse: (raw) => ({ leases: raw.leases as any, last: raw.last as any }) });

function withDir(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "mapkg-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("two processes see each other's leases through the file", () => {
	withDir((dir) => {
		const path = join(dir, "leases.json");
		const a = new LeaseBook({ store: leaseStore(path), isAlive: () => true });
		const b = new LeaseBook({ store: leaseStore(path), isAlive: () => true });
		a.hold("s1", { account: "anthropic", kind: "main", label: "main session", pid: 1 });
		b.hold("s2", { account: "anthropic-account-2", kind: "agent", label: "agent scout", pid: 2 });
		assert.equal(a.users("anthropic-account-2"), 1);
		assert.equal(b.users("anthropic"), 1);
		assert.equal(b.users("anthropic", "s1"), 0, "own lease not counted");
	});
});

test("releasing remembers the owner's last account", () => {
	const book = new LeaseBook({ isAlive: () => true });
	book.hold("s1", { account: "anthropic-account-3", kind: "agent", label: "agent scout", pid: 1 });
	book.release("s1", "scout@project");
	assert.equal(book.users("anthropic-account-3"), 0);
	assert.equal(book.last("scout@project"), "anthropic-account-3");
});

test("forget (/pool reset): owners on the given accounts start by priority again; a running agent's account is not remembered when it ends", () => {
	withDir((dir) => {
		const path = join(dir, "leases.json");
		const a = new LeaseBook({ store: leaseStore(path), isAlive: () => true });
		const b = new LeaseBook({ store: leaseStore(path), isAlive: () => true }); // another Pi window
		// Three agents: two ended on account 4 and 3, one is running on account 4 now (in the other window).
		for (const [key, owner, account] of [["s1", "researcher", "anthropic-account-4"], ["s2", "planner", "anthropic-account-3"]] as const) {
			a.hold(key, { account, kind: "agent", label: `agent ${owner}`, pid: 1 });
			a.release(key, owner);
		}
		b.hold("s3", { account: "anthropic-account-4", kind: "agent", label: "agent solver", pid: 2 });
		b.hold("m1", { account: "anthropic-account-4", kind: "main", label: "main session", pid: 2 });

		const done = a.forget(["anthropic-account-4"]);
		assert.deepEqual(done.owners, ["researcher"]);
		assert.deepEqual(done.running.map((h) => `${h.key}:${h.lease.label}`), ["s3:agent solver"], "main sessions are not agents");
		assert.equal(a.last("researcher"), undefined, "starts by pool priority on its next run");
		assert.equal(a.last("planner"), "anthropic-account-3", "an owner on another account keeps it");

		// The running agent keeps working (heartbeats, same account), then ends: nothing is remembered.
		b.touch(["s3"]);
		b.hold("s3", { account: "anthropic-account-4", kind: "agent", label: "agent solver", pid: 2 });
		b.release("s3", "solver");
		assert.equal(a.last("solver"), undefined);
		// A later run is remembered as usual.
		b.hold("s4", { account: "anthropic-account-3", kind: "agent", label: "agent solver", pid: 2 });
		b.release("s4", "solver");
		assert.equal(a.last("solver"), "anthropic-account-3");
	});
});

test("forget: an agent that moves to another account after the reset is remembered there", () => {
	const book = new LeaseBook({ isAlive: () => true });
	book.hold("s1", { account: "anthropic-account-4", kind: "agent", label: "agent scout", pid: 1 });
	book.forget(["anthropic-account-4"]);
	book.hold("s1", { account: "anthropic", kind: "agent", label: "agent scout", pid: 1 }); // failover during the run
	book.release("s1", "scout");
	assert.equal(book.last("scout"), "anthropic");
});

test("leases of dead processes and stale heartbeats do not count", () => {
	let now = 1_000_000;
	const book = new LeaseBook({ now: () => now, isAlive: (pid) => pid !== 99 });
	book.hold("dead", { account: "a", kind: "main", label: "main session", pid: 99 });
	book.hold("live", { account: "a", kind: "main", label: "main session", pid: 1 });
	assert.equal(book.users("a"), 1);
	now += LEASE_STALE_MS + 1;
	assert.equal(book.users("a"), 0);
	book.touch(["live"]);
	assert.equal(book.users("a"), 1, "a heartbeat keeps it alive");
});

test("cooldowns are shared between trackers through the file and escalate", () => {
	withDir((dir) => {
		const path = join(dir, "cooldowns.json");
		let now = 0;
		const a = new CooldownTracker({ store: cooldownStore(path), now: () => now });
		const b = new CooldownTracker({ store: cooldownStore(path), now: () => now });
		a.mark("anthropic-account-2", "opus", a.nextBackoff("anthropic-account-2", "opus", 1000, 8000), "rate_limit (429)");
		assert.equal(b.get("anthropic-account-2", "opus")?.until, 1000);
		assert.equal(b.nextBackoff("anthropic-account-2", "opus", 1000, 8000), 2000);
		a.mark("anthropic-account-2", "*", 5000, "auth (401)");
		assert.equal(b.get("anthropic-account-2", "sonnet")?.reason, "auth (401)", "account-wide applies to every model");
		b.success("anthropic-account-2", "opus");
		assert.equal(a.get("anthropic-account-2", "opus"), undefined);
		now = 10;
		assert.equal(a.clear(), 0);
	});
});
