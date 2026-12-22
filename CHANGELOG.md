# Changelog

## [0.4.3]

- Fixed: account providers published only the family's **built-in** models (the package's own static copy of the built-in providers), so a model that exists only in Pi's dynamic catalog (models-store, e.g. `claude-opus-5-6`) was missing under `anthropic-account-N`, while `anthropic/claude-opus-5-6` existed. Agents acquired `anthropic-account-6/claude-opus-5-6` and failed with "Exact model not found". Account providers now list the family's **current** models from Pi's model registry on every lookup (built-ins as fallback before a session exists), and are re-registered once at the first session start so `/model` and `--list-models` show them too. Streaming, login and routing are unchanged.
- Tests: live catalog (incl. fallback and family filtering), and a real ModelRuntime resolving `account/<new model>` after the family catalog gains it.

## [0.4.2]

- Agent-run allocation ranks accounts by the number of **agent runs** on them first, then by all live leases (chat windows). Before, an idle chat window counted the same as a running agent, so on ties two agents could land on one account while other accounts only held a chat window (seen with three parallel Elf solvers). Main-session selection is unchanged.

## [0.4.1]

- Usage thresholds per window kind: `/label-account <account> threshold session <percent|off|default>` (5-hour windows) and `threshold weekly <percent|off|default>` (7-day windows, including model weeklies such as "7d Opus" / "7d Sonnet"). Config `accounts[id].usageThresholdSession` / `usageThresholdWeekly` (percent 1–100 or `"off"`; absent = inherit). `threshold <percent|off|default>` still sets the general value (`usageThreshold`), the fallback for both kinds; absent general = 85%. Invalid values are ignored as before.
- Window kind from the window name: hour windows (`5h session`) are session, day windows (`7d weekly`, `7d Opus`) are weekly; unrecognised kinds use the general threshold.
- Each applicable window is compared with the threshold of its kind; semantics are otherwise unchanged (checked at acquire for a new project; API keys have no windows; stale/unknown usage never blocks).
- Text: the refusal reason names the kind, e.g. `usage weekly 7d 72% ≥ 70%` (was `usage 7d weekly 72% at or over 70%`); the stable outer form `no account available yet in pool "<pool>" (<reason>); not started, retry in <N>s` is unchanged. `/label-account <account>` shows the effective session and weekly values with their source (set / from general / default); `/pool` and `/switch-account list` show `threshold session 90% · weekly 70%` when a kind value is set (`threshold 90%` when only the general value is).
- Tab completion: `threshold` → `session`, `weekly`, `off`, `default`; `threshold session|weekly` → `off`, `default`.
- Tests: parsing, classification, inheritance, per-kind block decisions (session over / weekly under and the reverse, kind off, model weeklies, unknown kinds), config read/write, display, and the real extension with a fake Pi (set/show, completion, lists, `/pool`, acquire refusal and grant).

## [0.4.0]

- **Upgrade note:** restart every Pi window after updating. Older windows ignore project limits, the queue and `/pool reset` follow-ups, and rewrite `multiple-account-leases.json` without the queue and reset fields. custom-pi-subagent-package 0.4.3+ sends the project directory; older versions fall back to the Pi process's cwd.
- Fixed release-lock contention leaving finished agents locally active: cleanup now runs in `finally`, and failed disk releases retain their PID/generation for safe retry, never heartbeat renewal. Reacquisition reconciles the pending release first, then reselects; retries cannot delete another owner's replacement lease or overwrite its affinity. Regression tests include failed release → lock recovery → resume and sticky cleanup.
- Persistent agents select and reserve at `multiple-account:acquire` for each new/resumed run: eligible free/least-occupied accounts first, previous-account affinity only on ties, then existing failover/priority order. (When every account is cooling, the run is now refused instead; see below.) No per-request rebalance; main-session startup/resume and sequential failover stay unchanged.
- Lease-only locked read/modify/replace makes selection and reservation atomic across processes; all lease writes share the lock. Duplicate acquire stays sticky; PID/generation ownership guards prevent foreign takeover and late heartbeat/release of replacement leases. Dead/stale occupants are excluded globally across pools.
- Bounded lock contention fails closed. Process-owned orphan locks are never stolen by age; conservative manual recovery is documented. Acquire failures remain pooled errors so subagents cannot silently bypass reservation.
- Tests cover run-boundary selection, ownership/idempotence, simultaneous processes and lost-update prevention, plus fake-upstream E2E sticky requests. Existing `Retry-After` E2E failure remains unrelated and unchanged.
- Per-account project limit: `/label-account <account> projects <n|off>` (`accounts[id].maxProjects`; default no limit). A project is the run's normalized project directory (acquire `project`, else the Pi process's cwd; case-insensitive on Windows); several agents of one project on one account count once; only live agent-run leases count (not idle main sessions). With limits in a pool, an account the project already occupies is chosen first. Applied only at acquire; running agents and mid-run failover are unchanged.
- Usage threshold (default 85%): `/label-account <account> threshold <percent|off|default>` (`accounts[id].usageThreshold`). A subscription account whose cached usage of any applicable window (5h, weekly, the model's own weekly) is at or over it takes no NEW project; a project already there may stay. API keys are exempt. Usage comes from a new shared cache `multiple-account-usage.json` (locked writes, timestamps, no tokens), refreshed in the background (entries older than 5 minutes, one refresher across processes, only while a window runs agents; `/usage` also fills it). Acquire never waits for it; usage older than 15 minutes or unreadable is unknown and never blocks.
- Exact cooldown for subscriptions: after a limit refusal, the account's usage is fetched asynchronously; when a window is full, the cooldown lasts until that window resets (the latest among full windows, weekly beats 5h). API keys and unreadable usage keep the existing cooldown.
- Refused acquire instead of a doomed run: when no account of the pool can take the project (limits, threshold, or every account cooling), the run is not started. Reply `{pooled:true, pool, error, wait:{kind, retryAfterSec, position?}}` with the stable text `no account available yet in pool "<pool>" (<reason>); not started, retry in <N>s`. Waiting projects form a FIFO per pool in the locked lease file (project, pool, enqueuedAt, pid, heartbeat, expiry): a retry keeps its place, the oldest gets a freed slot, a newer project cannot jump ahead, projects already holding a slot are not blocked, stale/dead waiters are dropped. Retry hint 30s, or until the first cooldown ends when all are cooling (5s–15min).
- `/pool reset <pool>` also bumps a shared reset counter: every Pi window whose main session's model uses that pool switches back to the pool's first logged-in account once, when idle (same model and thinking level; never mid-turn). Running agents finish on their account; their next run starts from priority again (subject to limits).
- `/pool` shows projects in use per account (`projects 1/2`), usage that keeps new projects away, configured thresholds and waiting projects; `/switch-account list` and `/label-account <account>` show the limits.
- An account in two chat pools (e.g. `fable` with a model list and the default `anthropic`) stays valid; occupancy and project counts are global per account. (An unreleased change that made chat pools disjoint was dropped.)
- Review fixes: the exact cooldown from a full usage window only ever moves a cooldown later (a longer Retry-After or another process's cooldown is kept, its reason unchanged). Lock release retries transient `EPERM`/`EBUSY`/`ENOTEMPTY`; a failed `owner.json` write removes the just-created lock; an unlock failure never replaces the mutate error, and after a saved write it is reported as such. Lease bookkeeping in the router's commit, at session start and on model changes is reported, never thrown (a served request never fails, session start always sets up its timers); the router also guards `onCommit`. The main-session lease of the same session in another live window is taken over instead of throwing. Queue fairness: entries record kind, model and usable accounts; free slots are kept only for older waiters blocked on slots for the same model whose accounts include a free one, never for cooling-blocked waiters (positions still count everyone).
- Old Pi processes without this version neither apply limits nor follow resets, and rewrite the lease file without the queue/reset counters: update every window together.
- Tests: allocation rules, queue persistence/stale waiters/no jumping, all-cooling message format, threshold with unknown/stale cache and API keys, reset-time cooldowns (weekly > 5h), one-time reset following, shared account in two pools, two-process race for the last project slot, usage-cache single refresher. E2E: exact cooldown from usage, limits/queue/all-cooling through `pi.events`, another window following `/pool reset`.

## [0.3.4]

- Fixed: an Anthropic API key without credit was not recognised. Anthropic reports it as `400 invalid_request_error` ("Your credit balance is too low to access the Anthropic API"), and every 400 was treated as a malformed request: no cooldown, no move to the next account, `/pool` showed the account as fine. It is billing now: the account cools down for an hour (every model) and the request moves to the next account of the pool; with no other account, the error says when it is tried again (custom-competition-package 0.3.14 waits for that instead of failing the step). Other 400s still pass through.
- Tests: classification (with and without a captured status, other 400s unchanged), router failover and the single-account error, e2e with a fake upstream answering 400 (move to the next account, `/pool` cooldown, `/pool reset` after topping up).

## [0.3.3]

- `/pool reset <pool>`: back to the pool's first account after it is usable again (topped up, limit over). Forgets the cooldowns of the pool's accounts, drops the account each of its agents remembered (they start by pool priority on their next run; an agent running now finishes its run first), and switches this session to the first logged-in account by priority. Other Pi windows' main sessions are listed, not changed.
- Tests: the remembered account and a running agent (unit); the main session and an agent of custom-pi-subagent-package going back after a reset (e2e with real Pi).

## [0.3.2]

- Add `codex_web_search` using ChatGPT OAuth and Codex Responses SSE, with cited results and pool failover. Automatic `codex-search` pool, `/pool tool` configuration and status; search tools are offered only to their matching model family with a logged-in eligible account. No credentials are stored by the search tools.
- Share only the appropriate tool definitions with in-process subagent sessions. Codex OAuth web search refuses overridden endpoints and incomplete streams.


## [0.3.1]

- Removed agent load balancing: keep the previous usable account even when shared; new agents select by pool priority. Agent failover now follows the same sequential pool order as the main session, not free/least-used accounts. Recovery of an earlier account does not move a session back.
- README marks load balancing as unresolved design (logic not yet settled); occupancy remains visible in `/pool` but no longer affects routing.
- Regression tests cover shared-account affinity, priority, cooldowns, pool changes and recovery without returning to the earlier account.
- Known issue unchanged: the Pi 1.6 Anthropic E2E reports a fallback ~5-minute cooldown instead of the simulated `Retry-After: 120`; that check still fails.

- Package renamed from `pi-multiple-account-package` to `custom-multi-account-package` (GitHub repository: `multi-account-package`). Commands, `multiple-account.json` and the `pi.events` channels used by custom-pi-subagent-package are unchanged.

## [0.3.0]

- Account pools. Every model belongs to one pool of accounts; by default one pool per provider with every login (subscriptions first, then API keys), following the logins until you edit it. `/pool` shows the pools, cooldowns and who uses which account; `/pool add|remove|priority|new|models|default|delete|tool|clear` edit them (validated, saved in `multiple-account.json`).
- Automatic `switch-account next`: when a request is refused for a limit, billing, an expired or revoked login, or model access (429/402/401/403/404), it is sent again on the next account of the model's pool (cooling accounts skipped) without showing the error, and the session stays on that account. Provider-side errors (5xx, 529) are not switched. When every account is refused, one error lists each account and when it is usable again.
- Cooldowns and account use are shared by every Pi window and agent on the machine (`multiple-account-cooldowns.json`, `multiple-account-leases.json`).
- `/switch-account next|prev` follow the model's pool and skip accounts cooling down.
- Agents (pi-subagent-package): accounts per run from the model's pool through `pi.events` (`multiple-account:acquire|release|pool-of|switched`): the agent's previous account when free, else a free one, else the least used; agents switch accounts the same way.
- `anthropic_web_search` tool (moved from pi-account-pools): Anthropic web search on the API keys of pool `anthropic-search` only; offered to the model only while that pool has a logged-in account.
- Warning when pi-account-pools is loaded too.

## [0.2.1]

- Fixed: a name or email set with `/label-account` in one session did not show up in other open sessions until they restarted. Every session now re-reads `multiple-account.json` when it changes (checked every few seconds, on each prompt and at the start of each command), including the `/login` entry names.
- e2e: an already-open session (RPC mode) sees a name set by another session.

## [0.2.0]

- `/usage`: 5-hour and weekly plan usage of every logged-in account (Claude subscription and Codex logins), with reset times, the account in use, "limit reached", API keys marked as per-token, and expired/revoked logins shown with the /login entry that renews them.
- `/label-account`: note each account's name and email (menu, or `/label-account <account> <name> [email]`, `name …`, `email …`, `clear`). Shown in /login, /switch-account and /usage; `/switch-account` also accepts a name or email.
- Removed the footer line (`account: … (2/3)`).
- Settings: `"accounts": { "<id>": { "name", "email" } }`; the 0.1 `"labels"` are still read as names. `/switch-account label` still works.

## [0.1.0]

- Extra login slots per provider, named like pi-multi-account: `/login` offers "Anthropic (account 2)", "OpenAI Codex (account 2)", …; each account is its own provider (`anthropic-account-2`) with its own token and the provider's models. One free entry is always offered; new logins are picked up within a few seconds.
- `/switch-account`: menu of the logged-in accounts of the current provider, or `/switch-account <account | number | label | next | prev>`. Keeps the model and the thinking level; refused while a turn is running. `/switch-account list` and `/switch-account label <account> [text]`.
- Footer shows the account in use when a provider has several logged in.
- Warning at startup when pi-multi-account is also loaded (same provider ids).
- Unit tests and `npm run e2e` (real Pi, fake accounts, fake Anthropic upstream).
