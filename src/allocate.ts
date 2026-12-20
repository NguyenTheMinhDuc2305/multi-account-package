/**
 * Account allocation for a new or resumed agent run (`multiple-account:acquire`). Pure: leases,
 * the waiting queue, cooldowns, limits and cached usage come in as data/callbacks; leases.ts calls
 * it inside the lease lock with a fresh snapshot and applies the result (reserve or enqueue).
 *
 * Rules, applied only here (never per request; a running agent keeps its account, and failover
 * during a run is unchanged):
 *
 *   project      normalized absolute project directory of the run (case-insensitive on Windows).
 *                Several agents of one project on one account count as ONE project there. Only
 *                live AGENT leases count (idle main sessions do not).
 *   maxProjects  per account: a project not yet on the account needs a free slot.
 *   threshold    per OAuth account and window kind (session = 5h, weekly = 7d incl. model weeklies;
 *                each inherits the account's general value, default 85%): when cached usage of any applicable window is at
 *                or over it, the account takes no NEW project (one already there may stay).
 *                Unknown/stale usage and API keys never block.
 *   cooling      cooling accounts are not chosen at acquire; if nothing else can take the project,
 *                the run is refused (not started) instead of starting a doomed run.
 *   queue        when nothing can take the project, it waits in a FIFO per pool; a newer project may
 *                take a new slot only while there are enough free slots for every older waiter.
 *                A project's own existing slots are never blocked by the queue.
 *
 * Selection among eligible accounts: (with project limits in the pool) an account the project
 * already occupies, then the account with the fewest agent runs, then the least occupied account (all live
 * leases incl. chat windows, global across pools), ties
 * keep the previous account, then the pool's failover/priority order. Without project limits this
 * is exactly the occupancy/affinity choice of chooseAccount.
 */
import { posix, win32 } from "node:path";
import { type ChoiceReason, failoverOrder } from "./pick.ts";
import type { PoolMember } from "./pools.ts";

import type { WindowKind } from "./thresholds.ts";
export { DEFAULT_USAGE_THRESHOLD } from "./thresholds.ts";
/** Suggested wait before asking again while projects queue for a slot. */
export const QUEUE_RETRY_SEC = 30;
/** Bounds of the suggested wait while every account cools down. */
export const MIN_RETRY_SEC = 5;
export const MAX_RETRY_SEC = 15 * 60;
/** A waiting project that has not asked again this long after its suggested retry is dropped. */
export const QUEUE_GRACE_MS = 2 * 60_000;

/** Normalized project key: absolute, no trailing separator, case-insensitive on Windows. */
export function normalizeProject(dir: string | undefined, platform: NodeJS.Platform = process.platform, cwd = process.cwd()): string {
	const raw = typeof dir === "string" && dir.trim() ? dir.trim() : cwd;
	let path = platform === "win32" ? win32.resolve(cwd, raw) : posix.resolve(cwd, raw);
	while (path.length > 1 && /[\\/]$/.test(path) && !/^[a-zA-Z]:\\$/.test(path)) path = path.slice(0, -1);
	return platform === "win32" ? path.toLowerCase() : path;
}

export interface QueueEntry {
	pool: string;
	project: string;
	enqueuedAt: number;
	pid: number;
	/** Last time the project asked (acquire refused it). */
	heartbeat: number;
	/** Dropped after this time unless it asks again. */
	expires: number;
	/** Why it waits: only "limit"/"queue" waiters hold free slots; "cooling" ones do not. (Older entries: unknown.) */
	kind?: WaitKind;
	/** Model it waits for: slots are kept only for waiters of the same model. */
	model?: string;
	/** Accounts it could use once a slot frees (not cooling for its model). */
	accounts?: string[];
}

export const queueKey = (pool: string, project: string) => `${pool}\0${project}`;

/** A live lease, as allocation sees it. */
export interface Occupant {
	account: string;
	kind: "main" | "agent";
	project?: string;
}

export interface UsageBlock {
	/** "weekly 7d 72%", "session 5h 91%", "weekly 7d Opus 99%" */
	label: string;
	percent: number;
	/** The threshold of that window's kind. */
	threshold: number;
	kind?: WindowKind;
}

export interface AllocationInput {
	pool: string;
	/** Model of the run (cooldowns and usage are per model); waiters of other models hold no slots. */
	model?: string;
	/** Undefined: no project accounting (and no queue) for this run. */
	project?: string;
	members: readonly PoolMember[];
	/** Previous account of this owner (affinity), if remembered. */
	previous?: string;
	/** Live leases of everyone else (this run's own key excluded). */
	occupants: readonly Occupant[];
	/** Live waiting entries of every pool. */
	queue: readonly QueueEntry[];
	usable(account: string): boolean;
	coolingUntil(account: string): number | undefined;
	maxProjects(account: string): number | undefined;
	/** Set when cached usage says this account takes no new project. */
	usageBlock(account: string): UsageBlock | undefined;
	now: number;
}

export type WaitKind = "cooling" | "limit" | "queue";

export interface Wait {
	kind: WaitKind;
	retryAfterSec: number;
	position?: number;
}

export type Allocation =
	| { ok: true; account: string; reason: ChoiceReason }
	| { ok: false; wait: Wait; reason: string; firstCoolingEnd?: number; /** For the queue entry: accounts not cooling for this model. */ accounts: string[] }
	/** No logged-in member at all. */
	| undefined;

/** "14:05" (local time); with the date when it is not today. */
export function clock(ms: number, now: number): string {
	const d = new Date(ms);
	const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	return new Date(now).toDateString() === d.toDateString() ? hm : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
}

/** The stable error text of a refused acquire (custom-competition-package parses it). */
export function waitError(pool: string, reason: string, wait: Wait): string {
	return `no account available yet in pool "${pool}" (${reason}); not started, retry in ${wait.retryAfterSec}s`;
}

export function allocate(input: AllocationInput): Allocation {
	const { project, now } = input;
	const candidates = input.members.filter((m) => input.usable(m.account));
	if (candidates.length === 0) return undefined;
	const accounts = candidates.map((m) => m.account);

	const projectsOn = (account: string) =>
		new Set(input.occupants.filter((o) => o.kind === "agent" && o.account === account && o.project).map((o) => o.project!));
	const users = (account: string) => input.occupants.filter((o) => o.account === account).length;
	/** Agent runs on the account: an account another agent is busy on is avoided before one only a chat window holds. */
	const agents = (account: string) => input.occupants.filter((o) => o.account === account && o.kind === "agent").length;
	const has = (account: string) => project !== undefined && projectsOn(account).has(project);
	const limited = accounts.some((a) => input.maxProjects(a) !== undefined);

	const cooling = new Map<string, number>();
	const limitBlocked: string[] = [];
	const usageBlocked: { account: string; block: UsageBlock }[] = [];
	const eligible: string[] = [];
	for (const account of accounts) {
		const until = input.coolingUntil(account);
		if (until !== undefined) {
			cooling.set(account, until);
			continue;
		}
		// A project already on the account may keep using it; a new one needs a slot and headroom.
		// (Without a project, limits cannot be counted; usage still guards the new run.)
		if (!has(account)) {
			const max = input.maxProjects(account);
			if (project !== undefined && max !== undefined && projectsOn(account).size >= max) {
				limitBlocked.push(account);
				continue;
			}
			const block = input.usageBlock(account);
			if (block) {
				usageBlocked.push({ account, block });
				continue;
			}
		}
		eligible.push(account);
	}

	// Ties: the previous account first, then the existing failover order from it.
	const hasPrevious = input.previous !== undefined && accounts.includes(input.previous);
	const start = hasPrevious ? input.previous! : accounts[0]!;
	const order = failoverOrder(candidates, start, { usable: () => true, coolingUntil: () => undefined, users });
	const pick = (among: readonly string[]): { ok: true; account: string; reason: ChoiceReason } => {
		const account = order.filter((a) => among.includes(a)).sort((a, b) => agents(a) - agents(b) || users(a) - users(b))[0]!;
		return { ok: true, account, reason: account === input.previous ? "previous" : hasPrevious ? "next" : "priority" };
	};

	// 1. With project limits: an account this project already occupies costs no new slot.
	const joinable = eligible.filter(has);
	if (limited && joinable.length > 0) return pick(joinable);

	// 2. A new slot, unless older waiting projects need every free one.
	const waiting = input.queue
		.filter((q) => q.pool === input.pool)
		.sort((a, b) => a.enqueuedAt - b.enqueuedAt || (a.project < b.project ? -1 : 1));
	const mine = project === undefined ? undefined : waiting.find((q) => q.project === project);
	const older = waiting.filter((q) => q.project !== project && (!mine || q.enqueuedAt < mine.enqueuedAt || (q.enqueuedAt === mine.enqueuedAt && q.project < mine.project)));
	const slotAccounts = eligible.filter((a) => !has(a));
	const freeSlots = slotAccounts.reduce((sum, a) => {
		const max = input.maxProjects(a);
		return sum + (max === undefined ? Infinity : Math.max(0, max - projectsOn(a).size));
	}, 0);
	// Free slots are kept only for older waiters that wait for a slot (not for a cooldown to end),
	// for the same model, and that could use one of these accounts. Positions still count everyone.
	const holding = older.filter(
		(q) =>
			q.kind !== "cooling" &&
			(q.model === undefined || input.model === undefined || q.model === input.model) &&
			(!Array.isArray(q.accounts) || q.accounts.some((a) => slotAccounts.includes(a))),
	);
	if (eligible.length > 0) {
		if (project === undefined || holding.length < freeSlots) return pick(eligible);
		// Without limits: an account the project is already on is never blocked by the queue.
		if (joinable.length > 0) return pick(joinable);
	}

	// 3. Refused: say why and when to ask again.
	const position = older.length + 1;
	const firstCoolingEnd = cooling.size > 0 ? Math.min(...cooling.values()) : undefined;
	const untilFirstCooling = firstCoolingEnd === undefined ? undefined : Math.ceil((firstCoolingEnd - now) / 1000);
	const clamp = (sec: number) => Math.min(MAX_RETRY_SEC, Math.max(MIN_RETRY_SEC, sec));
	const reasons: string[] = [];
	let kind: WaitKind;
	if (eligible.length > 0) {
		kind = "queue";
		reasons.push(`free slots kept for ${holding.length} older waiting project${holding.length === 1 ? "" : "s"}`);
	} else {
		kind = limitBlocked.length + usageBlocked.length > 0 ? "limit" : "cooling";
		if (limitBlocked.length > 0) reasons.push("project limit reached");
		if (usageBlocked.length > 0) {
			const b = usageBlocked[0]!.block;
			reasons.push(`usage ${b.label} \u2265 ${b.threshold}%`);
		}
		if (firstCoolingEnd !== undefined) reasons.push(`${kind === "cooling" ? "all accounts " : ""}cooling until ${clock(firstCoolingEnd, now)}`);
	}
	const retryAfterSec =
		kind === "cooling" ? clamp(untilFirstCooling ?? QUEUE_RETRY_SEC) : clamp(Math.min(QUEUE_RETRY_SEC, untilFirstCooling ?? QUEUE_RETRY_SEC));
	const showPosition = project !== undefined && (kind !== "cooling" || position > 1);
	const reason = `${reasons.join(", ")}${showPosition ? `; queue position ${position}` : ""}`;
	return {
		ok: false,
		wait: { kind, retryAfterSec, ...(project !== undefined ? { position } : {}) },
		reason,
		...(firstCoolingEnd !== undefined ? { firstCoolingEnd } : {}),
		accounts: accounts.filter((a) => !cooling.has(a)),
	};
}
