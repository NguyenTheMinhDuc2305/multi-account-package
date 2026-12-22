/**
 * One Pi provider per extra account, cloned from the built-in provider of its family.
 *
 * Each clone has its own id (`anthropic-account-2`), so Pi gives it its own `/login` entry, its own
 * token in auth.json and its own token refresh. Unlike a hidden alias it also publishes the family's
 * models under its own id (`anthropic-account-2/claude-opus-…`): switching account is then an
 * ordinary model selection, which Pi records in the session and restores on resume.
 */
import {
	type Api,
	type ApiKeyAuth,
	createProvider,
	type Model,
	type OAuthAuth,
	type Provider,
	type ProviderAuth,
	type ProviderStreams,
} from "@earendil-works/pi-ai";

/** Delegating wrapper: spreading would lose prototype methods of class-based implementations. */
function cloneOAuth(source: OAuthAuth, name: string): OAuthAuth {
	return {
		name,
		isSubscription: source.isSubscription,
		loginLabel: source.loginLabel,
		login: (interaction, options) => source.login(interaction, options),
		refresh: (credential, signal) => source.refresh(credential, signal),
		toAuth: (credential) => source.toAuth(credential),
	};
}

/**
 * An extra account must use ONLY its own stored key. The built-in resolver also falls back to
 * environment variables (ANTHROPIC_API_KEY…), which would make every account look logged in with
 * the same shared key.
 */
function cloneApiKey(source: ApiKeyAuth, name: string): ApiKeyAuth {
	return {
		name,
		...(source.login ? { login: (interaction) => source.login!(interaction) } : {}),
		async resolve({ credential }) {
			if (!credential?.key) return undefined;
			return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
		},
	};
}

/**
 * The family's chat models, renamed to belong to `id`. `catalog` returns the family's CURRENT models from Pi's
 * runtime (built-ins plus the dynamic catalog in models-store, e.g. a model released after this Pi build); without
 * it, or when it has none, the static built-in list of `template` is used.
 */
export function accountModels(id: string, template: Provider, catalog?: () => readonly Model<Api>[] | undefined): Model<Api>[] {
	let live: readonly Model<Api>[] | undefined;
	try {
		live = catalog?.();
	} catch {
		live = undefined; // a registry from a reloaded runtime: fall back to the built-ins
	}
	const source = live && live.length > 0 ? live : template.getModels();
	return source.filter((model) => model.provider === template.id || model.provider === undefined).map((model) => ({ ...model, provider: id }));
}

/**
 * `streams` replaces the request step (the package routes requests through the model's pool);
 * without it, requests go straight to the family's implementation.
 */
export function createAccountProvider(id: string, name: string, template: Provider, streams?: ProviderStreams,
	catalog?: () => readonly Model<Api>[] | undefined): Provider {
	const auth: ProviderAuth = {
		...(template.auth.oauth ? { oauth: cloneOAuth(template.auth.oauth, name) } : {}),
		...(template.auth.apiKey ? { apiKey: cloneApiKey(template.auth.apiKey, name) } : {}),
	};
	const api: ProviderStreams = streams ?? {
		stream: (model, context, options) => template.stream(model as never, context, options as never),
		streamSimple: (model, context, options) => template.streamSimple(model as never, context, options),
	};
	const provider = createProvider({
		id,
		name,
		baseUrl: template.baseUrl,
		headers: template.headers,
		auth,
		models: accountModels(id, template),
		api,
	});
	if (!catalog) return provider;
	// Live model list (Pi reads getModels() on every lookup); everything else stays the created provider's.
	// A Proxy, not a spread: spreading would lose prototype methods of class-based implementations.
	return new Proxy(provider, {
		get(target, key, receiver) {
			if (key === "getModels" || (key === "getAllModels" && typeof target.getAllModels === "function"))
				return () => accountModels(id, template, catalog);
			return Reflect.get(target, key, receiver);
		},
	});
}
