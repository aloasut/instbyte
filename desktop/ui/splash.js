// Startup page of the main window. It stands in for the web UI while the
// server comes up, says what went wrong when it does not, and hands over to
// the UI at whatever address the server ended up on.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const card = document.getElementById("card");
const message = document.getElementById("message");
const retry = document.getElementById("retry");
const start = document.getElementById("start");

function render(status) {
  card.dataset.state = status.state;
  card.dataset.retrying = String(!!(status.retrying));

  if (status.state === "running") {
    location.replace(status.url);
    return;
  }

  if (status.state === "starting") {
    message.textContent = "正在启动服务…";
    return;
  }

  if (status.state === "stopped") {
    message.textContent = "服务已停止。其他设备现在无法访问。";
    return;
  }

  message.textContent = status.message;
}

async function refresh() {
  render(await invoke("get_server_status"));
}

listen("server-status", event => render(event.payload));

retry.addEventListener("click", () => invoke("start_server").then(render));
start.addEventListener("click", () => invoke("start_server").then(render));
document.getElementById("settings").addEventListener("click", () => invoke("open_settings"));

refresh();