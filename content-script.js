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
	 * Common Core groups and areas of a term. The term's index page is large
	 * (up to ~170 KB), so the parsed list is kept in storage: a saved copy is
	 * used at once and refreshed in the background if older than CC_TTL_MS.
	 */
	const CC_KEY = 'commonCoreCache'; // { term: { savedAt, groups } }
	const CC_TTL_MS = 6 * 60 * 60 * 1000;
	const CC_MAX_TERMS = 8;
	const ccMemory = new Map(); // term -> Promise<groups>

	function fetchCommonCore(term) {
		return getRoot(term).then(async (doc) => {
			const groups = WcqParser.parseCommonCore(doc);
			const cache = ((await api.storage.local.get(CC_KEY)) || {})[CC_KEY] || {};
			cache[term] = { savedAt: Date.now(), groups };
			const keep = Object.keys(cache).sort((a, b) => cache[b].savedAt - cache[a].savedAt).slice(0, CC_MAX_TERMS);
			await api.storage.local.set({ [CC_KEY]: Object.fromEntries(keep.map((t) => [t, cache[t]])) });
			return groups;
		});
	}

	function getCommonCore(term) {
		if (!ccMemory.has(term)) {
			const p = (async () => {
				const saved = (((await api.storage.local.get(CC_KEY)) || {})[CC_KEY] || {})[term];
				if (saved && Array.isArray(saved.groups)) {
					if (Date.now() - saved.savedAt > CC_TTL_MS) {
						fetchCommonCore(term).then((groups) => ccMemory.set(term, Promise.resolve(groups)), () => {});
					}
					return saved.groups;
				}
				return fetchCommonCore(term);
			})();
			p.catch(() => ccMemory.delete(term));
			ccMemory.set(term, p);
		}
		return ccMemory.get(term);
	}

	/** Courses listed in one Common Core area (e.g. "CC26-52") for a term. */
	async function getAreaCourses(term, areaId) {
		const groups = await getCommonCore(term);
		let area = null;
		for (const g of groups) area = area || g.areas.find((a) => a.id === areaId);
		if (!area) return { area: null, courses: [] };

		const key = term + '/' + areaId;
		if (!areaCache.has(key)) {
			const [group, n] = areaId.split('-');
			const p = api.runtime
				.sendMessage({ type: 'wcq-fetch', url: WCQ + term + '/common_core/' + group + '/' + n })
				.then((res) => {
					// The site answers 404 for an area with no courses this term.
					if (res && res.status === 404) return [];
					if (!res || !res.ok) throw new Error((res && res.error) || 'Class Schedule & Quota is unreachable.');
					if (!res.url.includes('/cgi-bin/' + term + '/')) return [];
					return WcqParser.parseSubjectPage(parseHtml(res.text));
				});
			p.catch(() => areaCache.delete(key));
			areaCache.set(key, p);
		}
		return { area, courses: await areaCache.get(key) };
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

	/** { code: { short: "A/H", long: "Common Core (A), Common Core (H)" } } for one admission group. */
	function ccTagsFor(group, courses, key = (c) => c.code) {
		const tags = {};
		for (const c of courses) {
			const areas = group.areas.filter((a) => (c.attributes || []).includes(a.label));
			if (areas.length) tags[key(c)] = { short: areas.map((a) => a.short).join('/'), long: areas.map((a) => a.title).join(', ') };
		}
		return tags;
	}
	const isSubject = (s) => /^[A-Z]{4}$/.test(String(s));

	const ops = {
		subjects: ({ term }) => isTerm(term) && getSubjects(term),
		courses: ({ term, subject }) => isTerm(term) && isSubject(subject) && getCourses(term, subject),
		search: ({ term, query }) => isTerm(term) && search(term, String(query || '')),
		getTimetables: async ({ term }) => isTerm(term) && ((await readStore())[term] || []),
		getAllTimetables: () => readStore(),
		setTimetables: ({ term, list }) => isTerm(term) && Array.isArray(list) && writeTerm(term, list).then(() => true),
		// Which section types must match the lecture, per Class Schedule & Quota.
		matchingTypes: async ({ term, subject, code }) => {
			if (!isTerm(term) || !isSubject(subject)) return false;
			const course = (await getCourses(term, subject)).find((c) => c.code === String(code));
			return { types: course ? course.matchingTypes : null };
		},
		/**
		 * Common Core tags for one subject's courses, for one admission group
		 * (the planner's own tags follow the pre-2022 areas):
		 * { group, tags: { "1010": { short: "H", long: "Common Core (H)" } } }
		 */
		ccTags: async ({ term, subject, group }) => {
			if (!isTerm(term) || !isSubject(subject)) return false;
			const groups = await getCommonCore(term);
			const g = groups.find((x) => x.group === group) || groups[0];
			if (!g) return { group: null, tags: {} };
			return { group: g.group, tags: ccTagsFor(g, await getCourses(term, subject)) };
		},
		commonCore: ({ term }) => isTerm(term) && getCommonCore(term),
		warmCommonCore: ({ term }) => isTerm(term) && getCommonCore(term).then(() => true),
		/**
		 * One area's courses, with each course's tag for the chosen group. An
		 * area page lists the same attributes as subject pages, so no subject
		 * page needs to be fetched.
		 */
		areaCourses: async ({ term, area, group }) => {
			if (!isTerm(term) || !/^[A-Za-z0-9]+-\d+$/.test(String(area))) return false;
			const result = await getAreaCourses(term, String(area));
			const groups = await getCommonCore(term);
			const g = groups.find((x) => x.group === group) || groups[0];
			return { ...result, tags: g ? ccTagsFor(g, result.courses, (c) => c.subject + c.code) : {} };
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

	(async function main() {
		const serverTerms = readServerTerms();
		const store = await readStore().catch(() => ({}));
		injectPageHook(serverTerms, Object.keys(store));
		rebuildDropdown(serverTerms, await getWcqTerms());
	})();
})();
