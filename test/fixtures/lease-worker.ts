import { LeaseBook, emptyLeases, type LeaseState } from "../../src/leases.ts";
import { JsonFileStore } from "../../src/state-file.ts";

const [path, key] = process.argv.slice(2) as [string, string];
const book = new LeaseBook({ store: new JsonFileStore<LeaseState>(path, {
	version: 1, locked: true, empty: emptyLeases,
	parse: (raw) => ({ leases: raw.leases as LeaseState["leases"], last: raw.last as LeaseState["last"] }),
}) });
process.on("message", (command) => {
	try {
		if (command === "acquire") {
			const choice = book.acquire(key, key, [{ account: "a", priority: 1 }, { account: "b", priority: 2 }], {
				usable: () => {
					// Widen the race window: a selector outside the lock would see both accounts free.
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
					return true;
				},
				coolingUntil: () => undefined,
			}, key);
			process.send!({ event: "acquired", account: choice?.account });
		} else if (command === "finish") {
			book.hold(`${key}-main`, { account: key, pid: process.pid, kind: "main", label: key });
			book.touch([key, `${key}-main`]);
			book.forget(["unrelated"]);
			book.release(key, key);
			process.send!({ event: "finished" });
		} else if (command === "exit") process.exit(0);
	} catch (error) {
		process.send!({ event: "error", error: String(error) });
		process.exitCode = 1;
	}
});
process.send!({ event: "ready" });
