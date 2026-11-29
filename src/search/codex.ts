import { type AccountCredentials, type FetchFn, hasHeader, mergeHeaders, readSse, SkipAccount, throwIfNotOk, UpstreamError } from "./http.ts";
import { type SearchRequest, type SearchResult, SourceList } from "./types.ts";

/** Codex Responses endpoint (Pi's Codex adapter uses originator: pi). */
export function codexResponsesUrl(baseUrl: string): string {
	const base = baseUrl.replace(/\/+$/, "");
	if (base.endsWith("/codex/responses")) return base;
	if (base.endsWith("/codex")) return `${base}/responses`;
	return `${base}/codex/responses`;
}

export function chatgptAccountId(token: string): string {
	const parts = token.split(".");
	if (parts.length !== 3) throw new SkipAccount("credential is not a ChatGPT OAuth token");
	try {
		const payload = JSON.parse(Buffer.from(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
		const id = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
		if (typeof id === "string" && id) return id;
	} catch { /* invalid token */ }
	throw new SkipAccount("ChatGPT account id missing from the token");
}

export function buildCodexBody(req: SearchRequest): Record<string, unknown> {
	return {
		model: req.model,
		instructions: "Answer the user's request using web search. Be concise and factual, and cite the sources you used.",
		input: [{ role: "user", content: [{ type: "input_text", text: req.query }] }],
		tools: [{ type: "web_search" }], tool_choice: "required", parallel_tool_calls: true,
		include: ["web_search_call.action.sources"], text: { verbosity: "low" }, stream: true, store: false,
	};
}

interface Accumulator { text: string; cited: SourceList; results: SourceList; queries: string[]; searchCount: number }
function absorbItem(acc: Accumulator, item: any): void {
	if (item?.type === "web_search_call") {
		const action = item.action ?? {};
		const queries: unknown[] = Array.isArray(action.queries) ? action.queries : [action.query];
		for (const q of queries) if (typeof q === "string" && q && !acc.queries.includes(q)) acc.queries.push(q);
		for (const s of Array.isArray(action.sources) ? action.sources : []) acc.results.add(s?.url, s?.title);
		if (action.url) acc.results.add(action.url, undefined);
	} else if (item?.type === "message") {
		for (const part of Array.isArray(item.content) ? item.content : [])
			for (const a of Array.isArray(part?.annotations) ? part.annotations : [])
				if (a?.type === "url_citation") acc.cited.add(a.url ?? a.url_citation?.url, a.title ?? a.url_citation?.title);
	}
}
export function absorbCodexEvent(acc: Accumulator, event: any): boolean {
	switch (event?.type) {
		case "response.output_text.delta": acc.text += typeof event.delta === "string" ? event.delta : ""; return false;
		case "response.output_text.annotation.added":
			if (event.annotation?.type === "url_citation") acc.cited.add(event.annotation.url, event.annotation.title);
			return false;
		case "response.output_item.done":
			absorbItem(acc, event.item);
			if (event.item?.type === "web_search_call") acc.searchCount++;
			return false;
		case "response.incomplete":
			throw new UpstreamError(`Codex search incomplete: ${event.response?.incomplete_details?.reason ?? "response incomplete"}`);
		case "response.completed": case "response.done":
			for (const item of Array.isArray(event.response?.output) ? event.response.output : []) if (item?.type === "message") absorbItem(acc, item);
			return true;
		case "error": case "response.failed": {
			const err = event.error ?? event.response?.error ?? {};
			throw new UpstreamError(`Codex error: ${[err.code, err.type, err.message ?? event.message].filter(Boolean).join(": ") || "request failed"}`);
		}
		default: return false;
	}
}
export async function codexSearch(fetchFn: FetchFn, creds: AccountCredentials, req: SearchRequest): Promise<SearchResult> {
	if (!creds.apiKey) throw new SkipAccount("no ChatGPT OAuth token");
	const headers = mergeHeaders({ "content-type": "application/json", accept: "text/event-stream", originator: "pi", "OpenAI-Beta": "responses=experimental" }, creds.headers);
	if (!hasHeader(headers, "authorization")) headers.authorization = `Bearer ${creds.apiKey}`;
	if (!hasHeader(headers, "chatgpt-account-id")) headers["chatgpt-account-id"] = chatgptAccountId(creds.apiKey);
	// Never send ChatGPT OAuth tokens to an endpoint overridden in models.json.
	const target = new URL(codexResponsesUrl(creds.baseUrl));
	if (target.origin !== "https://chatgpt.com" || target.pathname !== "/backend-api/codex/responses") {
		throw new SkipAccount("Codex OAuth search requires https://chatgpt.com/backend-api; refusing an overridden endpoint");
	}
	const response = await fetchFn(target.href, { method: "POST", headers, body: JSON.stringify(buildCodexBody(req)), signal: req.signal });
	await throwIfNotOk(response, "Codex");
	const acc: Accumulator = { text: "", cited: new SourceList(), results: new SourceList(), queries: [], searchCount: 0 };
	let complete = false;
	await readSse(response, (event) => {
		const done = absorbCodexEvent(acc, event);
		if (done) complete = true;
		return done;
	}, req.signal);
	if (!complete) throw new UpstreamError("Codex search stream ended without a completed response");
	const sources = new SourceList();
	for (const s of [...acc.cited.list(), ...acc.results.list()]) sources.add(s.url, s.title);
	return { text: acc.text.trim(), sources: sources.list(), queries: acc.queries, warnings: [], searchCount: acc.searchCount || undefined };
}
