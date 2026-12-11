"use strict";

/**
 * desktop/node/sidecar.js
 *
 * Entry point of the server process behind the desktop app. The app shell
 * starts the bundled Node runtime with this file and sets INSTBYTE_DATA,
 * INSTBYTE_UPLOADS and PORT in the environment.
 *
 * It is the same server as `npx instbyte`, plus what a long-lived child
 * process needs: a graceful SIGTERM, and a watchdog so the server never
 * outlives the app that owns it.
 */

const fs = require("fs");
const path = require("path");

const dataDir = process.env.INSTBYTE_DATA;

if (!dataDir) {
  console.error("INSTBYTE_DATA is not set — the desktop app must choose the data directory.");
  process.exit(2);
}

for (const dir of [dataDir, process.env.INSTBYTE_UPLOADS || path.join(dataDir, "uploads")]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// server/config.js reads instbyte.config.json from the working directory.
process.chdir(dataDir);
process.env.INSTBYTE_BOOT = "1";
process.env.INSTBYTE_DESKTOP = "1";

// SIGTERM and SIGINT are the server's own to handle (see its shutdown): it
// ends the live feed first, so the page in the app's window — always open —
// does not hold it up.
const { server, shutdown } = require("./server/server");

// If the desktop app dies, launchd re-parents this process to PID 1. A server
// nobody can reach from the UI should not keep holding the port.
setInterval(() => {
  if (process.ppid === 1) shutdown("parent exit");
}, 2000).unref();

server.on("error", err => {
  console.error("Server error:", err.message);
  process.exit(1);
});