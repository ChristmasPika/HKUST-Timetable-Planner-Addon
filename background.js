/*
 * Background script (an ES module):
 *  - fetches public Class Schedule & Quota pages (w5.ab.ust.hk), which
 *    send no CORS headers, for the content script;
 *  - looks up instructor letter grades from UST Rankings (ratings.js).
 *
 * Runs as a service worker in Chrome and as an event page in
 * Firefox / Safari, so it must not rely on DOM APIs.
 */
import { lookupGrades, warmGrades } from './ratings.js';

const api = globalThis.browser ?? globalThis.chrome;

const WCQ_PREFIX = 'https://w5.ab.ust.hk/wcq/cgi-bin/';

function wcqFetch(message, sendResponse) {
	const url = String(message.url || '');
	if (!url.startsWith(WCQ_PREFIX)) {
		sendResponse({ ok: false, error: 'Refusing to fetch ' + url });
		return false;
	}
	fetch(url, { credentials: 'omit' })
		.then(async (res) => {
			sendResponse({ ok: res.ok, status: res.status, url: res.url, text: res.ok ? await res.text() : '' });
		})
		.catch((err) => sendResponse({ ok: false, error: String(err) }));
	return true; // keep the channel open for the async response
}

function ratings(message, sendResponse) {
	const term = String(message.term || '');
	const names = Array.isArray(message.names) ? message.names.map(String).slice(0, 200) : [];
	if (!/^\d{4}$/.test(term)) {
		sendResponse({ ok: false, error: 'Bad term' });
		return false;
	}
	if (message.warm) {
		// Preload only; nobody waits for this answer.
		warmGrades(api.storage.local, term).catch(() => {});
		sendResponse({ ok: true });
		return false;
	}
	lookupGrades(api.storage.local, term, names)
		.then((result) => sendResponse({ ok: true, ...result }))
		.catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
	return true;
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!message) return false;
	if (message.type === 'wcq-fetch') return wcqFetch(message, sendResponse);
	if (message.type === 'ratings') return ratings(message, sendResponse);
	return false;
});
