/**
 * /pool reset in one Pi window, followed by every other window (pure decision; index.ts acts).
 *
 * /pool reset <pool> bumps a shared generation per pool (lease file). Each window remembers the
 * generations it has seen (from its start: earlier resets are not replayed). A newer generation of
 * the pool its main session's model routes to switches that session back to the pool's first
 * logged-in account ONCE, and only while Pi is idle (otherwise it waits for the next check).
 * Other pools are just marked seen.
 */

export type ResetAction = { pool: string; generation: number; action: "switch" | "wait" | "skip" };

export function followResets(
	seen: Readonly<Record<string, number>>,
	current: Readonly<Record<string, number>>,
	mainPool: string | undefined,
	idle: boolean,
): { actions: ResetAction[]; seen: Record<string, number> } {
	const next: Record<string, number> = { ...seen };
	const actions: ResetAction[] = [];
	for (const pool of Object.keys(seen)) if (!(pool in current)) next[pool] = 0; // file rewritten: resync
	for (const [pool, generation] of Object.entries(current)) {
		const before = seen[pool] ?? 0;
		if (generation < before) {
			next[pool] = generation; // the file was rewritten (e.g. by an older version): resync
			continue;
		}
		if (generation === before) continue;
		if (pool !== mainPool) {
			actions.push({ pool, generation, action: "skip" });
			next[pool] = generation;
		} else if (idle) {
			actions.push({ pool, generation, action: "switch" });
			next[pool] = generation;
		} else {
			actions.push({ pool, generation, action: "wait" });
		}
	}
	return { actions, seen: next };
}
