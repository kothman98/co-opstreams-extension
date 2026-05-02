// options.js — Co-opStreams settings page
"use strict";

// Show version from manifest
const manifest = chrome.runtime.getManifest();
const verEl = document.getElementById("version");
if (verEl) verEl.textContent = `v${manifest.version}`;

// Probe the control server and show connected/disconnected
chrome.storage.sync.get(["wsUrl"], (stored) => {
  const wsUrl = stored.wsUrl;
  if (!wsUrl) return setStatus(false, "No server configured");

  const httpUrl = wsUrl.replace(/^ws:\/\//i, "http://").replace(/^wss:\/\//i, "https://");
  const t0 = performance.now();
  fetch(`${httpUrl}/health`, { cache: "no-store" })
    .then((r) => {
      const ping = Math.round(performance.now() - t0);
      return r.ok ? r.json().then(() => ping) : Promise.reject(r.status);
    })
    .then((ping) => setStatus(true, "Connected", `${ping} ms`))
    .catch(() => setStatus(false, "Cannot reach server", null));
});

function setStatus(ok, text, ping) {
  const dot = document.getElementById("status-dot");
  const label = document.getElementById("status-text");
  const pingEl = document.getElementById("status-ping");
  if (dot) dot.style.background = ok ? "#00c853" : "#f44336";
  if (label) label.textContent = text;
  if (pingEl) pingEl.textContent = ping ? ping : "";
}
