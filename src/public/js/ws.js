import { getRigToken } from './api.js';
import { t } from './i18n.js';

let retries = 0;
let hasConnectedOnce = false;
let currentWs = null;
let reconnectTimer = null;

let lastWsStatus = 'connecting';

// #wsBadge sits next to the runtime dot in #runtimeSummary. The runtime dot is the one status dot of
// the design, so the badge is hidden while connected and only shows up (waiting / error dot) when
// the socket is connecting or down. The state text goes to its aria-label and tooltip.
export function updateWsBadgeState(status) {
  lastWsStatus = status === 'connected' || status === 'disconnected' ? status : 'connecting';
  const badge = typeof document !== 'undefined' ? document.getElementById('wsBadge') : null;
  if (!badge) return;
  const [cls, key] =
    lastWsStatus === 'connected'
      ? ['rig-dot hidden', 'ws_connected']
      : lastWsStatus === 'disconnected'
        ? ['rig-dot rig-dot--error', 'ws_disconnected']
        : ['rig-dot rig-dot--waiting', 'ws_connecting'];
  badge.className = cls;
  badge.dataset.wsState = lastWsStatus;
  // The data-i18n-* keys let applyStaticTranslations() re-translate the current state on a locale switch.
  badge.dataset.i18nAriaLabel = key;
  badge.dataset.i18nTitle = key;
  badge.setAttribute('aria-label', t(key));
  badge.title = t(key);
}

// Re-applies the current state so the label follows a language change.
export function refreshWsBadgeLabel() {
  updateWsBadgeState(lastWsStatus);
}

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 15000;
export const RECONNECT_JITTER = 0.2;

/**
 * Pure: delay before reconnect attempt `attempt` (0-based). Exponential 1 s, 2 s, 4 s … capped at
 * 15 s, then ±20 % jitter (the cap applies before the jitter, so the result is within 0.8–1.2 × the
 * capped value). `random` returns a number in [0, 1).
 */
export function nextReconnectDelay(attempt, random = Math.random) {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const nominal = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(n, 30));
  const factor = 1 + (2 * random() - 1) * RECONNECT_JITTER;
  return Math.round(nominal * factor);
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/** Closes the socket on purpose: no reconnect is scheduled and any pending one is cancelled. */
export function closeWebSocket() {
  clearReconnectTimer();
  const ws = currentWs;
  currentWs = null;
  if (ws) {
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
  updateWsBadgeState('disconnected');
}

export function connectWebSocket({ onEvent, onReconnect }) {
  if (currentWs && (currentWs.readyState === WebSocket.OPEN || currentWs.readyState === WebSocket.CONNECTING)) {
    return currentWs;
  }
  clearReconnectTimer();

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = getRigToken();
  const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : '';
  const ws = new WebSocket(`${proto}//${location.host}/ws${tokenQuery}`);
  currentWs = ws;

  ws.onopen = async () => {
    if (currentWs !== ws) return;
    clearReconnectTimer();
    const isReconnect = hasConnectedOnce;
    hasConnectedOnce = true;
    retries = 0;
    updateWsBadgeState('connected');
    if (isReconnect && typeof onReconnect === 'function') {
      try {
        await onReconnect();
      } catch (err) {
        console.error('WS reconnect resync error:', err);
      }
    }
  };

  ws.onerror = (err) => {
    console.warn('WS connection warning:', err?.message || 'socket error');
  };

  ws.onclose = () => {
    // A socket replaced or closed on purpose must not schedule a reconnect.
    if (currentWs !== ws) return;
    currentWs = null;
    updateWsBadgeState('disconnected');
    clearReconnectTimer();
    const delayMs = nextReconnectDelay(retries);
    retries += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWebSocket({ onEvent, onReconnect });
    }, delayMs);
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (e) {
      console.error('WS parse error (dropped frame):', e?.message || e);
      return;
    }
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(msg);
    } catch (e) {
      console.error(`WS event handler error (${msg?.type || 'unknown'}):`, e?.stack || e);
    }
  };

  return ws;
}
