import { getRigToken } from './api.js';
import { t } from './i18n.js';

let retries = 0;
let hasConnectedOnce = false;
let currentWs = null;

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
  badge.setAttribute('aria-label', t(key));
  badge.title = t(key);
}

// Re-applies the current state so the label follows a language change.
export function refreshWsBadgeLabel() {
  updateWsBadgeState(lastWsStatus);
}

export function connectWebSocket({ onEvent, onReconnect }) {
  if (currentWs && currentWs.readyState === WebSocket.OPEN) return currentWs;

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = getRigToken();
  const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : '';
  const ws = new WebSocket(`${proto}//${location.host}/ws${tokenQuery}`);
  currentWs = ws;

  ws.onopen = async () => {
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
    if (currentWs === ws) currentWs = null;
    updateWsBadgeState('disconnected');
    const delayMs = Math.min(15000, 1000 * Math.pow(2, retries));
    retries += 1;
    setTimeout(() => connectWebSocket({ onEvent, onReconnect }), delayMs);
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (typeof onEvent === 'function') onEvent(msg);
    } catch (e) {
      console.error('WS parse error:', e);
    }
  };

  return ws;
}
