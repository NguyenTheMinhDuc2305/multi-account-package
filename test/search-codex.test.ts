import assert from "node:assert/strict";
import { test } from "node:test";
import { chatgptAccountId, codexResponsesUrl, codexSearch } from "../src/search/codex.ts";
import { SkipAccount, UpstreamError } from "../src/search/http.ts";
import { classifyFailure } from "../src/classify.ts";
import { applyPoolEdit, type EditEnv } from "../src/pool-edit.ts";
import { completePools, resolvePools, CODEX_SEARCH_TOOL, CODEX_SEARCH_POOL, SEARCH_TOOL, availableSearchTools } from "../src/pools.ts";
import { formatPoolStatus } from "../src/pool-status.ts";

const jwt = (id: string) => {
	const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
	return `${enc({ alg: "none" })}.${enc({ "https://api.openai.com/auth": { chatgpt_account_id: id } })}.sig`;
};
const creds = { apiKey: jwt("acct-test"), baseUrl: "https://chatgpt.com/backend-api" };
const sse = (events: unknown[]) => events.map((e: any) => `data: ${JSON.stringify(e)}\n\n`).join("");
const mock = (text: string, status = 200) => {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetchFn = (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return new Response(text, { status });
	}) as typeof fetch;
	return { fetchFn, calls };
};

test("Codex uses Responses web search with OAuth account id, citations and queries", async () => {
	const { fetchFn, calls } = mock(sse([
		{ type: "response.output_item.done", item: { type: "web_search_call", action: { query: "pi agent", sources: [{ url: "https://pi.dev", title: "Pi" }] } } },
		{ type: "response.output_text.delta", delta: "Answer" },
		{ type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: "https://docs.pi.dev", title: "Docs" } },
		{ type: "response.completed", response: { output: [] } },
	]));
	const result = await codexSearch(fetchFn, creds, { query: "what is pi", model: "gpt-5.6-luna" });
	assert.equal(calls[0]!.url, "https://chatgpt.com/backend-api/codex/responses");
	const headers = calls[0]!.init.headers as Record<string, string>;
	assert.equal(headers.originator, "pi");
	assert.equal(headers["chatgpt-account-id"], "acct-test");
	assert.equal(headers.authorization, `Bearer ${creds.apiKey}`);
	const body = JSON.parse(String(calls[0]!.init.body));
	assert.deepEqual(body.tools, [{ type: "web_search" }]);
	assert.equal(body.store, false);
	assert.equal(result.text, "Answer");
	assert.deepEqual(result.sources.map((s) => s.url), ["https://docs.pi.dev", "https://pi.dev"]);
	assert.deepEqual(result.queries, ["pi agent"]);
	assert.equal(result.searchCount, 1);
});
test("invalid token is never sent; HTTP and streaming errors can fail over", async () => {
	const { fetchFn, calls } = mock("");
	await assert.rejects(codexSearch(fetchFn, { ...creds, apiKey: "sk-test" }, { query: "q", model: "m" }), SkipAccount);
	assert.equal(calls.length, 0);
	const err = await codexSearch(mock(sse([{ type: "response.failed", response: { error: { code: "usage_limit_reached", message: "The usage limit has been reached" } } }])).fetchFn, creds, { query: "q", model: "m" }).catch((e) => e);
	assert.ok(err instanceof UpstreamError);
	const verdict = classifyFailure({ status: err.status, message: err.message });
	assert.ok(verdict.failover && verdict.kind === "rate_limit");
	await assert.rejects(codexSearch(mock("limit", 429).fetchFn, creds, { query: "q", model: "m" }), (e: unknown) => e instanceof UpstreamError && e.status === 429);
	assert.equal(chatgptAccountId(jwt("abc")), "abc");
	assert.equal(codexResponsesUrl("https://x/codex/"), "https://x/codex/responses");
});

test("Codex OAuth search refuses endpoint overrides and incomplete or truncated streams", async () => {
	const fake = mock("");
	await assert.rejects(codexSearch(fake.fetchFn, { ...creds, baseUrl: "https://evil.example/backend-api" }, { query: "q", model: "m" }), /refusing an overridden endpoint/);
	assert.equal(fake.calls.length, 0, "never transmit a bearer token to an overridden origin");
	await assert.rejects(codexSearch(fake.fetchFn, creds, { query: "q", model: "m" }), /stream ended without a completed response/);
	await assert.rejects(codexSearch(mock(sse([{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }])).fetchFn, creds, { query: "q", model: "m" }), /incomplete: max_output_tokens/);
});

test("Codex search pool follows OAuth logins; configuration, edit and status are independent", () => {
	const families = ["anthropic", "openai-codex"];
	const ids = ["anthropic", "openai-codex", "openai-codex-account-2"];
	const kinds = new Map([ ["anthropic", "api_key"], ["openai-codex", "oauth"], ["openai-codex-account-2", "api_key"] ] as const);
	const logins = { ids, kinds };
	const resolved = resolvePools({}, logins, families);
	assert.ok(resolved.ok);
	assert.deepEqual(resolved.value.codexSearch?.pool.members.map((m) => m.account), ["openai-codex"]);
	assert.equal(resolved.value.codexSearch?.pool.name, CODEX_SEARCH_POOL);
	const status = formatPoolStatus({ result: resolved, settingsPath: "test.json", providerName: (f) => f, describe: (a) => a, loggedIn: new Set(ids), kinds, cooldowns: [], holders: [], pid: 1 });
	assert.match(status, /codex-search · codex_web_search \(gpt-5\.6-luna\) · automatic/);
	assert.equal(resolved.value.search?.pool.family, "anthropic");
	assert.deepEqual(availableSearchTools(resolved, "anthropic", new Set(ids), kinds), [SEARCH_TOOL]);
	assert.deepEqual(availableSearchTools(resolved, "openai-codex", new Set(ids), kinds), [CODEX_SEARCH_TOOL]);
	assert.deepEqual(availableSearchTools(resolved, "openai-codex", new Set(["openai-codex-account-2"]), kinds), []);
	assert.deepEqual(availableSearchTools(resolved, "other", new Set(ids), kinds), []);
	const env: EditEnv = { families, loggedIn: new Set(ids), kinds, autoPools: Object.fromEntries([...resolved.value.pools.values()].filter((p) => p.automatic).map((p) => [p.name, p])), complete: (raw) => completePools(raw, logins, families) };
	assert.throws(() => applyPoolEdit({}, ["add", CODEX_SEARCH_POOL, "openai-codex-account-2"], env), /only takes OAuth/);
	const off = applyPoolEdit({}, ["tool", CODEX_SEARCH_TOOL, "off"], env);
	const offResolved = resolvePools(off.raw, logins, families);
	assert.ok(offResolved.ok && offResolved.value.codexSearchOff && offResolved.value.search);
	assert.deepEqual(availableSearchTools(offResolved, "openai-codex", new Set(ids), kinds), []);
	const on = applyPoolEdit(off.raw, ["tool", CODEX_SEARCH_TOOL, "on"], env);
	assert.ok(resolvePools(on.raw, logins, families).ok);
	assert.ok(!resolvePools({ tools: { [CODEX_SEARCH_TOOL]: { pool: "anthropic-search", model: "gpt-5.6-luna" } } }, logins, families).ok);
});
