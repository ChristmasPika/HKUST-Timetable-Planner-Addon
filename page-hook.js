/*
 * Runs in the planner page itself (not the extension's isolated world),
 * so it can register a jQuery transport in front of the planner's own
 * AJAX calls.
 *
 * Since early 2026 the planner server answers "Invalid term selected."
 * for any term it has not opened yet. For those terms this transport
 * answers the planner's requests itself:
 *   - course data comes from the public Class Schedule & Quota pages
 *     (fetched and parsed by the content script),
 *   - timetables are stored by the extension instead of the server.
 * Requests for terms the server accepts go to the server untouched.
 */
(function () {
	'use strict';

	if (window.__hkustTimetableAddon) return;
	window.__hkustTimetableAddon = true;

	const $ = window.jQuery;
	if (!$ || !$.ajaxTransport) return;

	const script = document.currentScript;
	const SERVER_TERMS = new Set(JSON.parse((script && script.dataset.serverTerms) || '[]'));
	const LOCAL_PREFIX = 'addonlocal';
	const CHANNEL = (script && script.dataset.channel) || 'hkust-timetable-addon';
	const UNSUPPORTED =
		'This is not available for timetables saved by the HKUST Timetable Addon+ ' +
		'(this term is not open in the official planner yet).';

	// Terms that have timetables saved by the addon. Kept in sync as we
	// write, so routing decisions can be made synchronously.
	const localTerms = new Set(JSON.parse((script && script.dataset.localTerms) || '[]'));

	const isOffline = (term) => /^\d{4}$/.test(String(term)) && !SERVER_TERMS.has(String(term));
	const isLocalHash = (hash) => String(hash).startsWith(LOCAL_PREFIX);

	function termName(term) {
		return typeof window.toReadableSemesterName === 'function' ? window.toReadableSemesterName(term) : String(term);
	}

	/* ---------- messaging with the content script ---------- */

	let seq = 0;
	const pending = new Map();
	// An older content script (from before this file was updated on disk, if
	// the extension was not reloaded) passes no channel and lacks newer requests.
	const STALE = !(script && script.dataset.channel);
	const STALE_MESSAGE =
		'HKUST Timetable Addon+ was updated but not reloaded. Reload it on your browser\'s extensions page, then refresh this page.';

	window.addEventListener('message', (e) => {
		const d = e.data;
		if (e.source !== window || !d || d.channel !== CHANNEL || d.dir !== 'to-page') return;
		const p = pending.get(d.id);
		if (!p) return;
		pending.delete(d.id);
		if (d.error) p.reject(new Error(STALE && /^Bad request: /.test(d.error) ? STALE_MESSAGE : d.error));
		else p.resolve(d.result);
	});

	function ask(op, args) {
		return new Promise((resolve, reject) => {
			const id = ++seq;
			pending.set(id, { resolve, reject });
			window.postMessage({ channel: CHANNEL, dir: 'to-content', id, op, args }, location.origin);
		});
	}

	/* ---------- timetables stored by the addon ---------- */

	function newHash() {
		const bytes = new Uint8Array(12);
		crypto.getRandomValues(bytes);
		return LOCAL_PREFIX + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
	}

	async function getTimetables(term) {
		return (await ask('getTimetables', { term })) || [];
	}

	async function setTimetables(term, list) {
		await ask('setTimetables', { term, list });
		if (list.length) localTerms.add(term);
		else localTerms.delete(term);
	}

	async function findTimetable(hash) {
		const all = (await ask('getAllTimetables', {})) || {};
		for (const term of Object.keys(all)) {
			const list = all[term] || [];
			const index = list.findIndex((t) => t.hash === hash);
			if (index >= 0) return { term, list, index };
		}
		return null;
	}

	function blankTimetable(title) {
		return { hash: newHash(), title: title || 'Untitled Timetable', data: [] };
	}

	/** The planner always opens the last timetable in the list, so never return an empty one. */
	async function ensureTimetables(term) {
		let list = await getTimetables(term);
		if (!list.length) {
			list = [blankTimetable()];
			await setTimetables(term, list);
		}
		return list;
	}

	/* ---------- server calls (for merging) ---------- */

	async function serverJSON(url) {
		const res = await fetch(url, {
			credentials: 'same-origin',
			headers: { 'X-CSRF-Token': window.App ? App.csrfToken : '', 'X-Requested-With': 'XMLHttpRequest' },
		});
		return res.json();
	}

	/* ---------- Favourites and My Plan, for terms the addon serves ---------- */

	// Courses the addon serves have ids from 900000000 up (wcq-parser.js);
	// the planner's own are far smaller.
	const isAddonCourseId = (id) => Number(id) >= 900000000;
	const addonCourses = new Map(); // id -> "COMP1021"
	let collections = null; // Promise<{ favourites, plan }>

	const getCollections = () => (collections = collections || ask('getCollections'));

	/** Marks list items and course details as favourited / planned. */
	async function withFlags(term, items) {
		const col = await getCollections().catch(() => ({ favourites: [], plan: {} }));
		const favs = new Set(col.favourites);
		const plan = new Set(col.plan[term] || []);
		for (const item of items) {
			const md = item.metadata;
			if (!md || !md.subject) continue;
			const code = md.subject + md.code;
			if (md.id) addonCourses.set(String(md.id), code);
			md.is_favourited = favs.has(code);
			md.is_planned = plan.has(code);
			if (item.type === 'timetable-planner') item.is_favourited = md.is_favourited;
		}
		return items;
	}

	async function collect(kind, term, id, on) {
		const code = addonCourses.get(String(id));
		if (!code) return { error: 'Course not found.' };
		collections = ask('setCollected', { kind, term, code, on });
		await collections;
		const picked = App.timetablePlanner && App.timetablePlanner.pickedCourse;
		if (picked && String(picked.id) === String(id)) picked[kind === 'plan' ? 'is_planned' : 'is_favourited'] = on;
		return { error: false };
	}

	/** The courses of a Favourites or My Plan list that are offered this term. */
	async function collectedCourses(term, codes) {
		const bySubject = new Map();
		for (const code of codes) {
			const subject = code.slice(0, 4);
			if (!bySubject.has(subject)) bySubject.set(subject, []);
			bySubject.get(subject).push(code.slice(4));
		}
		const found = [];
		await Promise.all(
			Array.from(bySubject, async ([subject, wanted]) => {
				const courses = await ask('courses', { term, subject }).catch(() => []);
				for (const c of courses || []) if (wanted.includes(c.code)) found.push(c);
			})
		);
		found.sort((a, b) => (a.subject + a.code).localeCompare(b.subject + b.code));
		return withFlags(term, found.map(courseItem));
	}

	/* ---------- planner-shaped responses ---------- */

	function courseItem(c) {
		const firstQuota = c.sections.length ? c.sections[0].quota : 0;
		return {
			type: 'timetable-planner',
			value: c.subject + c.code,
			title: c.subject + ' ' + c.code,
			subtitle: c.name,
			half: false,
			icon: '',
			is_favourited: false,
			metadata: Object.assign(
				{
					show_flags: false,
					taken: false,
					prerequisite: true,
					corequisite: true,
					exclusion: true,
					review_count: null,
				},
				c,
				{ quota: firstQuota, waitlist: false, category_short: '', category_long: '' }
			),
		};
	}

	function heading(title) {
		return { type: 'heading', value: '', title, subtitle: '', half: false, icon: '', is_favourited: false, metadata: [] };
	}

	async function selectorQuery(term, type, value) {
		switch (type || 'default') {
			case 'default': {
				const subjects = await ask('subjects', { term });
				return {
					error: false,
					// As in the planner's own list.
					list: [
						{ type: 'categories', value: '', title: 'Common Core Courses', subtitle: '', half: false, icon: 'list', is_favourited: false, metadata: [] },
						heading('My Collections'),
						{ type: 'favourites', value: '', title: 'Favourites', subtitle: '', half: false, icon: 'heart', is_favourited: false, metadata: [] },
						{ type: 'plan', value: '', title: 'My Plan', subtitle: '', half: false, icon: 'fa-lightbulb-o', is_favourited: false, metadata: [] },
						heading('Subjects'),
					].concat(
						subjects.map((s) => ({
							type: 'subject',
							value: s,
							title: s,
							subtitle: '',
							half: true,
							icon: '',
							is_favourited: false,
							metadata: [],
						}))
					),
				};
			}
			case 'subject': {
				const courses = await ask('courses', { term, subject: value });
				return { error: false, list: await withFlags(term, courses.map(courseItem)) };
			}
			case 'search': {
				const courses = await ask('search', { term, query: value || '' });
				return { error: false, list: await withFlags(term, courses.map(courseItem)) };
			}
			case 'favourites': {
				const col = await getCollections();
				return { error: false, list: await collectedCourses(term, col.favourites) };
			}
			case 'plan': {
				const col = await getCollections();
				return { error: false, list: await collectedCourses(term, col.plan[term] || []) };
			}
			default:
				return { error: false, list: [] };
		}
	}

	/* ---------- Common Core, by admission year ---------- */

	/*
	 * The planner's own "Common Core Courses" list only has the areas of the
	 * pre-2022 curriculum. These replace it, for every term, with the areas
	 * Class Schedule & Quota lists for each group of students. Two levels,
	 * both in the planner's own list style:
	 *   Common Core Courses -> "Students admitted from 2026", "... in 2025", ...
	 *   a group             -> "Common Core (HAIC)", "Common Core (SUS)", ...
	 */
	const CC_PREFIX = 'cc:'; // an area, e.g. cc:CC26-52
	const CC_GROUP_PREFIX = 'ccg:'; // a group of students, e.g. ccg:CC26

	function categoryItem(value, title) {
		return { type: 'category', value, title, subtitle: '', half: false, icon: '', is_favourited: false, metadata: [] };
	}

	async function commonCoreGroups(term) {
		const groups = await ask('commonCore', { term });
		// The group picked last time is likely to be opened again: start on its subjects.
		if (chosenGroup()) preloadGroup(term, chosenGroup());
		// "Students admitted in 2025" -> "Admitted in 2025", to fit on one line.
		const label = (g) => g.label.replace(/^students\s+(\w)/i, (_, c) => c.toUpperCase());
		return { error: false, list: groups.map((g) => categoryItem(CC_GROUP_PREFIX + g.group, label(g))) };
	}

	// The admission group last opened under Common Core Courses; course tags follow it.
	const CC_GROUP_KEY = 'hkustAddon.commonCoreGroup';
	const chosenGroup = () => {
		try {
			return localStorage.getItem(CC_GROUP_KEY) || '';
		} catch (_) {
			return '';
		}
	};

	async function commonCoreAreas(term, value) {
		const groups = await ask('commonCore', { term });
		const group = groups.find((g) => CC_GROUP_PREFIX + g.group === value);
		if (group) {
			try {
				localStorage.setItem(CC_GROUP_KEY, group.group);
			} catch (_) {}
			// Start loading this group's courses while an area is picked.
			ask('warmCommonCore', { term, group: group.group }).catch(() => {});
			// And, for an open term, the planner's lists of the subjects in it.
			preloadGroup(term, group.group);
		}
		return { error: false, list: group ? group.areas.map((a) => categoryItem(CC_PREFIX + a.id, a.title)) : [] };
	}

	/*
	 * The small tag on each course in a list ("H", "Arts") is the planner's
	 * pre-2022 area. Replace it with the course's areas for the chosen
	 * admission group (newest group until one is chosen), e.g. "SA/SUS",
	 * or no tag if it is not a Common Core course for that group.
	 * Lists are left as they are if Class Schedule & Quota cannot be read.
	 */
	async function retagCourses(term, response) {
		const list = response && Array.isArray(response.list) ? response.list : [];
		const courses = list.filter((item) => item.type === 'timetable-planner' && item.metadata && item.metadata.subject);
		const subjects = Array.from(new Set(courses.map((item) => item.metadata.subject)));
		const group = chosenGroup();
		const tagsBySubject = new Map();
		await Promise.all(
			subjects.map(async (subject) => {
				const res = await ask('ccTags', { term, subject, group }).catch(() => null);
				if (res && res.tags) tagsBySubject.set(subject, res.tags);
			})
		);
		for (const item of courses) {
			const tags = tagsBySubject.get(item.metadata.subject);
			if (!tags) continue;
			const tag = tags[item.metadata.code];
			item.metadata = Object.assign({}, item.metadata, {
				category_short: tag ? tag.short : '',
				category_long: tag ? tag.long : '',
			});
		}
		return response;
	}

	const RETAGGED_LISTS = new Set(['subject', 'search', 'favourites', 'plan']);

	/*
	 * The planner's course list for one subject, kept for a few minutes so
	 * Common Core areas and subject lists open without waiting. Anything the
	 * page sends (adding a course, a favourite) clears it, since the lists
	 * show what is in your plan.
	 */
	const PLANNER_LIST_MS = 10 * 60 * 1000;
	const plannerLists = new Map(); // term/subject -> { at, promise }

	function plannerSubject(term, subject) {
		const key = term + '/' + subject;
		const hit = plannerLists.get(key);
		if (!hit || Date.now() - hit.at > PLANNER_LIST_MS) {
			const promise = serverJSON('/selector/query?' + $.param({ page: 'planner', type: 'subject', value: subject, semester: term }));
			promise.catch(() => plannerLists.delete(key));
			plannerLists.set(key, { at: Date.now(), promise });
		}
		// A copy, since the planner and the tagging change the items.
		return plannerLists.get(key).promise.then((res) => JSON.parse(JSON.stringify(res)));
	}

	/** For an open term, loads the planner's lists of the subjects in a Common Core group. */
	function preloadGroup(term, group) {
		if (isOffline(term)) return;
		ask('ccSubjects', { term, group })
			.then((subjects) => Array.isArray(subjects) && preloadSubjects(term, subjects))
			.catch(() => {});
	}

	/** Loads the planner's lists for these subjects, a few at a time. */
	async function preloadSubjects(term, subjects) {
		const queue = subjects.slice();
		const worker = async () => {
			while (queue.length) await plannerSubject(term, queue.shift()).catch(() => {});
		};
		await Promise.all([worker(), worker(), worker()]);
	}

	async function commonCoreCourses(term, value) {
		const offline = isOffline(term);
		const { area, codes, courses, tags } = await ask('areaCourses', {
			term,
			area: value.slice(CC_PREFIX.length),
			group: chosenGroup(),
			full: offline,
		});
		if (!area) return { error: false, list: [] };
		// Each course's areas for the chosen group, as in subject lists; this area if none match.
		const tag = (item) => {
			const t = (tags && tags[item.value]) || { short: area.short, long: area.title };
			item.metadata = Object.assign({}, item.metadata, { category_short: t.short, category_long: t.long });
			return item;
		};
		if (offline) return { error: false, list: (await withFlags(term, courses.map(courseItem))).map(tag) };

		// An open term: use the planner's own entries, which know about your
		// plan, favourites and courses taken. Courses it does not offer are left out.
		const subjects = Array.from(new Set(codes.map((code) => code.slice(0, 4))));
		const byValue = new Map();
		await Promise.all(
			subjects.map(async (subject) => {
				const res = await plannerSubject(term, subject);
				for (const item of (res && res.list) || []) if (item.type === 'timetable-planner') byValue.set(item.value, item);
			})
		);
		const list = [];
		for (const code of codes) {
			const item = byValue.get(code);
			if (item) list.push(tag(item));
		}
		return { error: false, list };
	}

	async function courseDetail(term, subject, code) {
		const courses = await ask('courses', { term, subject });
		const course = courses.find((c) => c.code === code);
		if (!course) return { error: 'Course not found in Class Schedule & Quota.' };
		await withFlags(term, [{ metadata: course }]);
		return { error: false, metadata: course };
	}

	async function createTimetable(term, body) {
		const list = await getTimetables(term);
		const t = blankTimetable(body.title);
		if (Array.isArray(body.data)) t.data = body.data;
		list.push(t);
		await setTimetables(term, list);
		return { error: false, timetables: list, hash: t.hash };
	}

	async function editTimetable(action, hash, body) {
		const found = await findTimetable(hash);
		if (!found) return { error: true };
		const { term, list, index } = found;
		if (action === 'save') list[index].data = Array.isArray(body.data) ? body.data : [];
		if (action === 'rename') list[index].title = String(body.title || '');
		if (action === 'delete') {
			list.splice(index, 1);
			// When the term is open on the server, the planner also has its own timetables.
			if (!list.length && isOffline(term)) list.push(blankTimetable());
		}
		await setTimetables(term, list);
		if (action === 'delete' && !isOffline(term)) {
			const server = await serverJSON('/planner/query/' + term);
			return { error: false, timetables: list.concat(server.timetables || []) };
		}
		return { error: false, timetables: list };
	}

	/*
	 * A term the server now accepts, but with timetables saved while it did
	 * not: show the saved ones first (the planner opens the last entry, so
	 * a server timetable stays the default) and keep them in the list after
	 * server-side creates and deletes.
	 */
	async function mergedQuery(term) {
		const [server, local] = await Promise.all([serverJSON('/planner/query/' + term), getTimetables(term)]);
		if (server.error !== false) return server;
		return { error: false, timetables: local.concat(server.timetables || []) };
	}

	async function mergedPost(term, path, body) {
		const res = await fetch(path, {
			method: 'POST',
			credentials: 'same-origin',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
				'X-CSRF-Token': window.App ? App.csrfToken : '',
				'X-Requested-With': 'XMLHttpRequest',
			},
			body: $.param(body),
		});
		const json = await res.json();
		if (json && Array.isArray(json.timetables)) {
			json.timetables = (await getTimetables(term)).concat(json.timetables);
		}
		return json;
	}

	/* ---------- routing ---------- */

	function route(options, original) {
		let url;
		try {
			url = new URL(options.url, location.href);
		} catch (_) {
			return null;
		}
		if (url.origin !== location.origin) return null;
		if (String(options.type || 'GET').toUpperCase() !== 'GET') plannerLists.clear();

		const path = url.pathname;
		const q = url.searchParams;
		const body = (original && original.data && typeof original.data === 'object' && original.data) || {};
		let m;

		if ((m = path.match(/^\/planner\/query\/(\d{4})$/))) {
			const term = m[1];
			if (isOffline(term)) return () => ensureTimetables(term).then((timetables) => ({ error: false, timetables }));
			if (localTerms.has(term)) return () => mergedQuery(term);
			return null;
		}
		if ((m = path.match(/^\/planner\/create\/(\d{4})$/))) {
			const term = m[1];
			if (isOffline(term)) return () => createTimetable(term, body);
			if (localTerms.has(term)) return () => mergedPost(term, path, body);
			return null;
		}
		if ((m = path.match(/^\/planner\/(save|rename|delete)\/([^/]+)$/))) {
			const [, action, hash] = m;
			if (isLocalHash(hash)) return () => editTimetable(action, hash, body);
			const term = String($('#semester').val());
			if (action === 'delete' && localTerms.has(term)) return () => mergedPost(term, path, body);
			return null;
		}
		if ((m = path.match(/^\/(?:planner\/suggest|sis\/shopping-cart)\/([^/]+)$/)) && isLocalHash(m[1])) {
			return () => ({ error: UNSUPPORTED });
		}
		if (path === '/selector/query' && /^\d{4}$/.test(String(q.get('semester')))) {
			const term = q.get('semester');
			const value = String(q.get('value'));
			if (q.get('type') === 'categories') return () => commonCoreGroups(term);
			if (q.get('type') === 'category' && value.startsWith(CC_GROUP_PREFIX)) return () => commonCoreAreas(term, value);
			if (q.get('type') === 'category' && value.startsWith(CC_PREFIX)) return () => commonCoreCourses(term, value);
			if (RETAGGED_LISTS.has(q.get('type'))) {
				if (isOffline(term)) return () => selectorQuery(term, q.get('type'), q.get('value')).then((r) => retagCourses(term, r));
				if (q.get('type') === 'subject' && q.get('page') === 'planner' && /^[A-Z]{4}$/.test(value)) {
					// Find out which courses need matching tutorials while the list is read.
					ask('warmMatching', { term, subject: value }).catch(() => {});
					return () => plannerSubject(term, value).then((r) => retagCourses(term, r));
				}
				return () => serverJSON(url.pathname + url.search).then((r) => retagCourses(term, r));
			}
		}
		if (path === '/selector/query' && isOffline(q.get('semester'))) {
			const term = q.get('semester');
			return () => selectorQuery(term, q.get('type'), q.get('value'));
		}
		if ((m = path.match(/^\/planner\/course\/(\d{4})$/)) && isOffline(m[1])) {
			const term = m[1];
			return () => courseDetail(term, q.get('subject'), q.get('code'));
		}
		// The lightbulb and heart in the course box, for courses the addon serves.
		if (path === '/course/plan' && isOffline(body.semester)) {
			return () => collect('plan', String(body.semester), body.id, String(body.state) === '1');
		}
		if (path === '/course/favourite' && isAddonCourseId(body.id)) {
			return () => collect('favourites', '', body.id, String(body.state) === '1');
		}
		if ((m = path.match(/^\/course\/enrl\/(\d{4})$/)) && isOffline(m[1])) {
			return () => [];
		}
		return null;
	}

	$.ajaxTransport('+*', function (options, originalOptions) {
		const handler = route(options, originalOptions);
		if (!handler) return undefined;

		let aborted = false;
		return {
			send(_headers, complete) {
				Promise.resolve()
					.then(handler)
					.catch((err) => ({ error: 'HKUST Timetable Addon+: ' + (err && err.message ? err.message : err) }))
					.then((result) => {
						if (aborted) return;
						complete(200, 'OK', { text: JSON.stringify(result) }, 'Content-Type: application/json\r\n');
					});
			},
			abort() {
				aborted = true;
			},
		};
	});

	/* ---------- notice for terms served by the addon ---------- */

	const notice = document.createElement('div');
	notice.className = 'hkust-addon-notice';
	notice.hidden = true;
	document.body.appendChild(notice);

	const style = document.createElement('style');
	style.textContent =
		'.hkust-addon-notice{position:fixed;left:16px;bottom:16px;z-index:10000;max-width:420px;' +
		'padding:10px 14px;border-radius:6px;background:#003366;color:#fff;font-size:13px;line-height:1.4;' +
		'box-shadow:0 2px 10px rgba(0,0,0,.25)}' +
		'.hkust-addon-notice[hidden]{display:none}' +
		'.favourite-btn[data-id^="cc:"],.favourite-btn[data-id^="ccg:"]{display:none!important}' +
		'.hkust-addon-notice button{margin-left:10px;background:none;border:0;color:#fff;opacity:.8;cursor:pointer;font-size:16px;line-height:1}' +
		'.semester-dropdown a[data-addon-offline]::after{content:"";display:inline-block;width:5px;height:5px;' +
		'margin-left:4px;border-radius:50%;background:#f5a623;vertical-align:middle}';
	document.head.appendChild(style);

	function updateNotice(term) {
		if (!isOffline(term)) {
			notice.hidden = true;
			return;
		}
		notice.textContent =
			termName(term) +
			' is not open in the official planner yet. Courses come from Class Schedule & Quota, ' +
			'and timetables are saved in this browser only.';
		const close = document.createElement('button');
		close.type = 'button';
		close.setAttribute('aria-label', 'Dismiss');
		close.textContent = '×';
		close.onclick = () => (notice.hidden = true);
		notice.appendChild(close);
		notice.hidden = false;
	}

	const semesterInput = $('#semester');
	semesterInput.on('semester-changed', function () {
		updateNotice($(this).val());
	});
	updateNotice(semesterInput.val());

	/* ---------- matching lecture and tutorial / lab sections ---------- */

	/*
	 * Some courses require the tutorial (or lab) to match the lecture: L1 with
	 * T1A/T1B, L08 with LA08. The planner marks these courses ("matching") and
	 * calls updateMatchingSections() whenever a section is picked, but that
	 * method does nothing. Here it disables the sections that do not match the
	 * chosen lecture, and moves the selection to a matching one.
	 */
	const UNMATCHED = 'hkust-addon-unmatched';
	const matchingStyle = document.createElement('style');
	matchingStyle.textContent =
		'.timetable-planner-details-box-container li.' + UNMATCHED + '{opacity:.35;cursor:not-allowed}';
	document.head.appendChild(matchingStyle);

	const sectionType = (name) => (/^LA/.test(name) ? 'LA' : /^T/.test(name) ? 'T' : /^L/.test(name) ? 'L' : 'other');
	const sectionNumber = (name) => parseInt(String(name).replace(/\D/g, ''), 10);
	const matchingTypesCache = new Map(); // term/subject/code -> ['T'] | ['LA'] | null

	/** Without Class Schedule's answer: the types whose every section has a lecture of the same number. */
	function guessMatchingTypes(course) {
		const lectures = new Set();
		const byType = {};
		for (const s of course.sections || []) {
			const t = sectionType(s.section);
			if (t === 'L') lectures.add(sectionNumber(s.section));
			else (byType[t] = byType[t] || []).push(sectionNumber(s.section));
		}
		return ['T', 'LA'].filter((t) => byType[t] && byType[t].every((n) => lectures.has(n)));
	}

	function matchingTypesFor(course) {
		if (Array.isArray(course.matchingTypes)) return course.matchingTypes;
		const term = String(semesterInput.val());
		const key = term + '/' + course.subject + '/' + course.code;
		if (matchingTypesCache.has(key)) return matchingTypesCache.get(key) || guessMatchingTypes(course);
		// Courses from the planner server only say "matching"; ask Class Schedule which kind.
		matchingTypesCache.set(key, null);
		ask('matchingTypes', { term, subject: course.subject, code: course.code })
			.then((res) => {
				if (res && Array.isArray(res.types) && res.types.length) {
					matchingTypesCache.set(key, res.types);
					if (App.timetablePlanner.pickedCourse === course) {
						applyMatching(course);
						App.timetablePlanner.updatePickedCourse();
					}
				}
			})
			.catch(() => {});
		return guessMatchingTypes(course);
	}

	function applyMatching(course) {
		const box = $('.timetable-planner-details-box-container');
		box.find('li.' + UNMATCHED).removeClass(UNMATCHED).removeAttr('disabled');
		if (!course || !course.matching) return;

		const lecture = box.find('li.selected').filter((_, li) => sectionType(String(li.dataset.section)) === 'L').first();
		if (!lecture.length) return;
		const number = sectionNumber(lecture.attr('data-section'));
		const types = matchingTypesFor(course);

		box.find('ul').each(function () {
			const items = $(this).find('li[data-section]');
			const matched = items.filter((_, li) => types.includes(sectionType(String(li.dataset.section))));
			if (!matched.length) return;
			matched.each(function () {
				// Leave sections the planner itself disabled alone.
				if (this.hasAttribute('disabled')) return;
				if (sectionNumber(this.dataset.section) !== number) {
					$(this).addClass(UNMATCHED).attr('disabled', 'disabled').removeClass('selected');
				}
			});
			if (!$(this).find('li.selected').length) {
				const allowed = matched.not('.' + UNMATCHED);
				const pick = allowed.not('.clashed').first();
				(pick.length ? pick : allowed.first()).addClass('selected');
			}
		});
	}

	if (window.App && App.timetablePlanner) {
		App.timetablePlanner.updateMatchingSections = function () {
			try {
				applyMatching(this.pickedCourse);
			} catch (err) {
				console.warn('[HKUST Timetable Addon+]', err);
			}
		};
	}

	/* ---------- instructor grades from UST Rankings ---------- */

	const MAX_SHOWN = 2;
	const ratingStyle = document.createElement('style');
	ratingStyle.textContent =
		// The planner floats every span in a section row to the right; undo that here.
		'.hkust-addon-raters,.hkust-addon-raters span{float:none!important;width:auto!important}' +
		'.hkust-addon-raters{display:block;clear:both;padding:2px 0 4px 32px;font-size:11px;line-height:16px;color:#666;' +
		'text-align:left;font-weight:normal}' +
		'.hkust-addon-rater,.hkust-addon-more{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
		'.hkust-addon-grade{display:inline-block;min-width:26px;margin-right:5px;padding:0 3px;border-radius:3px;' +
		// White text on a colour per grade, as on UST Rankings. !important because the
		// planner styles for spans in a section row would otherwise turn the text grey.
		'font-size:10px;font-weight:600;text-align:center;color:#fff!important;background:#9e9e9e!important}' +
		'.hkust-addon-grade[data-g="A+"]{background:#009a61!important}.hkust-addon-grade[data-g="A"]{background:#62ba62!important}.hkust-addon-grade[data-g="A-"]{background:#a3cf62!important}.hkust-addon-grade[data-g="B+"]{background:#accb5b!important}' +
		'.hkust-addon-grade[data-g="B"]{background:#c6bf45!important}.hkust-addon-grade[data-g="B-"]{background:#e0b230!important}.hkust-addon-grade[data-g="C+"]{background:#f1aa21!important}.hkust-addon-grade[data-g="C"]{background:#faa61a!important}' +
		'.hkust-addon-grade[data-g="C-"]{background:#f78a1e!important}.hkust-addon-grade[data-g="D"]{background:#f56e22!important}.hkust-addon-grade[data-g="F"]{background:#f0372b!important}.hkust-addon-grade[data-g="N/A"]{background:#9e9e9e!important}' +
		'.hkust-addon-more{color:#999}';
	document.head.appendChild(ratingStyle);

	const uniq = (arr) => Array.from(new Set(arr.filter(Boolean)));
	const sectionNames = (section) => uniq([].concat(...(section.sessions || []).map((s) => s.instructors || [])));

	let ratingRequest = 0;

	function renderGrades(course, grades) {
		const box = document.querySelector('.timetable-planner-details-box-container');
		if (!box) return;
		box.querySelectorAll('li[data-index]').forEach((li) => {
			const section = course.sections[Number(li.dataset.index)];
			if (!section) return;
			li.querySelectorAll('.hkust-addon-raters').forEach((n) => n.remove());

			// Rated instructors first (lab sections also list many TAs).
			const names = sectionNames(section);
			const ordered = names.filter((n) => grades[n]).concat(names.filter((n) => !grades[n]));
			if (!ordered.length) return;

			const line = document.createElement('span');
			line.className = 'hkust-addon-raters';
			ordered.slice(0, MAX_SHOWN).forEach((n) => {
				const item = document.createElement('span');
				item.className = 'hkust-addon-rater';
				const g = document.createElement('span');
				g.className = 'hkust-addon-grade';
				g.dataset.g = grades[n] || 'N/A';
				g.textContent = grades[n] || 'N/A';
				g.title = grades[n] ? 'UST Rankings grade' : 'Not on UST Rankings';
				item.appendChild(g);
				item.appendChild(document.createTextNode(n));
				line.appendChild(item);
			});
			if (ordered.length > MAX_SHOWN) {
				const more = document.createElement('span');
				more.className = 'hkust-addon-more';
				more.textContent = '+' + (ordered.length - MAX_SHOWN) + ' more';
				line.appendChild(more);
			}
			li.appendChild(line);

			// The hover tooltip (Bootstrap) lists up to 4 instructors; add grades there.
			const tooltip = $(li).data('bs.tooltip');
			if (tooltip && typeof tooltip.options.title === 'string') {
				const lines = tooltip.options.title.split('<br />');
				tooltip.options.title = lines
					.map((l) => (names.includes(l) ? l + ' (' + (grades[l] || 'N/A') + ')' : l))
					.join('<br />');
			}
		});
	}

	function showGrades(course) {
		if (!course || !Array.isArray(course.sections)) return;
		const names = uniq([].concat(...course.sections.map(sectionNames)));
		if (!names.length) return;
		const request = ++ratingRequest;
		ask('ratings', { term: String(semesterInput.val()), names })
			.then((res) => {
				if (request !== ratingRequest) return; // another course was opened meanwhile
				if (App.timetablePlanner.pickedCourse !== course) return;
				renderGrades(course, res.grades || {});
			})
			.catch((err) => console.warn('[HKUST Timetable Addon+] UST Rankings grades unavailable:', err));
	}

	// Start downloading UST Rankings data as soon as the planner opens, and
	// again when the term changes, so the first course clicked is quick.
	const warmGrades = () => ask('warmRatings', { term: String(semesterInput.val()) }).catch(() => {});
	// Also have the term's Common Core list ready before it is opened.
	const warmCommonCore = () => ask('warmCommonCore', { term: String(semesterInput.val()), group: chosenGroup() }).catch(() => {});
	warmGrades();
	warmCommonCore();
	semesterInput.on('semester-changed', warmGrades);
	semesterInput.on('semester-changed', warmCommonCore);

	const planner = window.App && App.timetablePlanner;
	if (planner && typeof planner.courseClicked === 'function') {
		const courseClicked = planner.courseClicked;
		planner.courseClicked = function (course) {
			const result = courseClicked.apply(this, arguments);
			try {
				showGrades(course);
			} catch (err) {
				console.warn('[HKUST Timetable Addon+]', err);
			}
			return result;
		};
	}
})();
