/**
 * The extension's session start must finish its setup even when the lease file is locked by
 * another process (holding the main session's account throws then). Runs the real extension with
 * a fake Pi in a temporary agent directory (never the user's ~/.pi).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("session_start with a busy lease lock: reports it, still sets up its timers and the reset follower", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "mapkg-ext-"));
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	const intervals: unknown[] = [];
	const realSetInterval = globalThis.setInterval;
	t.mock.method(globalThis, "setInterval", ((fn: () => void, ms: number) => {
		const handle = realSetInterval(fn, ms);
		handle.unref?.();
		intervals.push(handle);
		return handle;
	}) as typeof setInterval);
	const hooks = new Map<string, (...args: any[]) => any>();
	const notes: string[] = [];
	try {
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "x", refresh: "y", expires: 1 } }));
		mkdirSync(join(dir, "multiple-account-leases.json.lock")); // another process holds the lease lock
		const { default: multipleAccount } = await import("../extensions/index.ts");
		const pi = {
			on: (name: string, fn: (...args: any[]) => any) => hooks.set(name, fn),
			registerProvider: () => {},
			unregisterProvider: () => {},
			registerTool: () => {},
			registerCommand: () => {},
			getCommands: () => [],
			events: { on: () => {}, emit: () => {} },
		};
		multipleAccount(pi as never);
		const ctx = {
			hasUI: true,
			ui: { notify: (m: string) => notes.push(m) },
			model: { provider: "anthropic", id: "claude-opus-4-8" },
			modelRegistry: { getProviderAuthStatus: () => ({ configured: true }), getProvider: () => undefined },
			sessionManager: { getSessionId: () => "session-1" },
			isIdle: () => true,
		};
		await hooks.get("session_start")!({}, ctx);
		assert.ok(notes.some((n) => /recording this session's account failed: Lease lock busy/.test(n)), notes.join("\n"));
		assert.equal(intervals.length, 2, "login poll and lease heartbeat are still started");
		// A model change while the lock is still busy is reported, not thrown.
		assert.doesNotThrow(() => hooks.get("model_select")!({ model: { provider: "anthropic", id: "claude-opus-4-8" } }));
		await hooks.get("session_shutdown")!();
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
		rmSync(dir, { recursive: true, force: true });
	}
});
