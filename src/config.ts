/**
 * Optional settings file, `<Pi config dir>/multiple-account.json`:
 *
 *   {
 *     "accounts": {
 *       "anthropic":           { "name": "Personal", "email": "me@example.com" },
 *       "anthropic-account-2": { "name": "Work",     "email": "me@company.com",
 *                                "maxProjects": 2, "usageThreshold": 90 }
 *     },
 *     "families": ["anthropic", "openai-codex"],
 *     "pools": { … }, "tools": { … }, "fallbackCooldownMinutes": 5, "maxCooldownMinutes": 60
 *   }
 *
 * `accounts` gives accounts a name and an email, shown in /login, /switch-account, /usage and /pool
 * (set them with /label-account). `maxProjects` (no limit when absent) and `usageThreshold`
 * (percent, or "off"; 85 when absent) apply when an agent run asks for an account (allocate.ts);
 * set them with `/label-account <account> projects <n|off>` / `threshold <percent|off>`. `families` chooses the providers that get extra accounts
 * (default: anthropic, openai-codex). The pool keys are described in pools.ts; they are kept as
 * written here and validated there. The 0.1 format `"labels": { "<account>": "<text>" }` is still
 * read, as the name. A missing or broken file reads as empty.
 */
import { POOL_KEYS, type PoolsRaw } from "./pools.ts";
import { DEFAULT_FAMILIES } from "./slots.ts";
import { writeFileAtomic } from "./state-file.ts";
import { readFileSync } from "node:fs";

/** What the user wrote down about an account. */
export interface AccountNote {
	name?: string;
	email?: string;
	/** At most this many projects' agent runs at a time on this account. */
	maxProjects?: number;
	/** No new project at or over this cached usage (percent); "off" = never. Default 85. */
	usageThreshold?: number | "off";
}

/** A note worth keeping in the file. */
export const hasNote = (note: AccountNote): boolean =>
	!!(note.name || note.email || note.maxProjects !== undefined || note.usageThreshold !== undefined);

export const validMaxProjects = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 1000;
export const validThreshold = (v: unknown): v is number | "off" => v === "off" || (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 100);

export interface Settings {
	accounts: Record<string, AccountNote>;
	families: string[];
	/** The pool part, as written in the file. */
	pools: PoolsRaw;
}

export function emptySettings(): Settings {
	return { accounts: {}, families: [...DEFAULT_FAMILIES], pools: {} };
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function readSettings(path: string): { settings: Settings; error?: string } {
	let raw: unknown;
	try {
		// Windows PowerShell 5.1 and some editors prepend a UTF-8 BOM.
		raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
	} catch (error) {
		const e = error as NodeJS.ErrnoException;
		if (e.code === "ENOENT") return { settings: emptySettings() };
		return {
			settings: emptySettings(),
			error: e instanceof SyntaxError ? `${path} is not valid JSON: ${e.message}` : `cannot read ${path}: ${e.message}`,
		};
	}
	const settings = emptySettings();
	const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

	// 0.1 format: labels become names
	if (obj.labels && typeof obj.labels === "object" && !Array.isArray(obj.labels)) {
		for (const [id, label] of Object.entries(obj.labels)) {
			const name = text(label);
			if (name) settings.accounts[id] = { name };
		}
	}
	if (obj.accounts && typeof obj.accounts === "object" && !Array.isArray(obj.accounts)) {
		for (const [id, value] of Object.entries(obj.accounts)) {
			if (!value || typeof value !== "object") continue;
			const note = value as Record<string, unknown>;
			const merged: AccountNote = { ...settings.accounts[id] };
			if (text(note.name)) merged.name = text(note.name);
			if (text(note.email)) merged.email = text(note.email);
			if (validMaxProjects(note.maxProjects)) merged.maxProjects = note.maxProjects;
			if (validThreshold(note.usageThreshold)) merged.usageThreshold = note.usageThreshold;
			if (hasNote(merged)) settings.accounts[id] = merged;
		}
	}
	if (Array.isArray(obj.families) && obj.families.every((f) => typeof f === "string" && f.length > 0)) {
		settings.families = [...new Set(obj.families as string[])];
	}
	for (const k of POOL_KEYS) if (obj[k] !== undefined) settings.pools[k] = obj[k];
	return { settings };
}

/** Write the whole file at once so a reader never sees it half-written. */
export function writeSettings(path: string, settings: Settings): void {
	const out: Record<string, unknown> = {};
	const accounts = Object.fromEntries(
		Object.entries(settings.accounts)
			.filter(([, note]) => hasNote(note))
			.map(([id, note]) => [
				id,
				{
					...(note.name ? { name: note.name } : {}),
					...(note.email ? { email: note.email } : {}),
					...(note.maxProjects !== undefined ? { maxProjects: note.maxProjects } : {}),
					...(note.usageThreshold !== undefined ? { usageThreshold: note.usageThreshold } : {}),
				},
			]),
	);
	if (Object.keys(accounts).length > 0) out.accounts = accounts;
	const defaults = [...DEFAULT_FAMILIES] as string[];
	if (settings.families.length !== defaults.length || settings.families.some((f, i) => f !== defaults[i])) {
		out.families = settings.families;
	}
	for (const k of POOL_KEYS) if (settings.pools[k] !== undefined) out[k] = settings.pools[k];
	writeFileAtomic(path, `${JSON.stringify(out, null, 2)}\n`);
}
