/*
 * Background script: the only place that talks to the public
 * Class Schedule & Quota site (w5.ab.ust.hk), because that site sends
 * no CORS headers and content scripts are bound by the page's CORS rules.
 *
 * Runs as a service worker in Chrome and as an event page in
 * Firefox / Safari, so it must not rely on DOM APIs.
 */
const api = globalThis.browser ?? globalThis.chrome;

const WCQ_PREFIX = 'https://w5.ab.ust.hk/wcq/cgi-bin/';

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!message || message.type !== 'wcq-fetch') return false;

	const url = String(message.url || '');
	if (!url.startsWith(WCQ_PREFIX)) {
		sendResponse({ ok: false, error: 'Refusing to fetch ' + url });
		return false;
	}

	fetch(url, { credentials: 'omit' })
		.then(async (res) => {
			sendResponse({
				ok: res.ok,
				status: res.status,
				url: res.url,
				text: res.ok ? await res.text() : '',
			});
		})
		.catch((err) => sendResponse({ ok: false, error: String(err) }));

	return true; // keep the channel open for the async response
});
