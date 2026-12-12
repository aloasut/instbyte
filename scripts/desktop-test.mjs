#!/usr/bin/env node
/**
 * scripts/desktop-test.mjs
 *
 * Drives the real app — the debug build, on this machine's WebKit — and
 * checks that it holds up. Builds nothing: run `npm run desktop:prepare` and
 * `cargo build` in src-tauri first (or simply `npm run desktop:dev` once).
 *
 *   npm run desktop:test                  every round
 *   node scripts/desktop-test.mjs smoke   one round
 *
 * Rounds live in desktop/test/*.mjs. Each one starts the app on a throwaway
 * HOME, so real settings and data are never touched. Windows appear on screen
 * while a round runs — they have to, to be real.
 *
 * No round runs while another Instbyte is open. The app keeps to one instance:
 * a launch of the test's own would only reach that one, and its server is not
 * a test's to touch — so the script stops before the first round and says so.
 */

import { crashReports, instbyteInUse, killLeftovers, removeTempHomes, roundFailed, summary, tempHomes } from "../desktop/test/harness.mjs";

const wanted = process.argv.slice(2);
const rounds = wanted.length ? wanted : ["smoke", "boundaries", "preview", "volume", "compose", "timeline", "lifecycle"];

// What a crashed round left of the debug build goes first.
killLeftovers();

const inUse = instbyteInUse();
if (inUse.length) {
  console.error("Not running: an Instbyte that is not this test's is open. Quit it first.");
  for (const proc of inUse) console.error("  " + proc.command);
  process.exit(2);
}

try {
  for (const name of rounds) {
    console.log(`\n── ${name} ──`);
    const began = Date.now();
    const round = await import(`../desktop/test/${name}.mjs`);
    try {
      await round.run();
    } catch (error) {
      // A round that threw rather than failing a check: say so, then go on —
      // the next one must not inherit what this one left running.
      roundFailed(`${name} — the round itself stopped`, error);
    } finally {
      // An app that crashed shows as checks that failed after it, one after
      // the other. The report says what happened; name it where it happened.
      let reports = [];
      try {
        reports = crashReports(began);
      } catch {
        /* a look: never in the way of the cleanup below */
      }
      if (reports.length) {
        console.log(`  (crash report${reports.length === 1 ? "" : "s"} written while the round ran, in ~/Library/Logs/DiagnosticReports: ${reports.join(", ")})`);
      }
      const stopped = killLeftovers();
      if (stopped) console.log(`  (stopped ${stopped} app process${stopped === 1 ? "" : "es"} the round left behind)`);
    }
  }
} finally {
  killLeftovers();
}

const failed = summary("Desktop tests");
if (failed) {
  // The server.log of a throwaway HOME often says what went wrong.
  console.log(`\nKept for a look — each has Library/Logs/com.instbyte.desktop/server.log:\n  ${tempHomes().join("\n  ")}`);
} else {
  const left = await removeTempHomes();
  if (left.length) console.log(`\nCould not remove: ${left.join(", ")}`);
}
process.exit(failed ? 1 : 0);