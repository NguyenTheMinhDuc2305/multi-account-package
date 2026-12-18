/**
 * Shared cache of plan usage (`multiple-account-usage.json`), so acquire can apply the usage
 * threshold without a network request. Every write is locked (read/modify/replace, like leases).
 *
 *   - Refreshed in the background, never while acquire waits: an entry younger than
 *     USAGE_FRESH_MS is not fetched again; one refresher at a time across processes (a claim in
 *     the file, with a deadline and the claimer's PID).
 *   - An entry older than USAGE_STALE_MS counts as unknown, and unknown never blocks.
 *   - Only usage windows and timestamps are stored; never tokens.
 *
 * Also: the exact end of a cooldown from a full window (`fullWindowReset`).
 */
import { randomUUID } from "node:crypto";
import { processAlive } from "./leases.ts";
import type { UsageBlock } from "./allocate.ts";
import { asNote, effectiveThreshold, shortWindowLabel, type ThresholdNote, type ThresholdValue, windowKind } from "./thresholds.ts";
import type { UsageReport, UsageWindow } from "./usage.ts";

export const USAGE_FRESH_MS = 5 * 60_000;
export const USAGE_STALE_MS = 15 * 60_000;
const CLAIM_MS = 60_000;

export interface CachedUsage {
	/** When it was fetched (epoch ms). */
	at: number;
	status: "ok" | "api_key" | "error";
	windows?: UsageWindow[];
	error?: string;
}

export interface UsageCacheState {
	accounts: Record<string, CachedUsage>;
	/** The process refreshing right now. */
	refresh?: { pid: number; token: string; until: number };
}

export interface UsageCacheStore {
	readIfChanged(): UsageCacheState | undefined;
	update(mutate: (state: UsageCacheState) => void): UsageCacheState;
}

export function emptyUsageCache(): UsageCacheState {
	return { accounts: {} };
}

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseUsageCache(raw: Record<string, unknown>): UsageCacheState | undefined {
	if (!isRecord(raw.accounts)) return undefined;
	return { accounts: raw.accounts as UsageCacheState["accounts"], ...(isRecord(raw.refresh) ? { refresh: raw.refresh as UsageCacheState["refresh"] } : {}) };
}

/** Only what may be stored: windows, status, a short error text (never the token). */
export function cachedOf(report: UsageReport, at: number): CachedUsage {
	if (report.status === "ok") return { at, status: "ok", windows: report.windows.map((w) => ({ label: w.label, usedPercent: w.usedPercent, ...(w.resetAt !== undefined ? { resetAt: w.resetAt } : {}) })) };
	if (report.status === "api_key") return { at, status: "api_key" };
	return { at, status: "error", error: report.error.slice(0, 200) };
}

/** A window that only counts for some models ("7d Opus" → opus models). Others count for every model. */
export function windowApplies(window: UsageWindow, modelId: string | undefined): boolean {
	const family = /\b(opus|sonnet|haiku)\b/i.exec(window.label)?.[1]?.toLowerCase();
	return !family || (modelId !== undefined && modelId.toLowerCase().includes(family));
}

/**
 * Does cached usage keep this account from taking a NEW project? Each applicable window is compared
 * with the threshold of its kind (session / weekly; unknown kinds use the general value). Undefined
 * (= no) for API keys, unknown/stale/failed usage, thresholds turned off, and windows whose reset
 * has passed. `thresholds` is the account note, or (older callers) a bare general value.
 */
export function usageBlock(
	entry: CachedUsage | undefined,
	modelId: string | undefined,
	thresholds: ThresholdNote | ThresholdValue | undefined,
	now: number,
): UsageBlock | undefined {
	if (!entry || entry.status !== "ok" || now - entry.at > USAGE_STALE_MS) return undefined;
	const note = asNote(thresholds);
	const over = (entry.windows ?? [])
		.filter((w) => windowApplies(w, modelId) && (w.resetAt === undefined || w.resetAt > now))
		.map((w) => ({ w, kind: windowKind(w.label), limit: effectiveThreshold(note, windowKind(w.label)).value }))
		.filter((x): x is typeof x & { limit: number } => x.limit !== "off" && x.w.usedPercent >= x.limit)
		.sort((a, b) => b.w.usedPercent - a.w.usedPercent)[0];
	if (!over) return undefined;
	const pct = `${Math.round(over.w.usedPercent)}%`;
	const label = over.kind === "other" ? `${over.w.label} ${pct}` : `${over.kind} ${shortWindowLabel(over.w.label)} ${pct}`;
	return { label, percent: over.w.usedPercent, threshold: over.limit, kind: over.kind };
}

/**
 * When a window that applies to the model is full (≥ 100%), the account cannot serve it before
 * that window resets: the latest reset among full windows (a full weekly beats a full 5h).
 */
export function fullWindowReset(windows: readonly UsageWindow[], modelId: string | undefined, now: number): { until: number; label: string } | undefined {
	const full = windows
		.filter((w) => windowApplies(w, modelId) && w.usedPercent >= 100 && w.resetAt !== undefined && w.resetAt > now)
		.sort((a, b) => b.resetAt! - a.resetAt!)[0];
	return full ? { until: full.resetAt!, label: full.label } : undefined;
}

export class UsageCache {
	#store: UsageCacheStore | undefined;
	#state: UsageCacheState = emptyUsageCache();
	#now: () => number;
	#alive: (pid: number) => boolean;
	#pid: number;
	#running: Promise<void> | undefined;

	constructor(options: { store?: UsageCacheStore; now?: () => number; isAlive?: (pid: number) => boolean; pid?: number } = {}) {
		this.#store = options.store;
		this.#now = options.now ?? Date.now;
		this.#alive = options.isAlive ?? processAlive;
		this.#pid = options.pid ?? process.pid;
		this.#sync();
	}

	#sync(): void {
		try {
			const latest = this.#store?.readIfChanged();
			if (latest) this.#state = latest;
		} catch {
			// advisory read: keep what we had
		}
	}

	#mutate(mutate: (state: UsageCacheState) => void): void {
		if (this.#store) this.#state = this.#store.update(mutate);
		else mutate(this.#state);
	}

	get(account: string): CachedUsage | undefined {
		this.#sync();
		return this.#state.accounts[account];
	}

	/** Store a report fetched elsewhere (e.g. /usage, or the exact-cooldown check). */
	put(account: string, report: UsageReport): void {
		const entry = cachedOf(report, this.#now());
		this.#mutate((state) => {
			state.accounts[account] = entry;
		});
	}

	/**
	 * Refresh in the background: the accounts whose entry is older than USAGE_FRESH_MS, unless
	 * another process (or this one) is already refreshing. Never throws.
	 */
	refresh(accounts: readonly string[], fetchOne: (account: string) => Promise<UsageReport>): Promise<void> {
		if (this.#running) return this.#running;
		this.#running = this.#refresh(accounts, fetchOne)
			.catch(() => undefined)
			.finally(() => {
				this.#running = undefined;
			});
		return this.#running;
	}

	async #refresh(accounts: readonly string[], fetchOne: (account: string) => Promise<UsageReport>): Promise<void> {
		this.#sync();
		const now = this.#now();
		const due = accounts.filter((a) => {
			const entry = this.#state.accounts[a];
			return !entry || now - entry.at >= USAGE_FRESH_MS;
		});
		if (due.length === 0) return;
		const token = randomUUID();
		let claimed: string[] = [];
		this.#mutate((state) => {
			claimed = [];
			const claim = state.refresh;
			if (claim && claim.token !== token && claim.until > now && this.#alive(claim.pid)) return; // someone else refreshes
			claimed = due.filter((a) => {
				const entry = state.accounts[a];
				return !entry || now - entry.at >= USAGE_FRESH_MS;
			});
			if (claimed.length > 0) state.refresh = { pid: this.#pid, token, until: now + CLAIM_MS };
		});
		if (claimed.length === 0) return;
		const results = await Promise.all(
			claimed.map(async (account) => {
				try {
					return [account, await fetchOne(account)] as const;
				} catch (error) {
					return [account, { status: "error", error: error instanceof Error ? error.message : String(error), relogin: false } as UsageReport] as const;
				}
			}),
		);
		const at = this.#now();
		this.#mutate((state) => {
			for (const [account, report] of results) state.accounts[account] = cachedOf(report, at);
			if (state.refresh?.token === token) delete state.refresh;
		});
	}
}
