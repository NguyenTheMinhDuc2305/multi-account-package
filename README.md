# custom-multi-account-package

Several logins per provider for [Pi](https://pi.dev/), with **account pools**: you choose the account, and when it runs out (limit, billing, expired login) the request goes to the next account of the pool by itself and the session stays there. Also **`/switch-account`** to change account yourself, **`/usage`** for the plan usage of every account, **`/label-account`** to note who each account is, and provider-specific **`anthropic_web_search`** (Anthropic API keys) and **`codex_web_search`** (ChatGPT OAuth).

```text
/login → "Anthropic (account 2)"        log in a second Claude account (it joins the pool)
/label-account 2 Work me@company.com    note its name and email
/pool                                   pools, cooldowns, who uses which account
/usage                                  5-hour and weekly usage of every account
/switch-account work                    use that account (by name, number, id…)
/switch-account next                    the next account of the pool
```

Account naming and the "each account is its own provider" approach follow [pi-multi-account](https://github.com/Sarrius/pi-multi-account) (MIT).

## The three packages

This package is one of three that work together; each also works on its own.

| Package (repository) | What it does | Needs |
|---|---|---|
| **custom-multi-account-package** (`multi-account-package`) — this one | Several logins per provider, account pools, automatic switch to the next account, `/switch-account`, `/usage` | — |
| custom-pi-subagent-package (`pi-subagent-package`) | Named agents with their own persistent sessions, models, accounts and MCP servers | optional: this package (accounts for agents) |
| custom-competition-package (`competition-package`) | Durable multi-agent competition workflow (8 agents, rounds, training, submission) | both others |

## Requirements

- Pi **1.6 or 1.7** (tested with 1.6.0 and 1.7.0), Node ≥ 22.19.
- Do **not** install it together with `pi-multi-account` or `pi-account-pools`: they register their own account providers (a warning is shown at startup if one is loaded too).

## Install, update, uninstall

Quit Pi first, then in a terminal (PowerShell):

```powershell
# Install (follows main: updates bring the latest version)
pi install git:github.com/NguyenTheMinhDuc2305/multi-account-package

# Update every installed package that follows main
pi update --extensions

# Optional: pin a released version instead (stays there until you install another tag)
pi install git:github.com/NguyenTheMinhDuc2305/multi-account-package@v0.3.4

# Check what is installed
pi list

# Uninstall (logins in auth.json, names and pools in multiple-account.json are kept)
pi remove git:github.com/NguyenTheMinhDuc2305/multi-account-package
```

Then start Pi again. Installing a tag replaces an unpinned install of the same repository (and the other way round): Pi treats them as one package. After uninstalling, a session that was on `anthropic-account-2/…` needs another model: `/model`.

For development, load a local checkout for one run only: `pi -e C:path	ocustom-multi-account-package` (never together with an installed copy).

## Quick start

1. **Log in a second account.** In Pi: `/login` → **Anthropic (account 2)**. Open the login link in a **private browser window**, so the browser does not reuse the account you are already signed in with. Use a different account than account 1 (the same account in two slots can make the provider revoke the older token).
2. **Name it** (optional): `/label-account 2 Work me@company.com`.
3. **Check**: `/switch-account list` shows both accounts; `/pool` shows the pool `anthropic` with both; `/usage` shows each account's 5-hour and weekly usage.
4. **Use it**: `/switch-account 2` (or `/switch-account work`). The model and thinking level stay the same; only the account changes.
5. **Nothing else to do for failover**: when the account in use hits a limit, the request moves to the next account of the pool by itself and the session stays there.

## Usage

### Add accounts

Account 1 is Pi's own login (`anthropic`, `openai-codex`). Extra accounts appear in `/login`:

```text
/login → Anthropic (account 2)          → provider anthropic-account-2
/login → OpenAI Codex (account 2)       → provider openai-codex-account-2
```

There is always one free entry; after you log in, the next one (account 3) appears. Open the login link in a private browser window so the browser does not reuse the account you are already signed in with. A slot can hold a subscription login or an API key.

### Pools

Every model belongs to one pool of accounts. Without any setup:

| Pool | Accounts | Serves |
|---|---|---|
| `anthropic` | every Anthropic login: subscriptions first (by account number), then API keys | every Anthropic model |
| `openai-codex` | every Codex login | every Codex model |
| `anthropic-search` | the Anthropic **API keys** only | the `anthropic_web_search` tool |
| `codex-search` | the Codex **ChatGPT OAuth** logins only | the `codex_web_search` tool |

These pools are **automatic**: a new login joins them. Once you edit a pool it is written to `multiple-account.json` and keeps exactly the accounts you give it.

Chat with an API key is billed per token; that is why API keys come last in the chat pool. Messages say `(API key, billed per token)` when a session moves to one. Take them out of the chat pool with `/pool remove anthropic <account>` if you never want that.

| Command | Effect |
|---|---|
| `/pool` | Every pool: accounts by priority, subscription/API key, cooldowns, who uses each account (this session, an agent, another Pi window) |
| `/pool add <pool> <account> [priority]` | Add an account (last, or at that priority) |
| `/pool remove <pool> <account>` | Take an account out |
| `/pool priority <pool> <account> <n>` | Lower = used first |
| `/pool new <pool> <account> [account …] --models m1,m2` | A pool for some models only; they leave the default pool |
| `/pool models <pool> m1,m2` / `+m3,-m1` / `none` | Change the models of such a pool |
| `/pool default <pool> on\|off` | Make a pool the default of its provider (takes every model no other pool claims) |
| `/pool delete <pool>` | Delete a pool; a provider's own pool goes back to following the logins |
| `/pool tool anthropic_web_search off\|on` | Turn Anthropic search off / back on |
| `/pool tool codex_web_search off\|on` | Turn Codex search off / back on |
| `/pool clear [account]` | Forget cooldowns |
| `/pool reset <pool>` | Back to the pool's first account, after it is usable again (see [below](#back-to-the-first-account-pool-reset)) |
| `/pool help` | All of the above |

Rules: a model belongs to one pool; an account can be in several pools (with a priority in each); a pool holds the accounts of one provider. Every edit is checked before it is saved. Tab completes pools, accounts and model ids. From a shell (PowerShell): `pi -p "/pool add anthropic anthropic-account-3 1"`.

### When an account runs out

You pick the account (`/switch-account`, or `/model` → `anthropic-account-2/…`). When a request on it is refused because of the account:

| Refusal | Switch? |
|---|---|
| 429 / usage or rate limit | yes |
| 402 billing | yes |
| 400 `Your credit balance is too low` (how Anthropic reports an API key without credit) | yes, as billing |
| 401 expired or revoked login | yes |
| 403 / 404 for that model | yes |
| 5xx, 529 overloaded (the provider's side), any other 400 (a malformed request fails on every account) | no: the error is shown as usual |

then:

1. The account gets a **cooldown** (the time the provider gives, else 5 minutes doubling up to 60; 10 minutes for a login problem, 60 for billing).
2. The **same request** is sent again on the next account of the model's pool (by priority, wrapping around, accounts cooling down skipped). You see no error, only a message:
   `anthropic-account-2 (Work) → anthropic-account-3 (rate_limit (429)). This session now uses anthropic-account-3.`
3. The session **stays** on the new account, as if you had typed `/switch-account next`: it does not go back when the old account recovers. `/switch-account list` shows ● on the new account, and a resumed session continues there.

#### Back to the first account: `/pool reset`

Nothing goes back by itself: after A → B, this session and every agent that moved stay on B, also when A works again (you topped it up, its limit is over). To use A first again:

```text
/pool reset fable
```

```text
multiple-account: pool "fable" reset: anthropic-account-3 (educa-console) is used first again
  cooldowns cleared: 1
  back to it on their next run: researcher (Telco-d083823891)
  agent solver is running on anthropic-account-4 now: it finishes this run there, then starts from anthropic-account-3
multiple-account: switched anthropic-account-4 → anthropic-account-3 (educa-console) · claude-fable-5-2 · thinking high
```

It does three things for that pool:

1. Forgets the cooldowns of its accounts (like `/pool clear` for each).
2. Makes its **agents** start from the first logged-in account by priority on their next run: the account each agent remembered is dropped. An agent running right now finishes its run where it is, then starts from the first account too. This works for agents of every Pi window (the memory is shared).
3. Switches **this session** to the first account if its model belongs to the pool (like `/switch-account`; refused while a turn is running: run it again afterwards). Main sessions of other Pi windows are listed, not changed: run the command there too.

"First" is the lowest priority number among the logged-in accounts; change the order with `/pool priority`. If the first account is in fact still refused, the next request simply moves on again, as before.

If every account of the pool is refused, one error lists each account and when it can be used again. Cooldowns are shared by every Pi window and agent on the machine, so an account that ran out in one place is skipped everywhere.

A failure after the answer has started streaming cannot be hidden; it is shown, and the account still gets its cooldown so the next request avoids it.

### Switch

| Command | Effect |
|---|---|
| `/switch-account` | Menu of the logged-in accounts of the current provider (● marks the one in use) |
| `/switch-account anthropic-account-2` | Switch to that account |
| `/switch-account 2` (or `account-2`) | Same, by account number |
| `/switch-account work` | Same, by name or email (see `/label-account`) |
| `/switch-account next` / `prev` | Next / previous account of the model's pool (accounts cooling down are skipped while others are ready) |
| `/switch-account list` | Every account, the one in use, and the next free `/login` entry |

The switch keeps the **same model** and the session's **thinking level**; only the account changes. It is refused while Pi is working on a turn (wait, or press Esc first). To change provider (e.g. Anthropic → Codex), use `/model`.

### Agents

With [custom-pi-subagent-package](https://github.com/NguyenTheMinhDuc2305/pi-subagent-package), each agent has its own Pi SDK session (not a new terminal window). Its model selects a pool; account routing behaves like the main session, **without load balancing**:

1. A new agent takes the first ready, logged-in account by pool priority.
2. Later runs keep its last account while it belongs to the pool, is logged in and is not cooling down — **even if the main session, another agent or another Pi window also uses it**.
3. On an account-specific failure, try the next account in pool order, wrapping around and placing cooling accounts last, just like the main session. If the previous account was removed or logged out, choose by pool priority again. When all accounts are cooling, try the soonest-recovering one as a last resort.
4. After A → B, subsequent requests and later agent calls stay on B. A recovering is NOT a reason to switch back. The last account is remembered across normal Pi restarts via the shared state file (not a hard pin that prevents failover).

Several agents may therefore share one account. This avoids account changes just to redistribute work and improves the opportunity for prompt-cache reuse; cache hits are not guaranteed. The row reports automatic changes, e.g. `⇄ anthropic-account-2 → anthropic-account-3 (rate_limit (429))`. `/pool` still shows occupancy, but occupancy does not decide routing.

**Unresolved design — load balancing (logic not yet settled / chưa rõ logic):** how to balance account utilization against per-session cache reuse is not decided. Automatic spreading/free-account/least-used selection has been removed. Do not assume parallel agents get different accounts. Reintroducing balancing requires an explicit policy and tests; it is not part of the current behavior.

Other extensions can do the same through `pi.events` (`multiple-account:acquire`, `…:release`, `…:pool-of`, `…:switched`; see `extensions/index.ts`).

### Web search

The model sees only its own provider's search tool: Claude models get `anthropic_web_search` (Anthropic API keys); Codex models get `codex_web_search` (ChatGPT OAuth). Neither tool is offered without a logged-in account in its enabled pool. Search calls may incur provider usage.

`codex_web_search` uses the Codex Responses web-search endpoint with a ChatGPT OAuth login from the automatic `codex-search` pool. It returns an answer and cited sources, and tries the next pool account on a limit or expired login. API keys are never used for Codex search. Configure with `/pool tool codex_web_search off|on` or `/pool tool codex_web_search <pool> <model> [maxSearches]`; the default model is `gpt-5.6-luna`. The Codex endpoint does not enforce `maxSearches` (this field is accepted for consistent pool configuration).

### anthropic_web_search

Anthropic's web search (server tool of the Messages API), for the model to call: it returns an answer with cited sources. It runs on the accounts of `anthropic-search`, which takes **Anthropic API keys only** (log one in: `/login` → a free "Anthropic (account N)" → API key). Subscription logins are never used for it. The tool is offered to the model only while that pool has a logged-in account; turn it off with `/pool tool anthropic_web_search off`. Each call costs the API key's search and token prices (model `claude-haiku-5-5`, at most 5 searches per call by default).

### Name and email

| Command | Effect |
|---|---|
| `/label-account` | Menu: pick an account, type its name and email (empty = keep, `-` = clear) |
| `/label-account anthropic-account-2 Work me@company.com` | Name and email in one go (the word with `@` is the email) |
| `/label-account 2 Work` | By account number of the session's provider |
| `/label-account anthropic name Duc Nguyen` | Only the name |
| `/label-account anthropic email me@example.com` | Only the email |
| `/label-account anthropic-account-2 clear` | Forget both |

The name and email appear in `/login` (`Anthropic (account 2 · Work · me@company.com)`), `/switch-account`, `/usage`, `/pool` and the switch messages. You type them yourself: the package does not read them from the provider, so check the email on the sign-in page when you log in. Logging the **same** Claude account into two slots can make the provider revoke the older slot's token (`401 … has been revoked`).

### Usage

`/usage` checks every logged-in account at once:

```text
Usage (● = this session)

Anthropic
  anthropic · Personal
    5h session ██████████ 100% used · resets in 3h 14m  ← limit reached
    7d weekly  ██████░░░░  59% used · resets in 5d 21h
● anthropic-account-2 · Work · me@company.com
    5h session ████░░░░░░  44% used · resets in 4h 24m
    7d weekly  ██░░░░░░░░  17% used · resets in 2d 20h
  anthropic-account-3
    login expired or revoked (HTTP 401: …) → /login → "Anthropic (account 3)"

OpenAI Codex
  openai-codex · Plus · me@gmail.com
    5h session ░░░░░░░░░░   4% used · resets in 4h 11m
    7d weekly  ██░░░░░░░░  16% used · resets in 6d 4h
```

- Claude subscription logins: the 5-hour session and weekly windows, from the same endpoint Claude Code's `/usage` reads (`/api/oauth/usage`).
- Codex (ChatGPT) logins: the same windows plus the plan, from the endpoint Codex CLI reads (`/backend-api/wham/usage`).
- API keys are billed per token and have no plan windows; they are listed as such and never sent to a usage endpoint.
- A dead login (expired or revoked) is shown with the `/login` entry that renews it. Read-only requests, one per account; each token goes only to the provider that issued it.

From a shell: `pi -p "/usage"`.

## How it works

- Each extra account is its own Pi provider, cloned from the built-in one: own `/login` entry, own token in `auth.json`, own token refresh (all handled by Pi), and the same models under its own id (`anthropic-account-2/claude-opus-…`).
- The request step of every account (account 1 included) goes through the model's pool. Events are held back until the first content arrives, so a refused attempt is replaced by the next account without the session seeing it. Only the request step is replaced; models, logins and everything else stay Pi's.
- The session follows: once the run is over, the package selects the same model on the new account (`pi.setModel`), which Pi records in the session.
- Shared state, next to the settings: `multiple-account-cooldowns.json` (cooldowns) and `multiple-account-leases.json` (which session or agent uses which account; entries of closed or crashed Pi processes are ignored).
- Because the provider changes, Pi does not resend the previous account's thinking blocks, and the prompt cache starts again on the new account.
- An API-key account uses only its own stored key, never `ANTHROPIC_API_KEY` from the environment.

## Configuration (optional)

`~/.pi/agent/multiple-account.json` (or `$PI_CODING_AGENT_DIR/multiple-account.json`):

```json
{
  "accounts": {
    "anthropic":           { "name": "Personal", "email": "me@example.com" },
    "anthropic-account-2": { "name": "Work",     "email": "me@company.com" }
  },
  "families": ["anthropic", "openai-codex"],
  "pools": {
    "anthropic": { "default": true, "members": [{ "account": "anthropic-account-2", "priority": 1 }, { "account": "anthropic", "priority": 2 }] },
    "fable":     { "models": ["claude-fable-5-2"], "members": [{ "account": "anthropic-account-3", "priority": 1 }] }
  },
  "tools": { "anthropic_web_search": { "pool": "anthropic-search", "model": "claude-haiku-5-5", "maxSearches": 5 }, "codex_web_search": { "pool": "codex-search", "model": "gpt-5.6-luna" } },
  "fallbackCooldownMinutes": 5,
  "maxCooldownMinutes": 60
}
```

Every key is optional; the `/pool` and `/label-account` commands write this file for you.

- `accounts`: name and email of each account. (The 0.1 `"labels"` entries are still read, as names.)
- `families`: built-in providers that get extra accounts (default: `anthropic`, `openai-codex`).
- `pools`: pools you have edited. A pool not listed follows the logins. `default: true` takes every model of its provider that no other pool lists in `models`.
- `tools`: `anthropic_web_search` and `codex_web_search` → each tool's pool and model, or `false` (off). Anthropic supports `maxSearches`; Codex accepts the setting but its endpoint does not enforce it.
- `fallbackCooldownMinutes` / `maxCooldownMinutes`: cooldown after a limit without a time from the provider, doubling up to the maximum.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `/login` does not offer "Anthropic (account 2)" | The package is not loaded: `pi list`, then restart Pi. A warning at startup names a conflicting package (`pi-multi-account`, `pi-account-pools`): remove it |
| `401 … has been revoked` on an account | The same subscription was logged into two slots, or the login expired: `/login` → that account's entry again, with the right account |
| `/switch-account` is refused | Pi is working on a turn: wait, or press Esc first |
| `Your credit balance is too low to access the Anthropic API` | That API key has no credit: the account cools down for an hour and requests go to the next account of the pool. If it was the only one, the request fails with "usable again in 1h00m". After topping it up: `/pool reset <pool>` (or `/pool clear <account>`) |
| An account works again (topped up, limit over) but the session and the agents stay on the account they moved to | That is how it works (no automatic return). `/pool reset <pool>` puts them back on the pool's first account |
| Every request fails with "quota exceeded … on every account of pool" | All accounts of the pool are cooling down: `/pool` shows until when; `/pool clear` forgets cooldowns (it cannot reset the provider's limit) |
| A session moved to an API key and you did not want per-token billing | `/pool remove anthropic <api-key-account>` takes it out of the chat pool |
| `pi -p "/pool"` in Git Bash says something about `C:/Program Files/Git/pool` | Git Bash rewrites arguments starting with `/`. Use PowerShell, or type `//pool` |
| `models.json` settings (e.g. a custom `baseUrl`) are ignored for account 2 | They apply per provider id: add them for `anthropic-account-2` too |

## Limits

- `/model` lists the models once per logged-in account.
- Settings in `models.json` for the base provider (e.g. a custom `baseUrl`) do not apply to `anthropic-account-N`; add them for each account id.
- Extensions that call the provider themselves use whichever account they were written for, not the session's (and not the pool).
- The interactive menus (`/switch-account`, `/label-account` without arguments) have not been tested in an automated way (they need the TUI); the command paths with arguments are covered by `npm run e2e`.
- `/usage` relies on the providers' own usage endpoints; if a provider changes them, the affected account shows an error instead of numbers.
- Two Pi windows recording a cooldown at the same instant can lose one of the two writes; the next refused request records it again.
- Known issue: after a 429 from Anthropic, the cooldown uses the fallback (5 minutes) instead of the provider's `Retry-After`; the e2e check `account 2 cooling ~2 minutes` fails for this reason. Switching itself is not affected.
- Rotating several subscription accounts may break a provider's terms of service; check them yourself.

## Manual testing

See the shared [testing guide](https://github.com/NguyenTheMinhDuc2305/pi-subagent-package/blob/main/TESTING.md) for an isolated test configuration, manual switching, agents on accounts, and failover checks with a fake upstream (no real quota spent). The e2e suite passes except the known `Retry-After` check above (tested on Pi 1.6.0 and 1.7.0).

## Development

```bash
npm install
npm run check      # tsc --noEmit
npm test           # unit tests
npm run e2e        # real pi + fake accounts + fake upstream (no real account needed)
```

```
extensions/index.ts   Pi glue: account providers, routing through pools, commands, agents (pi.events)
src/slots.ts          account ids (anthropic, anthropic-account-2, …)                   (pure)
src/accounts.ts       account provider cloned from the built-in provider
src/pools.ts          pools: automatic ones, validation, which pool serves a model      (pure)
src/pool-edit.ts      /pool add|remove|priority|new|models|default|delete|tool           (pure)
src/pool-status.ts    /pool output                                                     (pure)
src/pick.ts           which account: failover order, agents' choice, next/prev          (pure)
src/router.ts         one request through a pool: hidden retries, cooldowns            (pure; upstream injected)
src/classify.ts       which errors move to the next account                             (pure)
src/cooldown.ts       cooldowns                                                         (pure; store injected)
src/leases.ts         who uses which account                                            (pure; store injected)
src/state-file.ts     shared JSON state files
src/search/           anthropic_web_search and codex_web_search
src/switch.ts         which account an argument means, names/emails                    (pure)
src/label.ts          /label-account arguments                                          (pure)
src/usage.ts          usage endpoints, parsing, /usage output                           (pure; fetch injected)
src/config.ts         multiple-account.json
src/format.ts         /switch-account list output                                      (pure)
scripts/e2e.mjs       end-to-end check
```

## License

MIT
