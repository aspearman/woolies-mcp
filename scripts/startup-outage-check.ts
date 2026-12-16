/**
 * Guards start-up against a Woolworths outage.
 *
 * When the site answers the start-up account check with an error (an outage page, or the edge
 * refusing with Access Denied), the server must still start: exiting turned every outage into a
 * restart loop that took the catalogue tools down too. A signed-out answer is not an error and is
 * still reported as before.
 *
 * Driven against a stubbed API, so this runs offline.
 *
 * Run with `npm run check:startup-outage`.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, restoreStoredSession } from "../src/session-store.js";
import type { WoolworthsApi } from "../src/woolworths/api.js";

const failures: string[] = [];

function check(description: string, passed: boolean, detail: string): void {
  console.log(`  [${passed ? "PASS" : "FAIL"}] ${description}: ${detail}`);
  if (!passed) failures.push(description);
}

const outage = new Error("CustomerCart failed with HTTP 500: <HTML><HEAD>\n<TITLE>Access Denied");

function stubApi(behaviour: "throws" | "signedOut"): {
  api: WoolworthsApi;
  imported: () => number;
} {
  let imported = 0;
  const answer = (): Promise<{ usable: boolean }> =>
    behaviour === "throws" ? Promise.reject(outage) : Promise.resolve({ usable: false });
  const api = {
    autoSignInStatus: () => Promise.resolve({ state: "ready" }),
    checkAccountAccess: answer,
    importSession: () => {
      imported += 1;
      return answer();
    },
  } as unknown as WoolworthsApi;
  return { api, imported: () => imported };
}

/** Runs a restore and reports whether it resolved, and whether it tried to exit the process. */
async function restore(api: WoolworthsApi, store: SessionStore): Promise<string> {
  const realExit = process.exit.bind(process);
  const state = { exited: false };
  process.exit = (): never => {
    state.exited = true;
    throw new Error("process.exit called");
  };
  try {
    await restoreStoredSession(api, store, "check");
    return state.exited ? "exited" : "started";
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return state.exited ? "exited" : `threw: ${message.split("\n", 1)[0] ?? ""}`;
  } finally {
    process.exit = realExit;
  }
}

const dir = await mkdtemp(join(tmpdir(), "woolies-startup-"));
try {
  const storedPath = join(dir, "session.json");
  await writeFile(
    storedPath,
    JSON.stringify({
      cookies: [{ setCookie: "cw-a=1; Path=/", url: "https://www.woolworths.co.nz/" }],
    }),
  );
  const stored = new SessionStore(storedPath);
  const empty = new SessionStore(join(dir, "missing.json"));

  console.log("Start-up during a Woolworths outage");
  {
    const { api, imported } = stubApi("throws");
    const outcome = await restore(api, stored);
    check("stored session, site erroring", outcome === "started", outcome);
    check(
      "the stored session is still handed to the API",
      imported() === 1,
      `${imported()} import(s)`,
    );
  }
  {
    const { api } = stubApi("throws");
    const outcome = await restore(api, empty);
    check("no stored session, credentials, site erroring", outcome === "started", outcome);
  }

  console.log("Start-up while signed out");
  {
    const { api } = stubApi("signedOut");
    const outcome = await restore(api, stored);
    check("stored session refused as signed out", outcome === "started", outcome);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("\nAll start-up checks passed.");
