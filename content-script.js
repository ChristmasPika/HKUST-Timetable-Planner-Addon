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
	// A fresh channel name per page, so another copy of the extension (e.g. an
	// older version still installed) cannot answer this copy's page hook.
	const CHANNEL = 'hkust-timetable-addon-' + crypto.randomUUID();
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

	const rootCache = new Map(); // term -> Promise<Document> (the term's index page)
	const courseCache = new Map(); // term/subject -> Promise<course[]>
	const areaCache = new Map(); // term/area -> Promise<course[]>

	function getRoot(term) {
		if (!rootCache.has(term)) {
			const p = fetchWcq(term + '/').then((res) => {
				// An unpublished term redirects to the current one.
				if (!res.url.includes('/cgi-bin/' + term + '/')) {
					throw new Error('This term has not been published on Class Schedule & Quota yet.');
				}
				return parseHtml(res.text);
			});
			p.catch(() => rootCache.delete(term));
			rootCache.set(term, p);
		}
		return rootCache.get(term);
	}

	async function getSubjects(term) {
		return WcqParser.parseSubjectList(await getRoot(term));
	}

	/*
	 * Small results kept in storage: a saved copy is used at once and, if
	 * older than CACHE_TTL_MS, refreshed in the background for next time.
	 * storageKey -> { id: { savedAt, value } }, at most CACHE_MAX entries each.
	 */
	const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
	const CACHE_MAX = 8;
	const cacheMemory = new Map(); // storageKey/id -> Promise<value>

	async function saveCached(storageKey, id, value, max = CACHE_MAX) {
		const all = ((await api.storage.local.get(storageKey)) || {})[storageKey] || {};
		all[id] = { savedAt: Date.now(), value };
		const keep = Object.keys(all).sort((a, b) => all[b].savedAt - all[a].savedAt).slice(0, max);
		await api.storage.local.set({ [storageKey]: Object.fromEntries(keep.map((k) => [k, all[k]])) });
		return value;
	}

	function cached(storageKey, id, compute, max = CACHE_MAX) {
		const memKey = storageKey + '/' + id;
		if (!cacheMemory.has(memKey)) {
			const fresh = () => compute().then((value) => saveCached(storageKey, id, value, max));
			const p = (async () => {
				const saved = (((await api.storage.local.get(storageKey)) || {})[storageKey] || {})[id];
				if (saved && saved.value) {
					if (Date.now() - saved.savedAt > CACHE_TTL_MS) {
						fresh().then((value) => cacheMemory.set(memKey, Promise.resolve(value)), () => {});
					}
					return saved.value;
				}
				return fresh();
			})();
			p.catch(() => cacheMemory.delete(memKey));
			cacheMemory.set(memKey, p);
		}
		return cacheMemory.get(memKey);
	}

	/** Common Core groups and areas of a term (from its large index page). */
	function getCommonCore(term) {
		return cached('commonCoreList', term, async () => WcqParser.parseCommonCore(await getRoot(term)));
	}

	/** The admission group with this id, else the newest one. */
	async function getGroup(term, groupId) {
		const groups = await getCommonCore(term);
		return groups.find((g) => g.group === groupId) || groups[0] || null;
	}

	/** Fetches one area page; null if it has no courses this term. */
	async function fetchAreaPage(term, areaId) {
		const [group, n] = areaId.split('-');
		const res = await api.runtime.sendMessage({ type: 'wcq-fetch', url: WCQ + term + '/common_core/' + group + '/' + n });
		// The site answers 404 for an area with no courses this term.
		if (res && res.status === 404) return null;
		if (!res || !res.ok) throw new Error((res && res.error) || 'Class Schedule & Quota is unreachable.');
		if (!res.url.includes('/cgi-bin/' + term + '/')) return null;
		return res.text;
	}

	/** "HUMA1000"-style codes of the courses on an area page, without a full parse. */
	function courseCodes(html) {
		const codes = [];
		const re = /class=['"]subject['"]>\s*([A-Z]{4})\s+(\w+)\s+-/g;
		let m;
		while ((m = re.exec(html))) if (!codes.includes(m[1] + m[2])) codes.push(m[1] + m[2]);
		return codes;
	}

	/**
	 * Which courses are in each area of one admission group: { areaId: [codes] }.
	 * Loaded in the background when the planner opens, so course tags never
	 * wait for Class Schedule & Quota.
	 */
	async function getCcIndex(term, groupId) {
		const g = await getGroup(term, groupId);
		if (!g) return { group: null, index: {} };
		const index = await cached('commonCoreIndex', term + '/' + g.group, async () => {
			const entries = await Promise.all(
				g.areas.map(async (a) => [a.id, courseCodes((await fetchAreaPage(term, a.id)) || '')])
			);
			return Object.fromEntries(entries);
		});
		return { group: g, index };
	}

	/** { "HUMA1000": { short: "A/H", long: "Common Core (A), Common Core (H)" } } */
	async function getCcTags(term, groupId) {
		const { group, index } = await getCcIndex(term, groupId);
		const areasOf = new Map();
		if (group) {
			for (const a of group.areas) {
				for (const code of index[a.id] || []) {
					if (!areasOf.has(code)) areasOf.set(code, []);
					areasOf.get(code).push(a);
				}
			}
		}
		const tags = {};
		for (const [code, areas] of areasOf) {
			tags[code] = { short: areas.map((a) => a.short).join('/'), long: areas.map((a) => a.title).join(', ') };
		}
		return { group: group && group.group, tags };
	}

	/** One area and its parsed courses, for terms the extension serves itself. */
	async function getAreaCourses(term, areaId) {
		const groups = await getCommonCore(term);
		let area = null;
		for (const g of groups) area = area || g.areas.find((a) => a.id === areaId);
		if (!area) return { area: null, courses: [] };

		const key = term + '/' + areaId;
		if (!areaCache.has(key)) {
			const p = fetchAreaPage(term, areaId).then((html) => (html ? WcqParser.parseSubjectPage(parseHtml(html)) : []));
			p.catch(() => areaCache.delete(key));
			areaCache.set(key, p);
		}
		return { area, courses: await areaCache.get(key) };
	}

	/** A subject's parsed courses; the last few subjects opened are kept in storage. */
	function getCourses(term, subject) {
		const key = term + '/' + subject;
		if (!courseCache.has(key)) {
			const p = cached(
				'subjectCourses',
				key,
				async () => {
					const res = await fetchWcq(term + '/subject/' + subject);
					if (!res.url.includes('/cgi-bin/' + term + '/')) return [];
					return WcqParser.parseSubjectPage(parseHtml(res.text));
				},
				12
			);
			p.catch(() => courseCache.delete(key));
			courseCache.set(key, p);
		}
		return courseCache.get(key);
	}

	/** { "1010": ["T"] } for a subject's courses whose tutorials or labs match the lecture. Small, so many are kept. */
	function getMatching(term, subject) {
		return cached(
			'matchingIndex',
			term + '/' + subject,
			async () => {
				const out = {};
				for (const c of await getCourses(term, subject)) if (c.matchingTypes && c.matchingTypes.length) out[c.code] = c.matchingTypes;
				return out;
			},
			150
		);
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

	/*
	 * Favourites and My Plan for terms the planner does not have yet:
	 * { favourites: ["COMP1021", ...], plan: { "2630": ["HUMA1000", ...] } }
	 */
	const COLLECTIONS_KEY = 'collections';
	const isCode = (c) => /^[A-Z]{4}\w{3,6}$/.test(String(c));

	async function readCollections() {
		const got = ((await api.storage.local.get(COLLECTIONS_KEY)) || {})[COLLECTIONS_KEY] || {};
		return { favourites: Array.isArray(got.favourites) ? got.favourites : [], plan: got.plan && typeof got.plan === 'object' ? got.plan : {} };
	}

	/** Adds or removes one course; term is for My Plan, none for Favourites. */
	async function setCollected(kind, term, code, on) {
		const col = await readCollections();
		const list = kind === 'favourites' ? col.favourites : col.plan[term] || [];
		const next = list.filter((c) => c !== code).concat(on ? [code] : []);
		if (kind === 'favourites') col.favourites = next;
		else if (next.length) col.plan[term] = next;
		else delete col.plan[term];
		await api.storage.local.set({ [COLLECTIONS_KEY]: col });
		return col;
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
		getCollections: () => readCollections(),
		setCollected: ({ kind, term, code, on }) =>
			(kind === 'favourites' || (kind === 'plan' && isTerm(term))) && isCode(code) && setCollected(kind, String(term), String(code), !!on),
		setTimetables: ({ term, list }) => isTerm(term) && Array.isArray(list) && writeTerm(term, list).then(() => true),
		// Which section types must match the lecture, per Class Schedule & Quota.
		matchingTypes: async ({ term, subject, code }) => {
			if (!isTerm(term) || !isSubject(subject)) return false;
			const types = (await getMatching(term, subject))[String(code)];
			return { types: types || null };
		},
		warmMatching: ({ term, subject }) => isTerm(term) && isSubject(subject) && getMatching(term, subject).then(() => true),
		/** The subjects with courses in a group's areas, so the page can load their lists early. */
		ccSubjects: async ({ term, group }) => {
			if (!isTerm(term)) return false;
			const { index } = await getCcIndex(term, String(group || ''));
			const subjects = new Set();
			for (const codes of Object.values(index)) for (const code of codes) subjects.add(code.slice(0, 4));
			return Array.from(subjects);
		},
		/**
		 * Common Core tags for one subject's courses, for one admission group
		 * (the planner's own tags follow the pre-2022 areas):
		 * { group, tags: { "1010": { short: "H", long: "Common Core (H)" } } }
		 */
		ccTags: async ({ term, subject, group }) => {
			if (!isTerm(term) || !isSubject(subject)) return false;
			const all = await getCcTags(term, String(group || ''));
			const tags = {};
			for (const code of Object.keys(all.tags)) if (code.startsWith(subject)) tags[code.slice(4)] = all.tags[code];
			return { group: all.group, tags };
		},
		commonCore: ({ term }) => isTerm(term) && getCommonCore(term),
		// Loads the Common Core list and the chosen group's course index ahead of use.
		warmCommonCore: ({ term, group }) => isTerm(term) && getCcTags(term, String(group || '')).then(() => true),
		/**
		 * One area: { area, codes: ["HUMA1000", ...], tags: { "HUMA1000": {...} } },
		 * with the parsed courses too if `full` (needed for terms the extension serves).
		 */
		areaCourses: async ({ term, area, group, full }) => {
			if (!isTerm(term) || !/^[A-Za-z0-9]+-\d+$/.test(String(area))) return false;
			const areaId = String(area);
			const groups = await getCommonCore(term);
			let found = null;
			for (const g of groups) found = found || g.areas.find((a) => a.id === areaId);
			if (!found) return { area: null, codes: [], courses: [], tags: {} };
			const owner = areaId.split('-')[0];
			const [{ index }, { tags }] = await Promise.all([getCcIndex(term, owner), getCcTags(term, String(group || ''))]);
			const courses = full ? (await getAreaCourses(term, areaId)).courses : [];
			const codes = full ? courses.map((c) => c.subject + c.code) : index[areaId] || [];
			return { area: found, codes, courses, tags };
		},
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
			if (!Object.prototype.hasOwnProperty.call(ops, d.op)) throw new Error('Unknown request: ' + d.op);
			const result = await ops[d.op](d.args || {});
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
		s.dataset.channel = CHANNEL;
		s.onload = () => s.remove();
		(document.head || document.documentElement).appendChild(s);
	}

	// Left by 0.9.5, which cached the Common Core list under another key.
	api.storage.local.remove('commonCoreCache').catch(() => {});

	(async function main() {
		const serverTerms = readServerTerms();
		const store = await readStore().catch(() => ({}));
		injectPageHook(serverTerms, Object.keys(store));
		rebuildDropdown(serverTerms, await getWcqTerms());
	})();
})();
