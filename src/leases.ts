/**
 * Who uses which account right now, across every Pi process on the machine (shared state file).
 *
 * A lease is held per session id: the main session of each Pi window holds the account of its
 * current model; an agent holds the account it was given for the length of its run. This is
 * an occupancy proxy, not an HTTP-in-flight count. New/resumed agent runs prefer least occupancy.
 *
 * A lease goes away when it is released, when its process is gone, or when its heartbeat is older
 * than LEASE_STALE_MS (a crashed or killed Pi).
 *
 * `last` remembers, per owner (e.g. an agent), the account it used last, so its next run can stay
 * on occupancy ties (cache affinity only). `forget` drops that memory for the owners
 * on given accounts (/pool reset), so ties on their next run use pool priority again.
 *
 * The same locked file also holds the projects waiting for an account (`queue`, see allocate.ts)
 * and a per-pool reset generation (`resets`, bumped by /pool reset so every Pi window can follow
 * once). Old package versions keep only `leases` and `last` when they write the file.
 */

import { randomUUID } from "node:crypto";
import { allocate, QUEUE_GRACE_MS, type QueueEntry, queueKey, type UsageBlock, type Wait, waitError } from "./allocate.ts";
import { type AccountState, type ChoiceReason } from "./pick.ts";
import type { PoolMember } from "./pools.ts";

export const LEASE_STALE_MS = 3 * 60_000;
export const HEARTBEAT_MS = 60_000;
const LAST_TTL_MS = 30 * 24 * 60 * 60_000;

export interface Lease {
	account: string;
	kind: "main" | "agent";
	/** "main session", "agent scout" … */
	label: string;
	pid: number;
	/** Unique reservation generation; guards late heartbeat/release after a takeover. */
	token?: string;
	heartbeat: number;
	/** Set by /pool reset while the agent runs: when its run ends, its account is not remembered. */
	forget?: boolean;
	/** Normalized project directory of an agent run (project limits count these). */
	project?: string;
}

export interface LeaseState {
	leases: Record<string, Lease>;
	last: Record<string, { account: string; at: number }>;
	/** Projects waiting for an account, by queueKey(pool, project). */
	queue?: Record<string, QueueEntry>;
	/** /pool reset generation per pool. */
	resets?: Record<string, number>;
}

/** What allocation needs besides cooldowns and logins (all optional: no limits, no project). */
export interface AcquirePolicy {
	pool?: string;
	/** Model id of the run (queue fairness: slots are kept only for waiters of the same model). */
	model?: string;
	project?: string;
	maxProjects?(account: string): number | undefined;
	usageBlock?(account: string): UsageBlock | undefined;
}

export type AcquireResult =
	| { account: string; reason: ChoiceReason; wait?: undefined; error?: undefined }
	/** Refused: the run must not start. `error` has the stable "no account available yet" form. */
	| { account?: undefined; wait: Wait; error: string }
	| undefined;

export interface LeaseStore {
	readIfChanged(): LeaseState | undefined;
	/** Must serialize all writers and mutate a fresh snapshot (JsonFileStore: locked: true). */
	update(mutate: (state: LeaseState) => void): LeaseState;
}

export function emptyLeases(): LeaseState {
	return { leases: {}, last: {} };
}

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parse the lease file (JsonFileStore `parse`); undefined when it does not look right. */
export function parseLeaseState(raw: Record<string, unknown>): LeaseState | undefined {
	if (!isRecord(raw.leases) || !isRecord(raw.last)) return undefined;
	return {
		leases: raw.leases as LeaseState["leases"],
		last: raw.last as LeaseState["last"],
		...(isRecord(raw.queue) ? { queue: raw.queue as Record<string, QueueEntry> } : {}),
		...(isRecord(raw.resets) ? { resets: raw.resets as Record<string, number> } : {}),
	};
}

/** Whether a process exists (signal 0 checks without signalling). */
export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export interface LeaseHolder {
	key: string;
	lease: Lease;
}

export class LeaseBook {
	#state: LeaseState = emptyLeases();
	#store: LeaseStore | undefined;
	#now: () => number;
	#alive: (pid: number) => boolean;
	#owned = new Map<string, { pid: number; token: string }>();
	/** Finished runs awaiting a disk release, never eligible for heartbeat or duplicate acquire. */
	#pendingReleases = new Map<string, { pid: number; token: string; owner?: string }>();

	constructor(options: { store?: LeaseStore; now?: () => number; isAlive?: (pid: number) => boolean } = {}) {
		this.#store = options.store;
		this.#now = options.now ?? Date.now;
		this.#alive = options.isAlive ?? processAlive;
		this.#sync();
	}

	#sync(): void {
		const latest = this.#store?.readIfChanged();
		if (latest) this.#state = latest;
	}

	#stale(lease: Lease, now: number): boolean {
		return now - lease.heartbeat > LEASE_STALE_MS || !this.#alive(lease.pid);
	}

	#mutate(mutate: (state: LeaseState) => void): void {
		const now = this.#now();
		const apply = (state: LeaseState) => {
			mutate(state);
			for (const [key, lease] of Object.entries(state.leases)) if (this.#stale(lease, now)) delete state.leases[key];
			for (const [owner, last] of Object.entries(state.last)) if (now - last.at > LAST_TTL_MS) delete state.last[owner];
			for (const [key, entry] of Object.entries(state.queue ?? {})) if (this.#queueStale(entry, now)) delete state.queue![key];
			if (state.queue && Object.keys(state.queue).length === 0) delete state.queue;
		};
		if (this.#store) this.#state = this.#store.update(apply);
		else apply(this.#state);
	}

	#queueStale(entry: QueueEntry, now: number): boolean {
		return !isRecord(entry) || typeof entry.expires !== "number" || now > entry.expires || !this.#alive(entry.pid);
	}

	#owns(key: string, lease: Lease): boolean {
		const owned = this.#owned.get(key);
		return !!owned && owned.pid === lease.pid && owned.token === lease.token;
	}

	/**
	 * Choose and reserve atomically from the store's fresh, locked snapshot (see allocate.ts). When
	 * nothing can take the run, nothing is reserved: the project keeps (or gets) its place in the
	 * pool's waiting queue and the result says when to ask again.
	 */
	acquire(key: string, owner: string, members: readonly PoolMember[], state: Omit<AccountState, "users">,
		label: string, pid = process.pid, policy: AcquirePolicy = {}): AcquireResult {
		this.retryReleases([key]); // Fail closed until the old run's release has been reconciled.
		let result: AcquireResult;
		let owned: { pid: number; token: string } | undefined;
		const pool = policy.pool ?? "pool";
		const project = policy.project;
		this.#mutate((snapshot) => {
			const now = this.#now();
			const current = snapshot.leases[key];
			if (current && !this.#stale(current, now)) {
				if (!this.#owns(key, current) || current.pid !== pid) throw new Error(`Session ${key} already leased by another owner`);
				result = { account: current.account, reason: "previous" };
				return; // Duplicate acquire must not move an active run, even if others are free.
			}
			const last = snapshot.last[owner];
			const occupants = Object.entries(snapshot.leases)
				.filter(([k, lease]) => k !== key && !this.#stale(lease, now))
				.map(([, lease]) => lease);
			const queue = Object.values(snapshot.queue ?? {}).filter((q) => !this.#queueStale(q, now));
			const allocation = allocate({
				pool,
				...(policy.model !== undefined ? { model: policy.model } : {}),
				...(project !== undefined ? { project } : {}),
				members,
				...(last && now - last.at <= LAST_TTL_MS ? { previous: last.account } : {}),
				occupants,
				queue,
				usable: (a) => state.usable(a),
				coolingUntil: (a) => state.coolingUntil(a),
				maxProjects: (a) => policy.maxProjects?.(a),
				usageBlock: (a) => policy.usageBlock?.(a),
				now,
			});
			if (!allocation) {
				result = undefined;
				return;
			}
			const qk = project !== undefined ? queueKey(pool, project) : undefined;
			if (!allocation.ok) {
				result = { wait: allocation.wait, error: waitError(pool, allocation.reason, allocation.wait) };
				if (qk) {
					const before = snapshot.queue?.[qk];
					const keep = before !== undefined && !this.#queueStale(before, now);
					snapshot.queue ??= {};
					snapshot.queue[qk] = {
						pool,
						project: project!,
						enqueuedAt: keep ? before.enqueuedAt : now,
						pid,
						heartbeat: now,
						expires: now + allocation.wait.retryAfterSec * 1000 + QUEUE_GRACE_MS,
						kind: allocation.wait.kind,
						...(policy.model !== undefined ? { model: policy.model } : {}),
						accounts: allocation.accounts,
					};
				}
				return;
			}
			if (qk && snapshot.queue) delete snapshot.queue[qk];
			result = { account: allocation.account, reason: allocation.reason };
			owned = { pid, token: randomUUID() };
			snapshot.leases[key] = {
				...owned,
				account: allocation.account,
				kind: "agent",
				label,
				heartbeat: now,
				...(project !== undefined ? { project } : {}),
			};
		});
		if (owned) this.#owned.set(key, owned);
		return result;
	}

	/** Live waiting projects (every pool), oldest first. */
	waiting(): QueueEntry[] {
		this.#sync();
		const now = this.#now();
		return Object.values(this.#state.queue ?? {})
			.filter((q) => !this.#queueStale(q, now))
			.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
	}

	/** /pool reset generation of every pool (0 = never reset). */
	resets(): Record<string, number> {
		this.#sync();
		return { ...(this.#state.resets ?? {}) };
	}

	/** Bump the reset generation of `pool` (shared by every Pi window); returns the new one. */
	bumpReset(pool: string): number {
		let generation = 0;
		this.#mutate((state) => {
			state.resets ??= {};
			generation = (state.resets[pool] ?? 0) + 1;
			state.resets[pool] = generation;
		});
		return generation;
	}

	/** Hold (or move) the lease of `key`. Skips the write when nothing changed. */
	hold(key: string, lease: Omit<Lease, "heartbeat">): void {
		this.retryReleases([key]);
		this.#sync();
		const current = this.#state.leases[key];
		if (current && this.#owns(key, current) && current.account === lease.account && current.kind === lease.kind && current.label === lease.label && current.pid === lease.pid && (lease.project === undefined || current.project === lease.project)) {
			if (this.#now() - current.heartbeat < HEARTBEAT_MS) return;
		}
		let owned: { pid: number; token: string } | undefined;
		this.#mutate((state) => {
			// A pending "forget" stays while the lease keeps its account.
			const before = state.leases[key];
			// A MAIN-session lease of another live window is the same session file opened in two Pi
			// windows (same session id). Decision: the window that selects a model now takes it over
			// (new generation; the other window's heartbeat/release then no longer touch it). It is one
			// occupant either way, and a main lease never blocks or reserves anything. Agent leases of
			// another live owner are still never taken over.
			const mainTakeover = before?.kind === "main" && lease.kind === "main";
			if (before && !this.#owns(key, before) && !this.#stale(before, this.#now()) && !mainTakeover) throw new Error(`Session ${key} already leased by another owner`);
			owned = { pid: lease.pid, token: before && this.#owns(key, before) ? before.token! : randomUUID() };
			// An agent that fails over keeps its project (counted on the new account from now on).
			const project = lease.project ?? (before && this.#owns(key, before) && before.kind === lease.kind ? before.project : undefined);
			state.leases[key] = {
				...lease,
				...owned,
				heartbeat: this.#now(),
				...(before?.forget && before.account === lease.account ? { forget: true } : {}),
				...(project !== undefined ? { project } : {}),
			};
		});
		if (owned) this.#owned.set(key, owned);
	}

	/** End locally immediately; if the disk write fails, retry only this reservation generation. */
	release(key: string, owner?: string): void {
		const owned = this.#owned.get(key);
		if (owned) this.#pendingReleases.set(key, { ...owned, owner });
		this.#owned.delete(key); // Even a lock timeout must not keep a finished run active.
		this.retryReleases([key]);
	}

	/** Reconcile finished runs, without deleting/relabeling a replacement owner's reservation. */
	retryReleases(keys: readonly string[] = [...this.#pendingReleases.keys()]): void {
		const pending = keys.flatMap((key) => {
			const release = this.#pendingReleases.get(key);
			return release ? [{ key, ...release }] : [];
		});
		if (pending.length === 0) return;
		this.#mutate((state) => {
			for (const { key, pid, token, owner } of pending) {
				const lease = state.leases[key];
				if (!lease || lease.pid !== pid || lease.token !== token) continue;
				if (owner) {
					if (lease.forget) delete state.last[owner];
					else state.last[owner] = { account: lease.account, at: this.#now() };
				}
				delete state.leases[key];
			}
		});
		// Only acknowledge after a successful locked write. Failures retain the original owner.
		for (const { key } of pending) this.#pendingReleases.delete(key);
	}

	/** Refresh the heartbeat of these leases (the ones this process holds). */
	touch(keys: readonly string[]): void {
		this.retryReleases(); // Also retry when no active runs remain; never renew pending releases.
		if (keys.length === 0) return;
		this.#mutate((state) => {
			for (const key of keys) {
				const lease = state.leases[key];
				if (lease && this.#owns(key, lease)) lease.heartbeat = this.#now();
			}
		});
	}

	get(key: string): Lease | undefined {
		this.#sync();
		const lease = this.#state.leases[key];
		return lease && !this.#stale(lease, this.#now()) ? lease : undefined;
	}

	/** Live leases. */
	holders(): LeaseHolder[] {
		this.#sync();
		const now = this.#now();
		return Object.entries(this.#state.leases)
			.filter(([, lease]) => !this.#stale(lease, now))
			.map(([key, lease]) => ({ key, lease }));
	}

	/** How many live leases use `account`, not counting `exceptKey`. */
	users(account: string, exceptKey?: string): number {
		return this.holders().filter((h) => h.lease.account === account && h.key !== exceptKey).length;
	}

	/**
	 * Make everything that last used one of `accounts` break occupancy ties by priority: the remembered
	 * account of such owners is dropped, and agents running on one of them right now are marked, so
	 * that account is not remembered when their run ends. Returns the owners and the running agents.
	 */
	forget(accounts: readonly string[]): { owners: string[]; running: LeaseHolder[] } {
		const set = new Set(accounts);
		const owners: string[] = [];
		const running: LeaseHolder[] = [];
		const now = this.#now();
		this.#mutate((state) => {
			owners.length = 0;
			running.length = 0;
			for (const [owner, last] of Object.entries(state.last)) {
				if (!set.has(last.account)) continue;
				delete state.last[owner];
				owners.push(owner);
			}
			for (const [key, lease] of Object.entries(state.leases)) {
				if (lease.kind !== "agent" || !set.has(lease.account) || this.#stale(lease, now)) continue;
				lease.forget = true;
				running.push({ key, lease: { ...lease } });
			}
		});
		return { owners, running };
	}

	/** The account `owner` used last, if remembered. */
	last(owner: string): string | undefined {
		this.#sync();
		return this.#state.last[owner]?.account;
	}
}
