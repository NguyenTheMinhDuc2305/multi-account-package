/**
 * Small JSON state files shared by every Pi process on this machine (each open Pi window, `pi -p`
 * runs, and the agents they start):
 *
 *   multiple-account-cooldowns.json   accounts that hit a limit, and until when
 *   multiple-account-leases.json      which session or agent uses which account right now
 *
 * - Reads are cheap: the file is re-parsed only when its mtime/size changed.
 * - Writes are read-modify-write with an atomic replace (temp file + rename), so a reader never
 *   sees a half-written file. Opt-in locked updates serialize leases, including selection.
 *   Unlocked advisory stores (cooldowns) can still lose simultaneous updates.
 * - Advisory reads treat missing/corrupt files as empty. Locked updates only allow missing files;
 *   unreadable/corrupt state fails closed rather than overwriting reservations.
 */
import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { type CooldownState, type CooldownStore, emptyCooldowns } from "./cooldown.ts";

export interface JsonStoreOptions<T> {
	version: number;
	/** Exclusive process-owned lock around the entire read/modify/replace. No time-based stealing. */
	locked?: boolean;
	lockTimeoutMs?: number;
	empty: () => T;
	/** The state inside a parsed file, or undefined when it does not look right. */
	parse: (raw: Record<string, unknown>) => T | undefined;
}

export class JsonFileStore<T> {
	#path: string;
	#seen: string | undefined; // "mtimeMs:size" of the last read/write
	#options: JsonStoreOptions<T>;

	constructor(path: string, options: JsonStoreOptions<T>) {
		this.#path = path;
		this.#options = options;
	}

	get path(): string {
		return this.#path;
	}

	#stamp(): string | undefined {
		try {
			const s = statSync(this.#path);
			return `${s.mtimeMs}:${s.size}`;
		} catch {
			return undefined;
		}
	}

	read(strict = false): T {
		try {
			const raw = JSON.parse(readFileSync(this.#path, "utf8").replace(/^\uFEFF/, ""));
			const state = raw && typeof raw === "object" && raw.version === this.#options.version
				? this.#options.parse(raw) : undefined;
			if (state === undefined) throw new Error(`Invalid state file: ${this.#path}`);
			return state;
		} catch (error) {
			if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return this.#options.empty();
		}
	}

	readIfChanged(): T | undefined {
		const stamp = this.#stamp();
		if (stamp === this.#seen) return undefined;
		this.#seen = stamp;
		return stamp === undefined ? this.#options.empty() : this.read();
	}

	update(mutate: (state: T) => void): T {
		const unlock = this.#options.locked ? lockFile(this.#path, this.#options.lockTimeoutMs ?? 2000) : undefined;
		let state: T;
		try {
			state = this.read(this.#options.locked); // Must be fresh, and inside the lock.
			mutate(state);
			writeFileAtomic(this.#path, `${JSON.stringify({ version: this.#options.version, ...state }, null, 1)}\n`, 0o600);
			this.#seen = this.#stamp();
		} catch (error) {
			// The mutate/write error is the one that matters; a failing unlock must not replace it.
			try {
				unlock?.();
			} catch {
				// already retried inside unlock; the original error is reported
			}
			throw error;
		}
		try {
			unlock?.();
		} catch (error) {
			throw new Error(`${this.#path} was saved, but its lock could not be released: ${(error as Error).message}`);
		}
		return state;
	}
}

/**
 * A directory is an atomic exclusive lock on local filesystems, including Windows. Never steal
 * it by age (a paused process can resume). Crash or incomplete owner metadata requires manual
 * recovery with all users of this store stopped; this also avoids PID-reuse/reaper races.
 */
/** File operations of the lock; tests replace them to inject failures. */
export const lockFs = {
	mkdir: (path: string) => mkdirSync(path),
	writeOwner: (path: string, text: string) => writeFileSync(path, text, { flag: "wx", mode: 0o600 }),
	readOwner: (path: string) => readFileSync(path, "utf8"),
	unlink: (path: string) => unlinkSync(path),
	rmdir: (path: string) => rmdirSync(path),
};

/** Windows briefly refuses to delete a file/folder another process (antivirus, indexer) has open. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);
const LOCK_CLEANUP_ATTEMPTS = 8;

function withRetry(op: () => void, ignoreMissing = false): void {
	for (let attempt = 0; ; attempt++) {
		try {
			op();
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (ignoreMissing && code === "ENOENT") return;
			if (!TRANSIENT.has(code) || attempt >= LOCK_CLEANUP_ATTEMPTS - 1) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
		}
	}
}

function lockFile(path: string, timeoutMs: number): () => void {
	mkdirSync(dirname(path), { recursive: true });
	const lock = `${path}.lock`;
	const ownerPath = `${lock}/owner.json`;
	const owner = JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() });
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			lockFs.mkdir(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (Date.now() >= deadline) throw new Error(`Lease lock busy: ${lock}. Check owner.json; stop all users before removing an orphan lock.`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	try {
		lockFs.writeOwner(ownerPath, owner);
	} catch (error) {
		// We created this directory a moment ago and nobody else can have entered it (mkdir is
		// exclusive): remove it, with a partial owner.json, so the failure leaves no stuck lock.
		try {
			withRetry(() => lockFs.unlink(ownerPath), true);
			withRetry(() => lockFs.rmdir(lock));
		} catch {
			// could not clean up: the lock stays (manual recovery, see README); report the write error
		}
		throw error;
	}
	return () => {
		if (lockFs.readOwner(ownerPath) !== owner) throw new Error(`Lease lock ownership changed: ${lock}`);
		withRetry(() => lockFs.unlink(ownerPath), true);
		withRetry(() => lockFs.rmdir(lock));
	};
}

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

export function cooldownStore(path: string): CooldownStore & { path: string } {
	return new JsonFileStore<CooldownState>(path, {
		version: 1,
		empty: emptyCooldowns,
		parse: (raw) => (isRecord(raw.entries) && isRecord(raw.failures) ? { entries: raw.entries, failures: raw.failures } : undefined),
	});
}

/** Write a whole file so readers never see it half-written (temp file + rename). */
export function writeFileAtomic(path: string, text: string, mode?: number): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
	replaceWithRetry(tmp, path);
}

/** Windows refuses to replace a file another process has open for a moment; retry briefly. */
function replaceWithRetry(from: string, to: string): void {
	for (let attempt = 0; ; attempt++) {
		try {
			renameSync(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt < 10 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
				const until = Date.now() + 15 * (attempt + 1);
				while (Date.now() < until) {
					// short synchronous back-off; writes are rare
				}
				continue;
			}
			try {
				unlinkSync(from);
			} catch {
				// ignore
			}
			throw error;
		}
	}
}
