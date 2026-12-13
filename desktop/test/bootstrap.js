// Test hook bootstrap — injected into every page of a debug build when the app
// is started by scripts/desktop-test.mjs. It reports where it landed, relays
// errors and console output, proves the page is alive with a heartbeat, and
// runs whatever JavaScript the test sends.
//
// __CONTROLLER__ is replaced with the controller's address before injection.

(() => {
  if (window.__instbyteTest) return;
  window.__instbyteTest = true;

  const controller = __CONTROLLER__;
  // The main window is either the local splash page or the web UI served on
  // localhost; the settings window is a local page too.
  const label = location.protocol === "tauri:"
    ? (location.pathname.endsWith("settings.html") ? "settings" : "splash")
    : "main";

  const send = (path, body) =>
    fetch(controller + path, { method: "POST", body: JSON.stringify(body) }).catch(() => {});

  const text = value => {
    try {
      return typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };

  for (const level of ["log", "warn", "error"]) {
    const original = console[level].bind(console);
    console[level] = (...parts) => {
      original(...parts);
      send("/console", { label, level, text: parts.map(text).join(" ").slice(0, 2000) });
    };
  }
  window.addEventListener("error", event =>
    send("/console", {
      label,
      level: "window.onerror",
      text: `${text(event.message || event.error)} @ ${event.filename || ""}:${event.lineno || 0}`,
    }));
  window.addEventListener("unhandledrejection", event =>
    send("/console", { label, level: "unhandledrejection", text: text(event.reason && event.reason.stack || event.reason) }));

  setInterval(() => send("/beat", { label }), 500);

  // The largest pause between two ticks says how long the page was frozen.
  let last = performance.now();
  let worstGap = 0;
  setInterval(() => {
    const now = performance.now();
    worstGap = Math.max(worstGap, now - last - 500);
    last = now;
  }, 500);

  // Hello is said first, and waited for. Asked for a step before the
  // controller has heard this page, a new page is taken for the one it
  // replaced: it is handed what was meant for that one — or told, as that
  // one's waiter, that the run is over.
  (async function serve() {
    await send("/hello", {
      label,
      href: location.href,
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
    });
    while (true) {
      let step;
      try {
        const response = await fetch(`${controller}/next?label=${encodeURIComponent(label)}`);
        if (response.status === 204) return; // the test run is over
        if (response.status !== 200) throw new Error("HTTP " + response.status);
        step = await response.json();
      } catch {
        await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }

      let result;
      let error;
      try {
        result = await (0, eval)(step.code);
        void JSON.stringify(result); // results have to survive the trip back
      } catch (caught) {
        error = String((caught && caught.stack) || caught);
      }
      await send("/result", {
        id: step.id,
        result: result === undefined ? null : result,
        error,
        worstGap: Math.round(worstGap),
      });
    }
  })();
})();