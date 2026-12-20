import assert from "node:assert/strict";
import { test } from "node:test";
import { allocate, type AllocationInput, clock, normalizeProject, type Occupant, type QueueEntry, waitError } from "../src/allocate.ts";
import { chooseAccount } from "../src/pick.ts";

const POOL = ["a1", "a2", "a3"].map((account, i) => ({ account, priority: i + 1 }));
const NOW = Date.parse("2026-12-08T10:00:00");

function input(over: Partial<AllocationInput> & { cooling?: Record<string, number>; max?: Record<string, number>; blocked?: string[] } = {}): AllocationInput {
	const { cooling = {}, max = {}, blocked = [], ...rest } = over;
	return {
		pool: "anthropic",
		project: "p1",
		members: POOL,
		occupants: [],
		queue: [],
		usable: () => true,
		coolingUntil: (a) => cooling[a],
		maxProjects: (a) => max[a],
		usageBlock: (a) => (blocked.includes(a) ? { label: "5h session 91%", percent: 91, threshold: 85 } : undefined),
		now: NOW,
		...rest,
	};
}
const agent = (account: string, project: string): Occupant => ({ account, kind: "agent", project });
const main = (account: string): Occupant => ({ account, kind: "main" });
const waiter = (project: string, enqueuedAt: number, pool = "anthropic"): QueueEntry => ({ pool, project, enqueuedAt, pid: 1, heartbeat: enqueuedAt, expires: NOW + 60_000 });

test("project keys: absolute, no trailing separator, case-insensitive on Windows only", () => {
	assert.equal(normalizeProject("F:/PROJECTS/Custom-PI/", "win32"), "f:\\projects\\custom-pi");
	assert.equal(normalizeProject("f:\\projects\\custom-pi", "win32"), "f:\\projects\\custom-pi");
	assert.equal(normalizeProject("C:\\", "win32"), "c:\\");
	assert.equal(normalizeProject("/home/Me/Proj/", "linux"), "/home/Me/Proj");
	assert.equal(normalizeProject(undefined, "linux", "/work/x"), "/work/x", "falls back to the process cwd");
	assert.equal(normalizeProject(undefined), normalizeProject(process.cwd()));
	assert.equal(normalizeProject("sub", "linux", "/work"), "/work/sub");
});

test("agent runs avoid accounts other agents are on before accounts only a chat window holds (SatanElf: 2 solvers on one account)", () => {
	const POOL5 = ["acc2", "acc4", "acc5", "acc6"].map((account, i) => ({ account, priority: i + 1 }));
	// acc6 busy with an agent; acc4 and acc5 each hold an idle chat window; acc2 already took one solver
	const occupants = [agent("acc6", "satan"), main("acc4"), main("acc5"), agent("acc2", "satan")];
	const got = allocate(input({ members: POOL5, project: "satan", occupants }));
	assert.ok(got?.ok && (got.account === "acc4" || got.account === "acc5"), JSON.stringify(got));
	// all accounts have an agent: then the least occupied overall
	const busy = [agent("acc2", "x"), agent("acc4", "x"), main("acc4"), agent("acc5", "x"), agent("acc6", "x"), main("acc6")];
	assert.deepEqual(allocate(input({ members: POOL5, project: "satan", occupants: busy })), { ok: true, account: "acc2", reason: "priority" });
});

test("no limits configured and something ready: the occupancy/affinity choice of before, except agent runs weigh first", () => {
	const occupancy = [[], [main("a1")], [main("a1"), agent("a2", "p9")], [agent("a1", "p1"), agent("a2", "p1"), agent("a3", "p2")]];
	for (const occupants of occupancy) {
		for (const previous of [undefined, "a1", "a2", "a3"]) {
			for (const cooling of [{}, { a1: NOW + 1000 }, { a2: NOW + 1000, a3: NOW + 5 }] as Record<string, number>[]) {
				const got = allocate(input({ occupants, ...(previous ? { previous } : {}), cooling }));
				// agents weigh first: an agent counts as more than any number of chat windows
				const users = (a: string) => occupants.filter((o) => o.account === a).reduce((n, o) => n + (o.kind === "agent" ? 1000 : 1), 0);
				const before = chooseAccount(POOL, previous, { usable: () => true, users, coolingUntil: (a) => (cooling as Record<string, number>)[a] });
				assert.deepEqual(got, { ok: true, ...before }, JSON.stringify({ occupants, previous, cooling }));
			}
		}
	}
});

test("project limit: a new project needs a free slot; agents of one project on one account count once; idle main sessions do not count", () => {
	const max = { a1: 1, a2: 1, a3: 1 };
	const occupants = [agent("a1", "p2"), agent("a1", "p2"), agent("a2", "p3"), main("a3"), main("a3")];
	assert.deepEqual(allocate(input({ max, occupants })), { ok: true, account: "a3", reason: "priority" }, "main sessions take no slot");
	const full = [...occupants, agent("a3", "p4")];
	const refused = allocate(input({ max, occupants: full }));
	assert.ok(refused && !refused.ok);
	assert.deepEqual(refused.wait, { kind: "limit", retryAfterSec: 30, position: 1 });
	assert.equal(waitError("anthropic", refused.reason, refused.wait), 'no account available yet in pool "anthropic" (project limit reached; queue position 1); not started, retry in 30s');
	// Two projects allowed: the second agent of p2 shares a1 and still counts as one project there.
	assert.deepEqual(allocate(input({ max: { a1: 2 }, occupants: [agent("a1", "p2"), agent("a1", "p2"), agent("a2", "x"), agent("a3", "y")], members: POOL.slice(0, 1) })), {
		ok: true,
		account: "a1",
		reason: "priority",
	});
});

test("with limits, a project goes to an account it already occupies (even a busier one) before taking a new slot", () => {
	const occupants = [agent("a2", "p1"), agent("a2", "p1"), agent("a2", "p1")];
	assert.equal((allocate(input({ max: { a1: 1, a2: 1, a3: 1 }, occupants, previous: "a1" })) as any).account, "a2");
	// Without limits it spreads as before (least occupied first).
	assert.equal((allocate(input({ occupants, previous: "a2" })) as any).account, "a3");
	// The project's own account cooling down: a new slot elsewhere.
	assert.equal((allocate(input({ max: { a1: 1, a2: 1, a3: 1 }, occupants, cooling: { a2: NOW + 1000 } })) as any).account, "a1");
});

test("usage threshold: no NEW project on an account at or over it; a project already there may stay", () => {
	assert.equal((allocate(input({ blocked: ["a1"] })) as any).account, "a2");
	assert.equal((allocate(input({ blocked: ["a1"], occupants: [agent("a1", "p1")], max: { a1: 3 } })) as any).account, "a1");
	const all = allocate(input({ blocked: ["a1", "a2", "a3"] }));
	assert.ok(all && !all.ok);
	assert.equal(all.wait.kind, "limit");
	assert.equal(waitError("anthropic", all.reason, all.wait), 'no account available yet in pool "anthropic" (usage 5h session 91% \u2265 85%; queue position 1); not started, retry in 30s');
});

test("every account cooling at acquire: refused, retry when the first cooldown ends (bounded)", () => {
	const until = NOW + 5 * 60_000;
	const r = allocate(input({ cooling: { a1: until + 60_000, a2: until, a3: until + 1 } }));
	assert.ok(r && !r.ok);
	assert.deepEqual(r.wait, { kind: "cooling", retryAfterSec: 300, position: 1 });
	const text = waitError("anthropic", r.reason, r.wait);
	assert.equal(text, `no account available yet in pool "anthropic" (all accounts cooling until ${clock(until, NOW)}); not started, retry in 300s`);
	assert.match(text, /^no account available yet in pool "anthropic" \(all accounts cooling until \d\d:\d\d\); not started, retry in \d+s$/);
	assert.doesNotMatch(text, /quota exceeded or unavailable on every account/);
	const long = allocate(input({ cooling: { a1: NOW + 7 * 86400_000, a2: NOW + 7 * 86400_000, a3: NOW + 7 * 86400_000 } }));
	assert.equal(long && !long.ok && long.wait.retryAfterSec, 900, "capped at 15 minutes");
	const soon = allocate(input({ cooling: { a1: NOW + 100, a2: NOW + 100, a3: NOW + 100 } }));
	assert.equal(soon && !soon.ok && soon.wait.retryAfterSec, 5, "at least 5 seconds");
	assert.equal(allocate(input({ usable: () => false })), undefined, "no logged-in account is another error");
});

test("limits plus cooling: both reasons, the earlier of 30s and the first cooldown end", () => {
	const r = allocate(input({ max: { a1: 1, a2: 1 }, occupants: [agent("a1", "x"), agent("a2", "y")], cooling: { a3: NOW + 10_000 } }));
	assert.ok(r && !r.ok);
	assert.deepEqual(r.wait, { kind: "limit", retryAfterSec: 10, position: 1 });
	assert.equal(r.reason, `project limit reached, cooling until ${clock(NOW + 10_000, NOW)}; queue position 1`);
});

test("FIFO: a newer project does not take the slot an older waiting project needs; the oldest gets it", () => {
	const max = { a1: 1, a2: 1, a3: 1 };
	const occupants = [agent("a1", "x"), agent("a2", "y")]; // a3 is free: one slot
	const queue = [waiter("p-old", NOW - 20_000), waiter("p-new", NOW - 10_000)];
	const newer = allocate(input({ max, occupants, queue, project: "p-new" }));
	assert.ok(newer && !newer.ok);
	assert.deepEqual(newer.wait, { kind: "queue", retryAfterSec: 30, position: 2 });
	assert.equal(newer.reason, "free slots kept for 1 older waiting project; queue position 2");
	const stranger = allocate(input({ max, occupants, queue, project: "p-unqueued" }));
	assert.ok(stranger && !stranger.ok && stranger.wait.position === 3, "not queued yet: behind every waiter");
	assert.equal((allocate(input({ max, occupants, queue, project: "p-old" })) as any).account, "a3");
	// Two free slots, one older waiter: the newer project may take the other one.
	assert.equal((allocate(input({ max, occupants: [agent("a1", "x")], queue, project: "p-new" })) as any).ok, true);
	// Waiters of another pool do not hold this pool's slots.
	assert.equal((allocate(input({ max, occupants, queue: [waiter("p-old", NOW - 20_000, "fable")], project: "p-new" })) as any).ok, true);
	// A project already holding a slot in the pool is not blocked by the queue.
	assert.equal((allocate(input({ max, occupants: [...occupants, agent("a3", "z"), agent("a2", "p-mine")], queue, project: "p-mine" })) as any).account, "a2");
});

test("without limits the queue never delays a project once an account is ready", () => {
	const queue = [waiter("p-old", NOW - 20_000)];
	assert.equal((allocate(input({ queue, project: "p-new" })) as any).ok, true);
});
