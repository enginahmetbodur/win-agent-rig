import { t } from './i18n.js';

let redirectedToLock = false;

export async function fetchJson(url, options = {}) {
  // The session cookie goes along same-origin; X-Rig-UI marks the request as the dashboard's own
  // (a cross-site form cannot set it, and the server refuses cookie-authenticated writes without it).
  const headers = { 'Content-Type': 'application/json', 'X-Rig-UI': '1', ...(options.headers || {}) };
  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data?.code === 'unauthorized' && !redirectedToLock) {
      // Session gone (server restarted): reload `/`, which shows the locked page.
      redirectedToLock = true;
      if (typeof location !== 'undefined' && typeof location.assign === 'function') location.assign('/');
    }
    const err = new Error(data?.error || t('request_failed'));
    err.code = data?.code;
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}
