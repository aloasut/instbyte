// Test-only. Loaded with `node -r desktop/test/faults.cjs server/server.js` by
// the boundary round, to make the server throw where no handler can catch it:
//
//   kill -USR2 <pid>    an uncaught exception, ten milliseconds later
//
// The server has no handler of its own for SIGUSR2.
"use strict";

process.on("SIGUSR2", () => {
  setTimeout(() => {
    throw new Error("injected fault");
  }, 10);
});