// content.js — Co-opStreams content script
"use strict";

(function () {
  // ---- State ----
  let config = null;
  let playerContainer = null;
  let iframe = null;
  let hud = null;
  let ws = null;
  let reconnectTimeout = null;
  let reconnectDelay = 1000;
  let turnTickInterval = null;
  let playerObserver = null;
  let navCheckInterval = null;
  let lastPathname = window.location.pathname;
  let currentTimeLeft = 0;
  let maxTurnDuration = 30;
  let injected = false;

  // ---- Bootstrap ----
  chrome.runtime.sendMessage({ type: "getConfig" }, (localCfg) => {
    if (chrome.runtime.lastError) return;
    fetchServerConfig(localCfg.wsUrl)
      .then((serverCfg) => {
        config = { ...localCfg, ...serverCfg };
        checkAndActivate();
        navCheckInterval = setInterval(onNavCheck, 1000);
      })
      .catch(() => {
        // Server unreachable — still start nav polling so we retry on navigation
        config = { ...localCfg };
        navCheckInterval = setInterval(onNavCheck, 1000);
      });
  });

  // Convert ws(s):// → http(s):// and fetch /config from the control server
  function fetchServerConfig(wsUrl) {
    const httpUrl = wsUrl.replace(/^ws:\/\//i, "http://").replace(/^wss:\/\//i, "https://");
    return fetch(`${httpUrl}/config`, { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      });
  }

  // ---- SPA Navigation Guard ----
  function onNavCheck() {
    const current = window.location.pathname;
    if (current === lastPathname) return;
    lastPathname = current;
    if (isOnTargetChannel()) {
      if (!injected) checkAndActivate();
    } else {
      teardown();
    }
  }

  // Extract the channel name from a Twitch pathname, returning null for
  // known non-channel top-level paths (directory, videos, settings, etc.)
  function getChannelFromPath(pathname) {
    const segments = pathname.split("/").filter(Boolean);
    if (!segments.length) return null;
    const NON_CHANNEL = new Set([
      "videos", "directory", "search", "subscriptions", "following",
      "friends", "drops", "settings", "moderator", "turbo", "wallet",
      "payments", "bits", "charity", "prime", "store",
    ]);
    return NON_CHANNEL.has(segments[0]) ? null : segments[0].toLowerCase();
  }

  function isOnTargetChannel() {
    if (!config || !config.channel) return false;
    const channel = getChannelFromPath(window.location.pathname);
    return channel === config.channel.toLowerCase();
  }

  // ---- Player Detection ----
  function checkAndActivate() {
    if (!isOnTargetChannel() || injected) return;
    const found = findPlayerContainer();
    if (found) {
      inject(found);
    } else {
      observeForPlayer();
    }
  }

  // Try several known Twitch player container selectors (Twitch may change these)
  function findPlayerContainer() {
    return (
      document.querySelector(".video-player__container") ||
      document.querySelector("[data-a-target='video-player']") ||
      document.querySelector(".video-player") ||
      null
    );
  }

  function observeForPlayer() {
    if (playerObserver) return;
    playerObserver = new MutationObserver(() => {
      if (!isOnTargetChannel()) {
        playerObserver.disconnect();
        playerObserver = null;
        return;
      }
      const found = findPlayerContainer();
      if (found) {
        playerObserver.disconnect();
        playerObserver = null;
        inject(found);
      }
    });
    playerObserver.observe(document.body, { childList: true, subtree: true });
  }

  // ---- Injection ----
  function inject(container) {
    if (injected) return;
    injected = true;
    playerContainer = container;

    // Ensure the container can be a positioning context for absolute children
    const computed = getComputedStyle(container);
    if (computed.position === "static") container.style.position = "relative";

    // Hide native <video> elements — keep the container visible so it retains
    // its dimensions (which our iframe inherits via width/height 100%)
    container.querySelectorAll("video").forEach((v) => {
      v.style.visibility = "hidden";
    });

    // Inject iframe — covers the container exactly via absolute 100%x100%
    iframe = document.createElement("iframe");
    iframe.id = "coopstreams-frame";
    iframe.src = config.streamUrl;
    iframe.allow = "autoplay; fullscreen; gamepad; pointer-lock";
    iframe.sandbox = "allow-scripts allow-same-origin allow-forms allow-pointer-lock";
    iframe.style.cssText =
      "position:absolute;top:0;left:0;width:100%;height:100%;border:none;z-index:9000;background:#000;";
    container.appendChild(iframe);

    // Inject HUD overlay above the iframe (z-index 9001)
    hud = buildHud();
    container.appendChild(hud);

    connectWebSocket();
  }

  // ---- Username Detection ----
  function getUsername() {
    try {
      // Twitch stores the logged-in user's name in data-a-user on the user menu
      const userEl = document.querySelector("[data-a-user]");
      if (userEl) return userEl.getAttribute("data-a-user");

      // Fallback: nav avatar image alt attribute
      const avatar = document.querySelector(".top-nav__menu img[alt]");
      if (avatar) {
        const alt = avatar.getAttribute("alt");
        if (alt && alt !== "Twitch") return alt;
      }
    } catch (_) {
      // Swallow any unexpected DOM errors
    }
    return "anonymous";
  }

  // ---- WebSocket ----
  function connectWebSocket() {
    clearTimeout(reconnectTimeout);
    if (ws) {
      ws.onopen = ws.onclose = ws.onmessage = ws.onerror = null;
      try { ws.close(); } catch (_) { /* ignore */ }
      ws = null;
    }

    let socket;
    try {
      socket = new WebSocket(config.wsUrl);
    } catch (_) {
      scheduleReconnect();
      return;
    }
    ws = socket;

    ws.onopen = () => {
      reconnectDelay = 1000; // reset backoff on successful connect
      ws.send(JSON.stringify({ type: "browser", username: getUsername() }));
    };

    ws.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      handleMessage(data);
    };

    ws.onclose = () => {
      ws = null;
      if (injected) scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose fires immediately after onerror — reconnect handled there
    };
  }

  function scheduleReconnect() {
    reconnectTimeout = setTimeout(() => {
      if (injected) connectWebSocket();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  }

  // ---- Message Handling ----
  function handleMessage(data) {
    // Backward-compat: bare {control: bool} from existing control-server.js
    if (typeof data.control === "boolean") {
      setInputEnabled(data.control);
      if (data.control) {
        showYourTurnBanner();
      } else {
        hideYourTurnBanner();
      }
    }

    // Extended turn info broadcast
    if (data.type === "turnInfo") {
      currentTimeLeft = typeof data.timeLeft === "number" ? data.timeLeft : 0;
      if (currentTimeLeft > maxTurnDuration) maxTurnDuration = currentTimeLeft;
      updateHudInfo(data.controller, currentTimeLeft, data.queuePos);
      startLocalTick();
    }
  }

  // ---- Input Control ----
  function setInputEnabled(enabled) {
    if (!iframe || !iframe.contentWindow) return;
    try {
      // Restrict postMessage to the stream's origin for security
      const targetOrigin = new URL(config.streamUrl).origin;
      iframe.contentWindow.postMessage({ inputEnabled: Boolean(enabled) }, targetOrigin);
    } catch (_) {
      // URL parse error or cross-origin guard — ignore
    }
  }

  // ---- HUD ----
  function buildHud() {
    const el = document.createElement("div");
    el.id = "coopstreams-hud";

    // "YOUR TURN" banner — shown when the viewer has control
    const yourTurn = document.createElement("div");
    yourTurn.id = "coopstreams-your-turn";
    yourTurn.textContent = "YOUR TURN";

    // Info row — shown when someone else is playing
    const infoRow = document.createElement("div");
    infoRow.id = "coopstreams-info-row";

    const controllerEl = document.createElement("span");
    controllerEl.id = "coopstreams-controller";

    const timeEl = document.createElement("span");
    timeEl.id = "coopstreams-timeleft";

    const queueEl = document.createElement("span");
    queueEl.id = "coopstreams-queuepos";

    infoRow.appendChild(controllerEl);
    infoRow.appendChild(timeEl);
    infoRow.appendChild(queueEl);

    // Countdown progress bar
    const barWrap = document.createElement("div");
    barWrap.id = "coopstreams-countdown-bar";
    const barFill = document.createElement("div");
    barFill.id = "coopstreams-countdown-fill";
    barWrap.appendChild(barFill);

    el.appendChild(yourTurn);
    el.appendChild(infoRow);
    el.appendChild(barWrap);

    return el;
  }

  function showYourTurnBanner() {
    const banner = document.getElementById("coopstreams-your-turn");
    if (banner) banner.classList.add("coopstreams-visible");
    const info = document.getElementById("coopstreams-info-row");
    if (info) info.style.display = "none";
  }

  function hideYourTurnBanner() {
    const banner = document.getElementById("coopstreams-your-turn");
    if (banner) banner.classList.remove("coopstreams-visible");
    const info = document.getElementById("coopstreams-info-row");
    if (info) info.style.display = "";
  }

  function updateHudInfo(controller, timeLeft, queuePos) {
    const c = document.getElementById("coopstreams-controller");
    if (c) c.textContent = `Playing: ${controller || "—"}`;

    const t = document.getElementById("coopstreams-timeleft");
    if (t) t.textContent = `${timeLeft}s`;

    const q = document.getElementById("coopstreams-queuepos");
    if (q) q.textContent = queuePos != null ? `Queue: #${queuePos}` : "";

    setCountdownFill(timeLeft);
  }

  function setCountdownFill(timeLeft) {
    const fill = document.getElementById("coopstreams-countdown-fill");
    if (!fill) return;
    const pct =
      maxTurnDuration > 0
        ? Math.max(0, Math.min(100, (timeLeft / maxTurnDuration) * 100))
        : 0;
    fill.style.width = pct + "%";
  }

  // Local 1-second tick to smooth out the countdown between server updates
  function startLocalTick() {
    if (turnTickInterval) return; // already running
    turnTickInterval = setInterval(() => {
      if (currentTimeLeft > 0) {
        currentTimeLeft -= 1;
        const t = document.getElementById("coopstreams-timeleft");
        if (t) t.textContent = `${currentTimeLeft}s`;
        setCountdownFill(currentTimeLeft);
      }
    }, 1000);
  }

  // ---- Teardown ----
  // Called when navigating away from the target channel
  function teardown() {
    injected = false;
    playerContainer = null;
    reconnectDelay = 1000;

    if (playerObserver) {
      playerObserver.disconnect();
      playerObserver = null;
    }

    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;

    clearInterval(turnTickInterval);
    turnTickInterval = null;

    if (ws) {
      ws.onopen = ws.onclose = ws.onmessage = ws.onerror = null;
      try { ws.close(); } catch (_) { /* ignore */ }
      ws = null;
    }

    // Restore video visibility and remove injected elements
    if (iframe && iframe.parentNode) {
      iframe.parentNode.querySelectorAll("video").forEach((v) => {
        v.style.visibility = "";
      });
      if (iframe.parentNode.style.position === "relative") {
        iframe.parentNode.style.position = "";
      }
      iframe.remove();
      iframe = null;
    }

    if (hud && hud.parentNode) {
      hud.remove();
      hud = null;
    }
  }
})();
