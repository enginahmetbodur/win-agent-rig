import { t } from './i18n.js';

export function getRigToken() {
  return document.querySelector('meta[name="rig-token"]')?.getAttribute('content') || '';
}

export async function fetchJson(url, options = {}) {
  const token = getRigToken();
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (token) {
    headers['X-Rig-Token'] = token;
  }
  const res = await fetch(url, {
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || t('request_failed'));
  return data;
}
