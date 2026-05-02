// background.js — Co-opStreams service worker
// ---- Streamer config — set this before distributing the extension ----
"use strict";

const DEFAULT_CONFIG = {
  wsUrl: "wss://co-opstreams-server.onrender.com",
};

// Always overwrite storage with the current DEFAULT_CONFIG on every install/update/reload.
// This ensures any code change to DEFAULT_CONFIG is immediately picked up.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.set(DEFAULT_CONFIG);
});

// Respond to config requests from the content script — always use DEFAULT_CONFIG directly
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "getConfig") {
    sendResponse({ ...DEFAULT_CONFIG });
    return true;
  }
});
