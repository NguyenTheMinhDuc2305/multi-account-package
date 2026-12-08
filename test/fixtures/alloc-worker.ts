/** Child process for the queue concurrency test: one project acquiring the single slot of account "a". */
import { emptyLeases, LeaseBook, type LeaseState, parseLeaseState } from "../../src/leases.ts";
import { JsonFileStore } from "../../src/state-file.ts";

const [path, project] = process.argv.slice(2) as [string, string];
const book = new LeaseBook({ store: new JsonFileStore<LeaseState>(path, { version: 1, locked: true, lockTimeoutMs: 5000, empty: emptyLeases, parse: parseLeaseState }) });
let key: string | undefined;
let round = 0;
process.on("message", (command) => {
	try {
		if (command === "acquire") {
			key = `${project}-${round++}`;
			const got = book.acquire(key, project, [{ account: "a", priority: 1 }], {
				usable: () => {
					// Widen the race window: a selector outside the lock would see the slot free in both.
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
					return true;
				},
				coolingUntil: () => undefined,
			}, project, process.pid, { pool: "anthropic", project, maxProjects: () => 1 });
			process.send!({ event: "acquired", project, account: got?.account, wait: got?.wait });
		} else if (command === "release") {
			if (key) book.release(key, project);
			process.send!({ event: "released" });
		}
	} catch (error) {
		process.send!({ event: "error", error: String(error) });
	}
});
process.send!({ event: "ready" });
