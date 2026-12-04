/*
 * Content script for the HKUST Timetable Planner (https://admlu65.ust.hk/).
 *
 * 1. Rebuilds the term dropdown so every term that HKUST has published
 *    (in the planner or on Class Schedule & Quota) can be picked.
 * 2. Injects page-hook.js, which answers the planner's requests for terms
 *    the planner server rejects ("Invalid term selected.").
 * 3. Serves page-hook.js: Class Schedule & Quota data (fetched by the
 *    background script, parsed here) and timetable storage.
 */
(function () {
	'use strict';

	const api = globalThis.browser ?? globalThis.chrome;
	const CHANNEL = 'hkust-timetable-addon';
	const WCQ = 'https://w5.ab.ust.hk/wcq/cgi-bin/';
	const STORE_KEY = 'timetables';
	const TERM_NAMES = ['Fall', 'Winter', 'Spring', 'Summer'];

	const dropdown = document.querySelector('.semester-dropdown');
	if (!dropdown) return; // not the planner page

	/* ---------- Class Schedule & Quota ---------- */

	async function fetchWcq(path) {
		const res = await api.runtime.sendMessage({ type: 'wcq-fetch', url: WCQ + path });
		if (!res || !res.ok) throw new Error((res && res.error) || 'Class Schedule & Quota is unreachable.');
		return res;
	}

	function parseHtml(html) {
		return new DOMParser().parseFromString(html, 'text/html');
	}

	const subjectCache = new Map(); // term -> Promise<string[]>
	const courseCache = new Map(); // term/subject -> Promise<course[]>

	function getSubjects(term) {
		if (!subjectCache.has(term)) {
			const p = fetchWcq(term + '/').then((res) => {
				// An unpublished term redirects to the current one.
				if (!res.url.includes('/cgi-bin/' + term + '/')) {
					throw new Error('This term has not been published on Class Schedule & Quota yet.');
				}
				return WcqParser.parseSubjectList(parseHtml(res.text));
			});
			p.catch(() => subjectCache.delete(term));
			subjectCache.set(term, p);
		}
		return subjectCache.get(term);
	}

	function getCourses(term, subject) {
		const key = term + '/' + subject;
		if (!courseCache.has(key)) {
			const p = fetchWcq(term + '/subject/' + subject).then((res) => {
				if (!res.url.includes('/cgi-bin/' + term + '/')) return [];
				return WcqParser.parseSubjectPage(parseHtml(res.text));
			});
			p.catch(() => courseCache.delete(key));
			courseCache.set(key, p);
		}
		return courseCache.get(key);
	}

	/**
	 * "COMP", "comp 10", "COMP1021" search that subject; anything else
	 * matches course titles in the subjects loaded so far.
	 */
	async function search(term, query) {
		const q = query.trim().toUpperCase();
		if (!q) return [];
		const subjects = await getSubjects(term);
		const m = q.match(/^([A-Z]{4})\s*(\w*)$/);
		if (m && subjects.includes(m[1])) {
			const courses = await getCourses(term, m[1]);
			return courses.filter((c) => c.code.startsWith(m[2]));
		}
		const loaded = [];
		for (const [key, p] of courseCache) {
			if (key.startsWith(term + '/')) loaded.push(...(await p.catch(() => [])));
		}
		return loaded.filter((c) => (c.subject + ' ' + c.code + ' ' + c.name).toUpperCase().includes(q)).slice(0, 50);
	}

	/* ---------- timetable storage ---------- */

	async function readStore() {
		const got = await api.storage.local.get(STORE_KEY);
		return (got && got[STORE_KEY]) || {};
	}

	async function writeTerm(term, list) {
		const store = await readStore();
		if (list.length) store[term] = list;
		else delete store[term];
		await api.storage.local.set({ [STORE_KEY]: store });
	}

	/* ---------- page <-> content script ---------- */

	const isTerm = (t) => /^\d{4}$/.test(String(t));
	const isSubject = (s) => /^[A-Z]{4}$/.test(String(s));

	const ops = {
		subjects: ({ term }) => isTerm(term) && getSubjects(term),
		courses: ({ term, subject }) => isTerm(term) && isSubject(subject) && getCourses(term, subject),
		search: ({ term, query }) => isTerm(term) && search(term, String(query || '')),
		getTimetables: async ({ term }) => isTerm(term) && ((await readStore())[term] || []),
		getAllTimetables: () => readStore(),
		setTimetables: ({ term, list }) => isTerm(term) && Array.isArray(list) && writeTerm(term, list).then(() => true),
		warmRatings: async ({ term }) => isTerm(term) && api.runtime.sendMessage({ type: 'ratings', term, warm: true }).then(() => true),
		ratings: async ({ term, names }) => {
			if (!isTerm(term) || !Array.isArray(names)) return false;
			const res = await api.runtime.sendMessage({ type: 'ratings', term, names: names.map(String) });
			if (!res || !res.ok) throw new Error((res && res.error) || 'UST Rankings is unreachable.');
			return { term: res.term, grades: res.grades };
		},
	};

	window.addEventListener('message', async (e) => {
		const d = e.data;
		if (e.source !== window || !d || d.channel !== CHANNEL || d.dir !== 'to-content') return;
		const reply = (payload) => window.postMessage({ channel: CHANNEL, dir: 'to-page', id: d.id, ...payload }, location.origin);
		try {
			const op = Object.prototype.hasOwnProperty.call(ops, d.op) ? ops[d.op] : null;
			const result = op ? await op(d.args || {}) : false;
			if (result === false) throw new Error('Bad request: ' + d.op);
			reply({ result });
		} catch (err) {
			reply({ error: err && err.message ? err.message : String(err) });
		}
	});

	/* ---------- term dropdown ---------- */

	/** Terms the planner server itself offers: the dropdown's enabled entries. */
	function readServerTerms() {
		const terms = [];
		dropdown.querySelectorAll('li[data-year]').forEach((li) => {
			li.querySelectorAll('a').forEach((a, i) => {
				if (a.getAttribute('disabled') !== 'disabled') terms.push(li.dataset.year + (i + 1) + '0');
			});
		});
		return terms;
	}

	function yearLabel(yy) {
		const y = 2000 + parseInt(yy, 10);
		return y + '-' + String((y + 1) % 100).padStart(2, '0');
	}

	function rebuildDropdown(serverTerms, wcqTerms) {
		const server = new Set(serverTerms);
		const wcq = new Set(wcqTerms);
		const years = new Set([...server, ...wcq].map((t) => t.slice(0, 2)));
		const current = (document.getElementById('semester') || {}).value || '';
		if (isTerm(current)) years.add(current.slice(0, 2));

		const sorted = Array.from(years).sort((a, b) => b - a).slice(0, 4);
		dropdown.replaceChildren(
			...sorted.map((yy) => {
				const li = document.createElement('li');
				li.dataset.year = yy;
				const h5 = document.createElement('h5');
				h5.textContent = yearLabel(yy);
				li.appendChild(h5);
				TERM_NAMES.forEach((name, i) => {
					const term = yy + (i + 1) + '0';
					const a = document.createElement('a');
					a.textContent = name;
					if (term === current) a.className = 'selected';
					if (server.has(term)) {
						// served by the official planner
					} else if (wcq.has(term)) {
						a.dataset.addonOffline = '';
						a.title = 'Not open in the official planner yet. Data from Class Schedule & Quota; timetables saved in this browser.';
					} else {
						a.setAttribute('disabled', 'disabled');
						a.title = 'Not published by HKUST yet.';
					}
					li.appendChild(a);
				});
				return li;
			})
		);
	}

	async function getWcqTerms() {
		try {
			const res = await fetchWcq('');
			return WcqParser.parseTermList(parseHtml(res.text));
		} catch (err) {
			console.warn('[HKUST Timetable Addon+] Could not load Class Schedule & Quota terms:', err);
			return [];
		}
	}

	function injectPageHook(serverTerms, localTerms) {
		const s = document.createElement('script');
		s.src = api.runtime.getURL('page-hook.js');
		s.dataset.serverTerms = JSON.stringify(serverTerms);
		s.dataset.localTerms = JSON.stringify(localTerms);
		s.onload = () => s.remove();
		(document.head || document.documentElement).appendChild(s);
	}

	(async function main() {
		const serverTerms = readServerTerms();
		const store = await readStore().catch(() => ({}));
		injectPageHook(serverTerms, Object.keys(store));
		rebuildDropdown(serverTerms, await getWcqTerms());
	})();
})();
