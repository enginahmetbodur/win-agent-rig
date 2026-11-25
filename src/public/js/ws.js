import { getRigToken } from './api.js';
import { t } from './i18n.js';

let retries = 0;
let hasConnectedOnce = false;
let currentWs = null;

export function updateWsBadgeState(status) {
  const badge = document.getElementById('wsBadge');
  if (!badge) return;
  if (status === 'connected') {
    badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span><span>${t('ws_connected')}</span>`;
    badge.className = 'rig-pill rig-pill-success';
  } else if (status === 'disconnected') {
    badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-rose-400"></span><span>${t('ws_disconnected')}</span>`;
    badge.className = 'rig-pill rig-pill-danger';
  } else {
    badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span><span>${t('ws_connecting')}</span>`;
    badge.className = 'rig-pill';
  }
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
