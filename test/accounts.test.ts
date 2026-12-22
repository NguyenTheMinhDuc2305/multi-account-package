import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { createAccountProvider } from "../src/accounts.ts";

const builtin = (id: string) => {
	const provider = builtinProviders().find((p) => p.id === id);
	if (!provider) throw new Error(`no built-in provider ${id}`);
	return provider;
};

test("an account provider publishes the family's models under its own id", () => {
	const template = builtin("anthropic");
	const account = createAccountProvider("anthropic-account-2", "Anthropic (account 2)", template);
	assert.equal(account.id, "anthropic-account-2");
	assert.equal(account.name, "Anthropic (account 2)");
	assert.equal(account.baseUrl, template.baseUrl);
	const models = account.getModels();
	assert.ok(models.length > 0);
	assert.deepEqual(models.map((m) => m.id), template.getModels().map((m) => m.id), "same model ids as account 1");
	assert.ok(models.every((m) => m.provider === "anthropic-account-2"));
	assert.ok(template.getModels().every((m) => m.provider === "anthropic"), "the built-in catalog is not modified");
});

test("login methods are delegated to the family's own (OAuth and API key)", () => {
	const template = builtin("anthropic");
	const account = createAccountProvider("anthropic-account-2", "Anthropic (work)", template);
	assert.ok(account.auth.oauth, "subscription login offered");
	assert.equal(account.auth.oauth!.name, "Anthropic (work)");
	assert.equal(account.auth.oauth!.isSubscription, template.auth.oauth!.isSubscription);
	assert.ok(account.auth.apiKey, "API-key login offered");
	const codex = createAccountProvider("openai-codex-account-2", "OpenAI Codex (account 2)", builtin("openai-codex"));
	assert.ok(codex.auth.oauth);
	assert.equal(codex.auth.apiKey, undefined, "Codex has no API-key login, so neither does its account");
});

test("an API-key account uses only its own stored key, never the environment", async () => {
	const account = createAccountProvider("anthropic-account-2", "Anthropic (account 2)", builtin("anthropic"));
	const resolve = account.auth.apiKey!.resolve;
	process.env.ANTHROPIC_API_KEY = "sk-ant-api03-from-env";
	try {
		assert.equal(await resolve({ credential: undefined } as never), undefined);
		const own = await resolve({ credential: { type: "api_key", key: "sk-ant-api03-own" } } as never);
		assert.equal(own?.auth.apiKey, "sk-ant-api03-own");
	} finally {
		delete process.env.ANTHROPIC_API_KEY;
	}
});

// ---- 0.4.3: dynamic catalog (models-store) ------------------------------------------------------

test("account models follow the family's LIVE catalog (dynamic models), falling back to the built-ins", () => {
	const template = builtin("anthropic");
	const builtins = template.getModels();
	const newer = { ...builtins[0]!, id: "claude-opus-9-9", name: "Opus 9.9" };
	let live: typeof builtins | undefined;
	const account = createAccountProvider("anthropic-account-6", "Anthropic (account 6)", template, undefined, () => live);
	assert.deepEqual(account.getModels().map((m) => m.id), builtins.map((m) => m.id), "no registry yet: built-ins");
	live = [...builtins, newer];
	assert.ok(account.getModels().some((m) => m.id === "claude-opus-9-9" && m.provider === "anthropic-account-6"), "read on every call");
	assert.ok(account.getModels().every((m) => m.provider === "anthropic-account-6"));
	live = [{ ...newer, provider: "openai-codex" } as never];
	assert.ok(!account.getModels().some((m) => m.id === "claude-opus-9-9"), "only the family's own models");
	live = [];
	assert.equal(account.getModels().length, builtins.length, "empty catalog: built-ins");
	// the proxy keeps everything else of the provider (auth, streams, metadata)
	assert.equal(account.id, "anthropic-account-6"); assert.equal(account.baseUrl, template.baseUrl);
	assert.equal(typeof account.streamSimple, "function"); assert.equal(account.auth.oauth?.name, "Anthropic (account 6)");
	assert.ok(builtins.every((m) => m.provider === "anthropic"), "template untouched");
});

test("real ModelRuntime: account/<dynamic model> resolves once the family catalog has it (the claude-opus-5-6 bug)", async () => {
	const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "mapkg-cat-"));
	try {
		const rt = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
		const template = builtin("anthropic");
		const familyIds = () => rt.getProvider("anthropic")?.getModels();
		rt.registerNativeProvider(createAccountProvider("anthropic-account-6", "Anthropic (account 6)", template, undefined, familyIds));
		const base = template.getModels()[0]!;
		assert.equal(rt.getModel("anthropic-account-6", "claude-opus-9-9"), undefined);
		// Pi's catalog gains a model (as a models-store refresh does): the account provider sees it on lookup
		rt.registerProvider("anthropic", { models: [...template.getModels(), { ...base, id: "claude-opus-9-9", name: "Opus 9.9" }].map((m) => ({ ...m })) as never });
		const m = rt.getModel("anthropic-account-6", "claude-opus-9-9");
		assert.ok(m, "account model found"); assert.equal(m!.provider, "anthropic-account-6");
		assert.ok(rt.getModel("anthropic-account-6", base.id), "built-in models still there");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
