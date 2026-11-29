import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CODEX_SEARCH_TOOL } from "../pools.ts";
import type { SearchToolRuntime, SearchDetails } from "./tool.ts";
import { codexSearch } from "./codex.ts";
import { formatSearchResult } from "./format.ts";
import { runWithPool } from "./run.ts";
import { resolveAccount } from "./tool.ts";
import { SkipAccount } from "./http.ts";

const PARAMS = Type.Object({ query: Type.String({ description: "Question or keywords to search for." }) });
export function createCodexSearchTool(runtime: SearchToolRuntime): ToolDefinition<typeof PARAMS, SearchDetails> {
	return {
		name: CODEX_SEARCH_TOOL, label: "Codex web search",
		description: "Search the web with Codex using ChatGPT OAuth accounts; returns a cited answer.",
		promptSnippet: "Search the web using Codex and return a cited answer", parameters: PARAMS,
		async execute(_id, params, signal, onUpdate, ctx) {
			const fail = (message: string, attempts: SearchDetails["attempts"] = []) => ({ content: [{ type: "text" as const, text: `${CODEX_SEARCH_TOOL} failed: ${message}` }], details: { attempts }, isError: true });
			const loaded = runtime.pools();
			if (!("pools" in loaded)) return fail(loaded.reason);
			const tool = loaded.pools.codexSearch;
			if (!tool) return fail(loaded.pools.codexSearchOff ? `turned off. Turn it on with: /pool tool ${CODEX_SEARCH_TOOL} on` : "no Codex provider is set up");
			if (!tool.pool.members.length) return fail(`pool "${tool.pool.name}" has no ChatGPT OAuth accounts; log in with /login`);
			const run = await runWithPool(
				{ cooldowns: runtime.cooldowns, policy: loaded.pools, resolveAccount: (account) => resolveAccount(ctx, account, tool.model) },
				{ name: tool.pool.name, order: runtime.order(tool.pool.name, tool.model), modelKey: tool.model, tool: CODEX_SEARCH_TOOL },
				(account, creds) => {
					if (runtime.isOAuth && !runtime.isOAuth(account)) throw new SkipAccount("Codex search only uses ChatGPT OAuth logins");
					onUpdate?.({ content: [{ type: "text", text: `Searching via ${account}…` }], details: { account, attempts: [] } });
					return codexSearch(runtime.fetch ?? fetch, creds, { query: params.query, model: tool.model, signal });
				}, signal,
			);
			if (!run.ok) return fail(run.error, run.attempts);
			return { content: [{ type: "text" as const, text: formatSearchResult(CODEX_SEARCH_TOOL, run.account, tool.model, run.value) }], details: { account: run.account, model: tool.model, queries: run.value.queries, sources: run.value.sources, attempts: run.attempts } };
		},
	};
}
