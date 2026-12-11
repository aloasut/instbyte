// Settings window. It talks to the shell with `invoke`: everything it shows
// comes from one `get_state` snapshot, and the status bar follows
// `server-status` events so it stays current while the server restarts.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = id => document.getElementById(id);

const DEFAULT_ICE = [{ urls: "stun:stun.l.google.com:19302" }];
const DEFAULT_COLOR = "#111827";
const RETENTION_OPTIONS = [["24h", "24 小时"], ["72h", "3 天"], ["168h", "7 天"], ["720h", "30 天"], ["never", "永不"]];
const SIZE_OPTIONS = [["100MB", "100 MB"], ["500MB", "500 MB"], ["2GB", "2 GB"], ["5GB", "5 GB"], ["10GB", "10 GB"]];

let state = null; // last snapshot from the shell
let config = null; // working copy of instbyte.config.json
let previewStamp = 0; // cache-buster for the logo served by the running server

/* ── helpers ─────────────────────────────────────────────────────────── */

async function call(name, args) {
  try {
    return await invoke(name, args);
  } catch (error) {
    throw typeof error === "string" ? error : (error && error.message) || String(error);
  }
}

async function run(work, errorId) {
  try {
    await work();
  } catch (error) {
    if (errorId) {
      const box = $(errorId);
      box.textContent = error;
      box.hidden = false;
      return;
    }
    toast(error, "error");
  }
}

let toastTimer = null;
function toast(text, kind = "info") {
  const box = $("toast");
  box.textContent = text;
  box.dataset.kind = kind;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, kind === "error" ? 7000 : 2800);
}

function getPath(keys) {
  let value = config;
  for (const key of keys) {
    if (value === null || typeof value !== "object") return undefined;
    value = value[key];
  }
  return value;
}

function setPath(keys, value) {
  let value_ = config;
  for (const key of keys.slice(0, -1)) {
    if (value_[key] === null || typeof value_[key] !== "object") value_[key] = {};
    value_ = value_[key];
  }
  value_[keys[keys.length - 1]] = value;
}

// A <select> with fixed choices, which still shows a custom current value.
function fillSelect(select, options, current) {
  select.textContent = "";
  const known = options.some(([value]) => value === current);
  for (const [value, label] of options) {
    select.add(new Option(label, value, false, value === current));
  }
  if (!known && current !== undefined && current !== null) {
    select.add(new Option(`当前值：${current}`, String(current), false, true));
  }
}

function currentTab() {
  const tab = location.hash.slice(1);
  return document.querySelector(`[data-panel="${tab}"]`) ? tab : "general";
}

function showTab(name) {
  for (const button of $("tabs").querySelectorAll("button")) {
    button.classList.toggle("active", button.dataset.tab === name);
  }
  for (const panel of document.querySelectorAll("[data-panel]")) {
    panel.hidden = panel.dataset.panel !== name;
  }
}

function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/* ── welcome (first run) ─────────────────────────────────────────────── */

function renderWelcome() {
  $("welcome").hidden = false;
  $("app").hidden = true;
  $("welcome-dir").value = state.suggestedDataDir || "";
  $("welcome-port").value = state.settings.port;
  $("welcome-login").checked = state.settings.openOnLogin;
}

$("welcome-pick").addEventListener("click", () => run(async () => {
  const picked = await call("pick_folder", { start: $("welcome-dir").value || null });
  if (picked) $("welcome-dir").value = picked;
}, "welcome-error"));

$("welcome-start").addEventListener("click", () => run(async () => {
  const dir = $("welcome-dir").value.trim();
  const port = Number($("welcome-port").value);
  if (!dir) throw "请先选择数据目录。";
  if (!validPort(port)) throw "端口需要在 1 到 65535 之间。";

  // Save the port first: switching the directory may bring a server back.
  state = await call("save_settings", {
    settings: { ...state.settings, port, openOnLogin: $("welcome-login").checked },
  });
  // The data directory is set through its own command: it creates the folder
  // and checks it is writable before anything is started.
  state = await call("change_data_dir", { newDir: dir, migrate: false });
  await call("finish_setup");
}, "welcome-error"));

/* ── settings ────────────────────────────────────────────────────────── */

function fillGeneral() {
  $("port").value = state.settings.port;
  $("open-on-login").checked = state.settings.openOnLogin;
  $("keep-running").checked = state.settings.keepRunningAfterClose;
  $("open-browser").checked = state.settings.openBrowserOnStart;
  $("reveal-downloads").checked = state.settings.revealDownloads;
  $("data-dir").textContent = state.settings.dataDir || "—";
  $("config-path").textContent = state.configPath || "尚未创建，保存共享设置后生成";
  $("about-app").textContent = state.appVersion;
  $("about-node").textContent = state.nodeVersion;
}

function fillConfig() {
  config = JSON.parse(JSON.stringify(state.config));

  const broken = !!state.configError;
  $("config-error").hidden = !broken;
  $("config-error").textContent = broken
    ? `instbyte.config.json 无法读取：${state.configError}\n为避免覆盖原文件，共享设置暂不可修改。请在「高级 → 编辑原始 JSON」里修正。`
    : "";
  // The raw editor stays available: it is how a broken file gets repaired.
  for (const id of ["save-sharing", "save-branding", "logo-pick", "logo-reset"]) {
    $(id).disabled = broken;
  }
  if (broken) {
    $("raw").value = state.configRaw || "";
    return;
  }

  $("passphrase").value = getPath(["auth", "passphrase"]) ?? "";
  fillSelect($("retention"), RETENTION_OPTIONS, getPath(["storage", "retention"]) ?? "24h");
  fillSelect($("max-size"), SIZE_OPTIONS, getPath(["storage", "maxFileSize"]) ?? "2GB");
  $("app-name").value = getPath(["branding", "appName"]) ?? "Instbyte";

  const color = getPath(["branding", "primaryColor"]);
  const colorText = typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_COLOR;
  $("primary-color").value = colorText;
  $("primary-color-text").value = colorText;

  const ice = getPath(["broadcast", "iceServers"]);
  $("ice").value = JSON.stringify(Array.isArray(ice) ? ice : DEFAULT_ICE, null, 2);

  renderLogoPreview();
}

function renderLogoPreview() {
  const preview = $("logo-preview");
  const running = state && state.status.state === "running";
  const custom = getPath(["branding", "logoPath"]);

  if (custom && preview.dataset.custom) {
    preview.src = preview.dataset.custom; // just picked: shown from a data URL
  } else if (running) {
    preview.dataset.custom = "";
    preview.src = `http://localhost:${state.status.port}/logo-dynamic.png?t=${previewStamp++}`;
  } else {
    preview.removeAttribute("src");
  }
  preview.alt = custom ? "自定义 Logo" : "默认 Logo";
}

function renderStatus(status) {
  $("status-dot").dataset.state = status.state;
  $("status-text").textContent = {
    starting: "正在启动…",
    running: "运行中",
    stopped: "已停止",
    failed: status.message,
  }[status.state];

  const running = status.state === "running";
  const busy = status.state === "starting" || !!status.retrying;
  $("address").value = running ? (status.lanUrl || status.url) : "";
  $("copy").disabled = !running;
  $("browser").disabled = !running;
  $("restart").disabled = busy;
  $("toggle").disabled = busy;
  $("toggle").textContent = running ? "停止服务" : "启动服务";
  renderLogoPreview();
}

function render() {
  if (state.firstRun) {
    renderWelcome();
    return;
  }
  $("welcome").hidden = true;
  $("app").hidden = false;
  fillGeneral();
  fillConfig();
  renderStatus(state.status);
}

/* ── status bar ──────────────────────────────────────────────────────── */

$("copy").addEventListener("click", () => run(async () => {
  await call("copy_text", { text: $("address").value });
  toast("已复制访问地址");
}));

$("browser").addEventListener("click", () => run(() => call("open_in_browser")));
$("restart").addEventListener("click", () => run(async () => {
  await call("restart_server");
  toast("正在重启服务…");
}));
$("toggle").addEventListener("click", () => run(() => call(
  state.status.state === "running" ? "stop_server" : "start_server",
)));

/* ── general ─────────────────────────────────────────────────────────── */

$("save-general").addEventListener("click", () => run(async () => {
  const port = Number($("port").value);
  if (!validPort(port)) throw "端口需要在 1 到 65535 之间。";

  const portChanged = port !== state.settings.port;
  state = await call("save_settings", {
    settings: {
      ...state.settings,
      port,
      openOnLogin: $("open-on-login").checked,
      keepRunningAfterClose: $("keep-running").checked,
      openBrowserOnStart: $("open-browser").checked,
      revealDownloads: $("reveal-downloads").checked,
    },
  });
  fillGeneral();
  toast(portChanged ? "已保存。新的端口在重启服务后生效。" : "已保存。");
}));

for (const [id, target] of [
  ["reveal-data", "data"], ["reveal-uploads", "uploads"], ["reveal-config", "config"], ["reveal-logs", "logs"],
]) {
  $(id).addEventListener("click", () => run(() => call("reveal", { target })));
}

$("dir-change").addEventListener("click", () => {
  $("dir-new").value = state.settings.dataDir || "";
  $("dir-migrate-yes").checked = true;
  $("dir-form").hidden = false;
});

$("dir-cancel").addEventListener("click", () => { $("dir-form").hidden = true; });

$("dir-pick").addEventListener("click", () => run(async () => {
  const picked = await call("pick_folder", { start: $("dir-new").value || null });
  if (picked) $("dir-new").value = picked;
}));

$("dir-apply").addEventListener("click", () => run(async () => {
  const newDir = $("dir-new").value.trim();
  if (!newDir) throw "请先选择新的数据目录。";
  const migrate = $('input[name="dir-migrate"]:checked').value === "yes";

  toast("正在切换数据目录…");
  state = await call("change_data_dir", { newDir, migrate });
  $("dir-form").hidden = true;
  fillGeneral();
  fillConfig();
  toast("数据目录已切换，服务正在重启…");
}));

$("log-box").addEventListener("toggle", () => run(async () => {
  if (!$("log-box").open) return;
  $("log").textContent = (await call("read_log", { lines: 300 })).join("\n") || "（还没有日志）";
}));

/* ── sharing / branding / advanced: instbyte.config.json ─────────────── */

function readSharing() {
  setPath(["auth", "passphrase"], $("passphrase").value);
  setPath(["storage", "retention"], $("retention").value);
  setPath(["storage", "maxFileSize"], $("max-size").value);
}

function readBranding() {
  const color = $("primary-color-text").value.trim();
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw "主色需要是 #RRGGBB 格式，例如 #7c3aed。";
  setPath(["branding", "appName"], $("app-name").value.trim() || "Instbyte");
  setPath(["branding", "primaryColor"], color.toLowerCase());
}

function readAdvanced() {
  let servers;
  try {
    servers = JSON.parse($("ice").value);
  } catch {
    throw "ICE 服务器不是合法的 JSON。";
  }
  if (!Array.isArray(servers)) throw "ICE 服务器必须是一个数组；写成 [] 表示纯局域网。";
  setPath(["broadcast", "iceServers"], servers);
}

async function saveConfigAndRestart() {
  // The server reads instbyte.config.json once, at start.
  state = await call("save_config", { config });
  await call("restart_server");
  fillConfig();
  toast("已保存，正在重启服务…");
}

$("save-sharing").addEventListener("click", () => run(async () => {
  readSharing();
  await saveConfigAndRestart();
}));

$("save-branding").addEventListener("click", () => run(async () => {
  readBranding();
  await saveConfigAndRestart();
}));

$("save-advanced").addEventListener("click", () => run(async () => {
  if ($("raw-box").open) {
    // The raw editor wins when it is open: what is on screen is what gets saved.
    let parsed;
    try {
      parsed = JSON.parse($("raw").value);
    } catch (error) {
      throw `JSON 无法解析：${error.message}`;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw "配置的顶层必须是一个 JSON 对象。";
    }
    config = parsed;
  } else {
    readAdvanced();
  }
  await saveConfigAndRestart();
}));

$("primary-color").addEventListener("input", () => { $("primary-color-text").value = $("primary-color").value; });
$("primary-color-text").addEventListener("input", () => {
  if (/^#[0-9a-f]{6}$/i.test($("primary-color-text").value)) $("primary-color").value = $("primary-color-text").value;
});

$("logo-pick").addEventListener("click", () => run(async () => {
  const pick = await call("choose_logo");
  if (!pick) return;
  setPath(["branding", "logoPath"], pick.relPath);
  setPath(["branding", "faviconPath"], "");
  $("logo-preview").dataset.custom = pick.preview || "";
  $("logo-preview").alt = "新选择的 Logo";
  renderLogoPreview();
  toast("已选择 Logo，保存并重启服务后生效");
}));

$("logo-reset").addEventListener("click", () => {
  setPath(["branding", "logoPath"], "");
  setPath(["branding", "faviconPath"], "");
  $("logo-preview").dataset.custom = "";
  renderLogoPreview();
});

$("ice-default").addEventListener("click", () => { $("ice").value = JSON.stringify(DEFAULT_ICE, null, 2); });
$("ice-lan").addEventListener("click", () => { $("ice").value = "[]"; });

$("raw-box").addEventListener("toggle", () => {
  if ($("raw-box").open && !state.configError) $("raw").value = JSON.stringify(config, null, 2);
});

/* ── about ───────────────────────────────────────────────────────────── */

for (const [id, url] of [
  ["link-project", "https://github.com/mohitgauniyal/instbyte"],
  ["link-node", "https://nodejs.org"],
]) {
  $(id).addEventListener("click", () => run(() => call("open_link", { url })));
}

/* ── wiring ──────────────────────────────────────────────────────────── */

$("tabs").addEventListener("click", event => {
  const button = event.target.closest("button");
  if (button) showTab(button.dataset.tab);
});
window.addEventListener("hashchange", () => showTab(currentTab()));

listen("server-status", ({ payload }) => {
  if (!state || state.firstRun) return;
  state.status = payload;
  renderStatus(payload);
});

showTab(currentTab());

(async () => {
  try {
    state = await call("get_state");
    render();
  } catch (error) {
    document.body.textContent = `无法读取应用状态：${error}`;
  }
})();