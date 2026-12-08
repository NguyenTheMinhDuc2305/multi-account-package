/** Explicit E2E-only extension: run only with the isolated fake agent directory in e2e.mjs. */
import assert from "node:assert/strict";
import { mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("test-agent-runs", {
		description: "E2E: exercise acquire/release boundaries with fake accounts",
		handler: async (_args, ctx) => {
			const modelId = "claude-opus-4-8";
			const a = "anthropic", b = "anthropic-account-2", c = "anthropic-account-3";
			const acquire = (sessionId: string) => {
				let result: any;
				pi.events.emit("multiple-account:acquire", {
					model: `${a}/${modelId}`, sessionId, owner: `e2e-${sessionId}`,
					reply: (value: unknown) => { result = value; },
				});
				return result;
			};
			const release = (sessionId: string) => pi.events.emit("multiple-account:release", { sessionId });
			const request = async (account: string, prompt = "E2E sticky agent request") => {
				const model = ctx.modelRegistry.find(account, modelId)!;
				const result = await ctx.modelRegistry.streamSimple(model, {
					messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
				}, { sessionId: "e2e-run" }).result();
				assert.notEqual(result.stopReason, "error", result.errorMessage);
			};
			try {
				assert.equal(acquire("e2e-run").account, b, "main holds A, new agent chooses free B");
				assert.ok(await pi.setModel(ctx.modelRegistry.find(c, modelId)!)); // A becomes free.
				assert.equal(acquire("e2e-run").account, b, "duplicate acquire stays on B");
				await request(b);
				await request(b); // Free A must not pull the request off B.
				release("e2e-run");
				assert.equal(acquire("e2e-run").account, b, "free previous B retained on resume");
				release("e2e-run");
				// Occupy B using another run after temporarily occupying A.
				assert.equal(acquire("e2e-block-a").account, a);
				assert.equal(acquire("e2e-other").account, b);
				release("e2e-block-a");
				assert.equal(acquire("e2e-run").account, a, "resumed run leaves busy B for free A");
				release("e2e-other");
				assert.equal(acquire("e2e-run").account, a, "duplicate does not restore remembered B");
				await request(a);
				await request(a);
				await request(a, "E2E_FAILOVER_ON_A"); // A refuses; sequential failover moves to B.
				assert.equal(acquire("e2e-run").account, b, "duplicate retains the failover account");
				// Fake state only: recover A to prove stickiness, not its cooldown, keeps requests on B.
				writeFileSync(join(getAgentDir(), "multiple-account-cooldowns.json"), JSON.stringify({ version: 1, entries: {}, failures: {} }));
				await request(a); // Original requested provider, but the run's sticky now points to B.
				const lock = join(getAgentDir(), "multiple-account-leases.json.lock");
				mkdirSync(lock);
				try {
					// Finishing must clear local activity/stickies even though disk release times out.
					release("e2e-run");
					const blocked = acquire("e2e-run");
					assert.equal(blocked.pooled, true, "caller must not bypass reservation failure");
					assert.match(blocked.error, /Lease lock busy/);
					assert.equal(blocked.account, undefined);
				} finally { rmdirSync(lock); }
				assert.ok(await pi.setModel(ctx.modelRegistry.find(b, modelId)!)); // Previous B is now busy.
				assert.equal(acquire("e2e-run").account, a, "failed release must be retried before resume chooses free A");
				await request(a); // A stale failover sticky must not send this new run back to B.
				release("e2e-run");
				console.log("AGENT RUN BOUNDARIES PASS");
			} finally {
				for (const key of ["e2e-run", "e2e-other", "e2e-block-a"]) release(key);
			}
		},
	});

	// Run after `/label-account anthropic projects 1` and `/label-account anthropic-account-2 projects 1`.
	pi.registerCommand("test-agent-limits", {
		description: "E2E: project limits, FIFO queue and all-cooling refusal at acquire",
		handler: async (_args, ctx) => {
			const modelId = "claude-opus-4-8";
			const a = "anthropic", b = "anthropic-account-2";
			const project = (n: number) => join(ctx.cwd, `e2e-p${n}`);
			const acquire = (sessionId: string, n: number) => {
				let result: any;
				pi.events.emit("multiple-account:acquire", {
					model: `${a}/${modelId}`, sessionId, owner: `e2e-${sessionId}`, label: `agent ${sessionId}`, project: project(n),
					reply: (value: unknown) => { result = value; },
				});
				return result;
			};
			const release = (sessionId: string) => pi.events.emit("multiple-account:release", { sessionId });
			const refused = (got: any, kind: string, position: number) => {
				assert.equal(got.pooled, true);
				assert.equal(got.account, undefined, "a refused run gets no account");
				assert.equal(got.wait.kind, kind);
				assert.equal(got.wait.position, position);
				assert.match(got.error, /^no account available yet in pool "anthropic" \(.+\); not started, retry in \d+s$/);
				assert.doesNotMatch(got.error, /quota exceeded or unavailable on every account/);
			};
			const keys = ["l1", "l1b", "l2", "l3", "l4", "l5"];
			const cooldownsPath = join(getAgentDir(), "multiple-account-cooldowns.json");
			try {
				const first = acquire("l1", 1).account;
				const second = acquire("l2", 2).account;
				assert.deepEqual([first, second].sort(), [a, b], "two projects, one per account");
				const p3 = acquire("l3", 3);
				refused(p3, "limit", 1);
				assert.equal(p3.error, 'no account available yet in pool "anthropic" (project limit reached; queue position 1); not started, retry in 30s');
				refused(acquire("l4", 4), "limit", 2);
				assert.equal(acquire("l1b", 1).account, first, "a second agent of project 1 shares its account (counts once)");
				release("l2");
				refused(acquire("l4", 4), "queue", 2); // the newer project must not jump ahead
				assert.equal(acquire("l3", 3).account, second, "the oldest waiting project gets the freed slot");
				refused(acquire("l4", 4), "limit", 1);
				for (const key of ["l1", "l1b", "l3"]) release(key);

				// Every account cooling: refused (not started) instead of a doomed run.
				const until = Date.now() + 10 * 60_000;
				const entry = (account: string) => ({ account, model: modelId, until, reason: "rate_limit (429)", failures: 1 });
				writeFileSync(cooldownsPath, JSON.stringify({ version: 1, entries: { [`${a}\u0000${modelId}`]: entry(a), [`${b}\u0000${modelId}`]: entry(b) }, failures: {} }));
				const cooling = acquire("l5", 5);
				refused(cooling, "cooling", 2);
				assert.match(cooling.error, /^no account available yet in pool "anthropic" \(all accounts cooling until \d\d:\d\d; queue position 2\); not started, retry in (59\d|600)s$/);
				console.log("AGENT LIMITS PASS");
			} finally {
				writeFileSync(cooldownsPath, JSON.stringify({ version: 1, entries: {}, failures: {} }));
				for (const key of keys) release(key);
			}
		},
	});
}
